// services/api-gateway/bot_engine.go
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"sis/pkg/bybitnews"
	"sis/pkg/crypto"
	"sis/pkg/proxy"
	"sis/pkg/signal"
	"sis/pkg/strategy"
	"sis/pkg/trader"
)

const botEngineInterval = 30 * time.Second
const botEngineSymbolSem = 20

// botEngineWatchdogThreshold is how long the tick loop can go without completing a tick
// before runBotEngineWatchdog logs a warning — comfortably beyond botEngineTick's own 90s
// per-tick ctx timeout, so a single slow-but-working tick never triggers a false alarm.
const botEngineWatchdogThreshold = 3 * time.Minute

// botEngineSymbolStateTimeout bounds a single ComputeMultiTFState call. Comfortably above
// the worst-case cold-cache fetch (proxy.HTTPClient's own 10-30s timeout), but bounded —
// unlike calling it directly, which has no timeout anywhere in its call chain
// (ComputeMultiTFState → SnapshotOrFetch → FetchKlineHistory never receives a
// context.Context), so botEngineTick's own 90s ctx.WithTimeout never actually covered it.
const botEngineSymbolStateTimeout = 45 * time.Second

// computeStateWithTimeout runs fn (a signal-state computation) with a hard bound so a hang
// inside it — network stall, internal lock contention in the signal engine, anything —
// cannot block the caller forever. ok=false when fn didn't finish in time; the goroutine
// running fn is abandoned (not cancelled) and its eventual result discarded.
//
// Found live (2026-07-21): botEngineTick's STEP 4 called ComputeMultiTFState with nothing
// bounding it, and that call chain has no context.Context anywhere in it — so a single
// stuck call froze all bot automation for 3.5+ hours while the tick's own 90s per-tick
// ctx.WithTimeout (added 2026-07-07) never actually covered this specific call.
func computeStateWithTimeout(timeout time.Duration, fn func() signal.State) (signal.State, bool) {
	ch := make(chan signal.State, 1)
	go func() {
		defer recoverEngine("computeStateWithTimeout")
		ch <- fn()
	}()
	select {
	case st := <-ch:
		return st, true
	case <-time.After(timeout):
		return signal.Neutral, false
	}
}

// reactiveOpp carries a single signal-fired trading opportunity.
type reactiveOpp struct {
	exchange string
	symbol   string
	interval string
	hash     string
	state    signal.State
}

// botEngineMetrics holds the last-tick stats for admin monitoring.
type botEngineMetrics struct {
	mu             sync.Mutex
	lastTickAt     time.Time
	lastTickMs     int64
	botsActive     int
	groupsComputed int
	opportunities  int
}

var globalBotMetrics botEngineMetrics

// ── Per-bot worker ────────────────────────────────────────────────────────────

// botOpportunity is a candidate strategy opening produced by signal workers
// and sent to the bot's dedicated goroutine for limit-aware, ranked processing.
type botOpportunity struct {
	sym   string  // trading symbol
	dir   string  // "long" | "short"
	score float64 // ranking metric — higher = preferred when limit applies.
	// Currently 1.0 for all; replace with e.g. 24h volume for quality ranking.
	source string // "tick" | "reactive" (for event log)
}

// botWorkerEntry holds the inbound channel and lifecycle control for one bot's worker.
type botWorkerEntry struct {
	ch   chan botOpportunity // buffered; signal workers write, bot goroutine reads
	stop context.CancelFunc
}

// ensureBotWorker starts a worker goroutine for botID if one is not already running.
// Idempotent and goroutine-safe.
//
// The worker's context is always derived from s.botEngineCtx (the whole engine's
// lifetime), NEVER from the ctx parameter — a caller's ctx may be scoped far shorter
// than the worker needs to live (e.g. botEngineTick's own per-tick ctx.WithTimeout,
// which is cancelled the instant that single tick returns). See the doc on
// Server.botEngineCtx for the incident this fixes.
func (s *Server) ensureBotWorker(ctx context.Context, botID string) {
	if _, ok := s.botWorkers.Load(botID); ok {
		return
	}
	rootCtx := s.botEngineCtx
	if rootCtx == nil {
		rootCtx = ctx // defensive fallback — should never happen once RunBotEngine has started
	}
	wCtx, cancel := context.WithCancel(rootCtx)
	entry := &botWorkerEntry{
		ch:   make(chan botOpportunity, 64),
		stop: cancel,
	}
	if _, loaded := s.botWorkers.LoadOrStore(botID, entry); loaded {
		cancel() // lost the race — another goroutine already started the worker
		return
	}
	go s.runBotWorker(wCtx, botID)
}

// stopBotWorker cancels the worker for botID, if any.
func (s *Server) stopBotWorker(botID string) {
	if v, ok := s.botWorkers.LoadAndDelete(botID); ok {
		v.(*botWorkerEntry).stop()
	}
}

// sendBotOpportunity delivers opp to botID's worker channel without blocking.
func (s *Server) sendBotOpportunity(botID string, opp botOpportunity) {
	v, ok := s.botWorkers.Load(botID)
	if !ok {
		return
	}
	select {
	case v.(*botWorkerEntry).ch <- opp:
	default:
		// channel full — tick will retry on the next 30 s interval
	}
}

// runBotWorker is the per-bot goroutine. It batches simultaneously arriving
// opportunities (100 ms drain window) and applies limits ordered by score.
func (s *Server) runBotWorker(ctx context.Context, botID string) {
	v, ok := s.botWorkers.Load(botID)
	if !ok {
		return
	}
	ch := v.(*botWorkerEntry).ch
	for {
		select {
		case <-ctx.Done():
			return
		case opp, ok := <-ch:
			if !ok {
				return
			}
			// Drain any other opportunities that arrived simultaneously so we can
			// rank the whole batch before deciding which ones to actually open.
			opps := []botOpportunity{opp}
			drain := time.NewTimer(100 * time.Millisecond)
		drainLoop:
			for {
				select {
				case more, ok := <-ch:
					if !ok {
						drain.Stop()
						break drainLoop
					}
					opps = append(opps, more)
				case <-drain.C:
					break drainLoop
				}
			}
			drain.Stop()
			s.applyBotOpportunities(ctx, botID, opps)
		}
	}
}

// applyBotOpportunities sorts opportunities by score (best first), then
// sequentially checks limits and creates strategies until all slots are filled.
// Running in a single goroutine per bot means no concurrent writes — no locks needed.
func (s *Server) applyBotOpportunities(ctx context.Context, botID string, opps []botOpportunity) {
	// Refresh bot config from the latest snapshot so changes take effect immediately.
	s.botSnapshotMu.RLock()
	var b botEngineRow
	var cfg botCfgJSON
	found := false
	for _, row := range s.botSnapshot {
		if row.id == botID {
			b = row
			cfg = s.botSnapshotCfgs[botID]
			found = true
			break
		}
	}
	s.botSnapshotMu.RUnlock()
	if !found {
		log.Printf("applyBotOpportunities: bot %s not in snapshot — dropping %d queued opportunities", botID, len(opps))
		return // bot was removed while the opportunities were queued
	}

	if _, ok := cfg.structureSignal(); ok {
		for _, o := range opps {
			if o.dir != "short" {
				continue
			}
			if err := s.prepareStructureTrade(ctx, b, cfg, o.sym, false); err != nil &&
				!errors.Is(err, errStructureConflict) && !errors.Is(err, errStructureNoSignal) && ctx.Err() == nil {
				s.logBotEvent(ctx, b.id, fmt.Sprintf("%s SHORT: %v", o.sym, err), "warn", "strategy")
			}
		}
		return
	}

	// Sort by score descending — strongest signal gets a slot first.
	sort.Slice(opps, func(i, j int) bool { return opps[i].score > opps[j].score })

	// Fetch open exchange positions once for the entire batch.
	// Used below to prevent opening a new strategy while a хвостик (orphan position)
	// from a previously stopped strategy is still on the exchange.
	openPositions := make(map[string]bool)
	if ex, err := s.loadBotAccountExchange(ctx, b.accountID); err == nil {
		if positions, err := ex.FetchPositions(ctx); err == nil {
			for _, p := range positions {
				if size, err2 := strconv.ParseFloat(p.Size, 64); err2 == nil && size > 0 {
					openPositions[p.Symbol] = true
				}
			}
		}
	}

	// De-duplicate: keep only the best-scored occurrence of each sym+dir pair.
	seen := make(map[string]bool, len(opps))
	for _, o := range opps {
		key := o.sym + ":" + o.dir
		if seen[key] {
			continue
		}
		seen[key] = true

		// Re-read count from DB after every insert so limits are always accurate.
		if b.maxStrat > 0 {
			var cnt int
			if err := s.pool.QueryRow(ctx,
				`SELECT COUNT(*) FROM strategies WHERE bot_id=$1 AND status IN ('active','finishing')`,
				b.id).Scan(&cnt); err != nil || cnt >= b.maxStrat {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("[%s] Пропуск %s %s: достигнут общий лимит стратегий (%d)", o.source, o.sym, o.dir, b.maxStrat),
					"info", "strategy")
				break // global limit reached; no point checking further
			}
		}
		if dirLimit := b.maxLong; o.dir == "long" && dirLimit > 0 {
			var cnt int
			if err := s.pool.QueryRow(ctx,
				`SELECT COUNT(*) FROM strategies WHERE bot_id=$1 AND direction='long' AND status IN ('active','finishing')`,
				b.id).Scan(&cnt); err != nil || cnt >= dirLimit {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("[%s] Пропуск %s %s: достигнут лимит long-стратегий (%d)", o.source, o.sym, o.dir, dirLimit),
					"info", "strategy")
				continue
			}
		}
		if dirLimit := b.maxShort; o.dir == "short" && dirLimit > 0 {
			var cnt int
			if err := s.pool.QueryRow(ctx,
				`SELECT COUNT(*) FROM strategies WHERE bot_id=$1 AND direction='short' AND status IN ('active','finishing')`,
				b.id).Scan(&cnt); err != nil || cnt >= dirLimit {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("[%s] Пропуск %s %s: достигнут лимит short-стратегий (%d)", o.source, o.sym, o.dir, dirLimit),
					"info", "strategy")
				continue
			}
		}
		// Already open (own strategy or detached strategy on same account)?
		var existing int
		if err := s.pool.QueryRow(ctx,
			`SELECT COUNT(*) FROM strategies
			 WHERE symbol=$1 AND direction=$2 AND status IN ('active','finishing')
			   AND (bot_id=$3 OR (bot_id IS NULL AND owner_id=$4 AND account_id=$5))`,
			o.sym, o.dir, b.id, b.ownerID, b.accountID).Scan(&existing); err != nil || existing > 0 {
			if err != nil {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("[%s] Пропуск %s %s: ошибка проверки дубликата: %v", o.source, o.sym, o.dir, err),
					"error", "strategy")
			}
			continue
		}
		if b.maxSymConsecutive > 0 {
			// Count how many of the most recent completed runs for this bot are
			// consecutively the same symbol. bot_symbol_history persists across
			// strategy deletions (after_stop_mode=delete), so history is never lost.
			symRows, err := s.pool.Query(ctx,
				`SELECT symbol FROM bot_symbol_history WHERE bot_id=$1 ORDER BY ran_at DESC LIMIT $2`,
				b.id, b.maxSymConsecutive)
			if err == nil {
				consecutive := 0
				for symRows.Next() {
					var sym string
					if symRows.Scan(&sym) == nil && sym == o.sym {
						consecutive++
					} else {
						break
					}
				}
				symRows.Close()
				if consecutive >= b.maxSymConsecutive {
					s.logBotEvent(ctx, b.id,
						fmt.Sprintf("[%s] Пропуск %s %s: символ повторялся подряд %d+ раз (лимит %d)", o.source, o.sym, o.dir, consecutive, b.maxSymConsecutive),
						"info", "strategy")
					continue // this symbol ran too many times in a row; skip until another pair runs
				}
			}
		}
		// Guard: don't open a new strategy if there's already an open position for this
		// symbol on the exchange (e.g. a хвостик from a previously stopped strategy).
		// Starting a new strategy on top of an orphan position leads to qty mismatches.
		if openPositions[o.sym] {
			s.logBotEvent(ctx, b.id,
				fmt.Sprintf("[%s] Пропуск %s %s: на бирже уже есть открытая позиция (хвостик?) — закройте вручную", o.source, o.sym, o.dir),
				"warn", "strategy")
			continue
		}

		if _, err := s.createBotStrategy(ctx, b, cfg, o.sym, o.dir, 0, "", nil); err != nil {
			if errors.Is(err, errBotStockMetalsDisabled) {
				continue
			}
			// A "unique" error here is a genuine race (another tick/worker beat us to the
			// same symbol+direction between our dedup check above and this INSERT) — log
			// it at info instead of fully suppressing, so a *persistent* unique failure
			// (which would mean the dedup check above has a bug) is still visible instead
			// of silently repeating forever with zero trace anywhere.
			level := "error"
			if strings.Contains(err.Error(), "unique") {
				level = "info"
			}
			s.logBotEvent(ctx, b.id, fmt.Sprintf("[%s] Ошибка открытия %s %s: %v", o.source, o.sym, o.dir, err), level, "strategy")
		} else {
			s.logBotEvent(ctx, b.id, fmt.Sprintf("[%s] Открыта стратегия %s %s", o.source, o.sym, o.dir), "info", "strategy")
		}
	}
}

// botEngineTickStuck reports whether the tick loop appears hung, given the last successful
// tick time and now. A zero lastTickAt (never ticked yet) is never considered stuck —
// RunBotEngine runs one tick synchronously before starting the ticker loop, so this only
// covers the brief startup window before that first tick returns.
func botEngineTickStuck(lastTickAt, now time.Time) bool {
	if lastTickAt.IsZero() {
		return false
	}
	return now.Sub(lastTickAt) > botEngineWatchdogThreshold
}

// runBotEngineWatchdog periodically checks whether botEngineTick's loop has stalled and
// logs a warning if so. Logs once per stuck episode (not on every check) so a genuine hang
// isn't buried under repeat spam, and clears once a fresh tick lands.
//
// Found live (2026-07-21): the tick loop silently stalled for 3.5+ hours with no log trace
// at all — the reactive signal processor kept trading off a bot snapshot that had stopped
// being refreshed, so a bot the user had disabled kept opening strategies, and nobody
// noticed until live symptoms were reported hours later.
func (s *Server) runBotEngineWatchdog(ctx context.Context) {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	warned := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			lastAt, _, _, _, _ := botEngineStats()
			if botEngineTickStuck(lastAt, time.Now()) {
				if !warned {
					log.Printf("BOT ENGINE WATCHDOG: tick loop appears stuck — last successful tick was %s ago (at %s). Reactive signal processing may be running on a stale bot snapshot.",
						time.Since(lastAt).Round(time.Second), lastAt.UTC().Format(time.RFC3339))
					warned = true
				}
			} else {
				warned = false
			}
		}
	}
}

// botEngineStats returns a snapshot of the most recent bot engine tick stats.
func botEngineStats() (lastAt time.Time, ms int64, bots, groups, opps int) {
	globalBotMetrics.mu.Lock()
	defer globalBotMetrics.mu.Unlock()
	return globalBotMetrics.lastTickAt, globalBotMetrics.lastTickMs,
		globalBotMetrics.botsActive, globalBotMetrics.groupsComputed, globalBotMetrics.opportunities
}

// RunBotEngine runs the bot automation loop: polls active bots every 30s,
// checks activation signals, and creates/starts strategies accordingly.
// It also registers a reactive callback on the signal engine so that
// trading opportunities are processed immediately when a signal fires.
// recoverEngine recovers a panic inside an engine tick (or per-bot processing) so one
// bad tick/bot does not kill the whole engine goroutine — an unrecovered panic there
// silently freezes all automation until api-gateway is restarted. Logs the stack so the
// offending panic is diagnosable. Use as `defer recoverEngine("label")`.
func recoverEngine(label string) {
	if r := recover(); r != nil {
		log.Printf("ENGINE PANIC [%s]: %v\n%s", label, r, debug.Stack())
	}
}

func (s *Server) RunBotEngine(ctx context.Context) {
	// Long-lived context for ensureBotWorker — see the field doc on Server.botEngineCtx.
	s.botEngineCtx = ctx

	// Register global signal callback once before the ticker loop.
	for _, exchange := range []string{"bybit", "binance"} {
		s.signalEngine.ForExchange(exchange).OnStateChange(func(sym, iv, h string, st signal.State) {
			if st == signal.Buy || st == signal.Sell {
				select {
				case s.reactiveSignals <- reactiveOpp{exchange: exchange, symbol: sym, interval: iv, hash: h, state: st}:
				default: // channel full; tick will catch it
				}
			}
		})
	}

	// Start the reactive processor goroutine.
	go s.runReactiveProcessor(ctx)
	go s.runStructureTrades(ctx)

	// Start the news bot ticker (fast polling of local DB for new listings).
	go s.runNewsBotTicker(ctx)

	// Start the whale bot ticker (polls whale_events every 60 s).
	go s.runWhaleBotTicker(ctx)

	// Start the tick-loop watchdog (logs if botEngineTick stalls).
	go s.runBotEngineWatchdog(ctx)

	ticker := time.NewTicker(botEngineInterval)
	defer ticker.Stop()
	s.botEngineTick(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			func() {
				defer recoverEngine("botEngineTick")
				s.botEngineTick(ctx)
			}()
		}
	}
}

type botEngineRow struct {
	exchange          string
	id                string
	ownerID           string
	accountID         string
	whitelist         []string
	blacklist         []string
	stratCfg          []byte
	maxStrat          int
	maxLong           int
	maxShort          int
	maxSymConsecutive int
	maxMargin         float64
	autoMode          bool
}

// groupKey identifies a unique (interval, signal-config-hash) pair.
type groupKey struct {
	exchange string
	interval string
	hash     string
}

// groupEntry accumulates all bots that share the same signal config group,
// together with the union of symbols they want scanned.
type groupEntry struct {
	sigCfgs []signal.Config
	symbols []string // deduplicated union across all bots in this group
	bots    []struct {
		row botEngineRow
		cfg botCfgJSON
	}
}

// openDirectionKey identifies one (symbol, direction) slot for duplicate/conflict checks.
type openDirectionKey struct{ sym, dir string }

// loadOpenDirections returns the set of (symbol, direction) pairs that already have an
// active/finishing strategy on this account — regardless of which bot owns it, or
// whether it's detached (bot_id IS NULL). Used to prevent a bot from opening a strategy
// for a slot another bot (or a detached strategy) already occupies.
//
// Previously this check was scoped to bot_id=$1 OR bot_id IS NULL only — a bot never saw
// another bot's own active strategies. Found live (2026-07-21): MatrixNova and ST-Fast
// both opened ARKMUSDT short within minutes of each other, each seeing the symbol as free
// because each only checked its own rows. Same class of gap fixed for matrix bots in
// directionHasLiveStrategy (matrix_engine.go); hedge bots already had their own dedicated
// defense (resolveHedgeSlotConflict, hedge_engine.go).
func (s *Server) loadOpenDirections(ctx context.Context, accountID string) (map[openDirectionKey]bool, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT symbol, direction FROM strategies
		 WHERE account_id=$1 AND status IN ('active', 'finishing')
		 UNION ALL
		 SELECT symbol, 'short' FROM bot_structure_trades
		 WHERE account_id=$1 AND state IN ('queued','submitting','live')`,
		accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	opened := make(map[openDirectionKey]bool)
	for rows.Next() {
		var sym, dir string
		if rows.Scan(&sym, &dir) == nil {
			opened[openDirectionKey{sym, dir}] = true
		}
	}
	return opened, nil
}

func (s *Server) botEngineTick(ctx context.Context) {
	// Bound the tick so a hung ctx-aware call cannot freeze the bot engine loop.
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	tickStart := time.Now()

	// ── STEP 1: Load bots from DB ─────────────────────────────────────────
	rows, err := s.pool.Query(ctx, `
		SELECT id, owner_id, account_id, (SELECT exchange FROM exchange_accounts WHERE id = bots.account_id),
		       symbol_whitelist, symbol_blacklist,
		       strategy_config, max_strategies, max_margin_usdt, auto_mode,
		       max_long_strategies, max_short_strategies, max_sym_consecutive_runs
		FROM bots
		WHERE status = 'active' AND account_id IS NOT NULL`)
	if err != nil {
		log.Printf("bot engine tick: %v", err)
		return
	}

	var bots []botEngineRow
	for rows.Next() {
		var b botEngineRow
		if err := rows.Scan(
			&b.id, &b.ownerID, &b.accountID, &b.exchange,
			&b.whitelist, &b.blacklist,
			&b.stratCfg, &b.maxStrat, &b.maxMargin, &b.autoMode,
			&b.maxLong, &b.maxShort, &b.maxSymConsecutive,
		); err == nil {
			bots = append(bots, b)
		}
	}
	rows.Close()

	if len(bots) == 0 {
		return
	}

	// Stop workers for bots that are no longer active (removed or deactivated).
	activeBotIDs := make(map[string]bool, len(bots))
	for _, b := range bots {
		activeBotIDs[b.id] = true
	}
	s.botWorkers.Range(func(k, v any) bool {
		if !activeBotIDs[k.(string)] {
			v.(*botWorkerEntry).stop()
			s.botWorkers.Delete(k)
		}
		return true
	})

	allSymbols, _ := trader.FetchAllLinearSymbols(ctx)
	symbolsByExchange := map[string][]string{"bybit": allSymbols}
	for _, bot := range bots {
		if _, loaded := symbolsByExchange[bot.exchange]; !loaded {
			symbolsByExchange[bot.exchange] = s.botSymbolsForExchange(ctx, bot.exchange)
		}
	}

	// Cache allSymbols snapshot for reactive processor
	s.allSymbolsSnapMu.Lock()
	s.allSymbolsSnap = allSymbols
	s.allSymbolsSnapMu.Unlock()

	// Cache bot snapshot for reactive processor
	cfgsSnap := make(map[string]botCfgJSON, len(bots))
	for _, b := range bots {
		var cfg botCfgJSON
		if json.Unmarshal(b.stratCfg, &cfg) == nil {
			cfgsSnap[b.id] = cfg
		}
	}
	s.botSnapshotMu.Lock()
	s.botSnapshot = bots
	s.botSnapshotCfgs = cfgsSnap
	s.botSnapshotMu.Unlock()

	// ── STEP 1b: Cleanup stopped bot strategies ──────────────────────────
	for _, b := range bots {
		var cfg botCfgJSON
		if json.Unmarshal(b.stratCfg, &cfg) == nil && cfg.AfterStopMode == "delete" {
			s.cleanupStoppedBotStrategies(ctx, b, cfg)
		}
	}

	// ── STEP 2: Parse configs, build groups ───────────────────────────────
	groups := make(map[groupKey]*groupEntry)

	// Bots with no activation signal configured never gate on signal.State — they open
	// immediately on every whitelist symbol instead (STEP 4b below), independently per
	// direction the same way a direction="both" signal bot can hold long AND short at
	// once (openDirectionKey is keyed by (symbol,direction), not just symbol).
	var noSignalBots []struct {
		row botEngineRow
		cfg botCfgJSON
	}

	for _, b := range bots {
		var cfg botCfgJSON
		if err := json.Unmarshal(b.stratCfg, &cfg); err != nil {
			s.logBotEvent(ctx, b.id, fmt.Sprintf("Ошибка чтения конфига: %v", err), "error", "system")
			continue
		}
		// Hedge and matrix bots are handled by the separate hedge engine loop — skip here.
		if cfg.BotKind == "hedge" || cfg.BotKind == "matrix" {
			continue
		}
		if len(cfg.ActivationSignals) == 0 {
			noSignalBots = append(noSignalBots, struct {
				row botEngineRow
				cfg botCfgJSON
			}{row: b, cfg: cfg})
			continue
		}

		structureCfg, isStructure := cfg.structureSignal()
		if isStructure && (b.exchange != "bybit" || cfg.validateStructureSignal() != nil) {
			continue
		}

		// Determine candle interval from activation signal params
		interval := "15"
		for _, a := range cfg.ActivationSignals {
			if v, ok := a.Params["tf"].(string); ok && v != "" {
				interval = v
				break
			}
		}

		if isStructure {
			interval = signal.StructureBreakTimeframe(structureCfg)
		}

		// Expand any custom-signal-combo entries into their real component configs before
		// validating — a custom signal's Name is just its display badge, not a registered
		// pkg/signal type, so it must never reach signal.Build directly.
		resolved := s.resolveBotSignalConfigs(ctx, cfg.ActivationSignals)

		// Build signal.Config slice for activation check.
		// Skip bots whose signals are not registered in the signal engine
		// (e.g. "bybit-news") — they are handled by dedicated tickers.
		sigCfgs := make([]signal.Config, 0, len(resolved))
		skipBot := false
		for _, sc := range resolved {
			if _, err := signal.Build(sc); err != nil {
				skipBot = true
				break
			}
			sigCfgs = append(sigCfgs, sc)
		}
		if skipBot {
			continue
		}

		// Symbol-agnostic hash (pass "" as symbol)
		hash := signal.HashConfigs("", interval, sigCfgs)
		key := groupKey{exchange: b.exchange, interval: interval, hash: hash}

		entry, exists := groups[key]
		if !exists {
			entry = &groupEntry{sigCfgs: sigCfgs}
			groups[key] = entry
		}

		// Merge bot's symbols into the group's union (deduplicated via set)
		delistSymbols := s.GetDelistingSymbols()
		botSymbols := resolveSymbolList(b.whitelist, b.blacklist, delistSymbols, symbolsByExchange[b.exchange])
		symSet := make(map[string]struct{}, len(entry.symbols)+len(botSymbols))
		for _, s := range entry.symbols {
			symSet[s] = struct{}{}
		}
		for _, s := range botSymbols {
			symSet[s] = struct{}{}
		}
		merged := make([]string, 0, len(symSet))
		for s := range symSet {
			merged = append(merged, s)
		}
		entry.symbols = merged

		entry.bots = append(entry.bots, struct {
			row botEngineRow
			cfg botCfgJSON
		}{row: b, cfg: cfg})
	}

	if len(groups) == 0 && len(noSignalBots) == 0 {
		return
	}

	// ── STEP 3: EnsureIntervals ───────────────────────────────────────────
	intervalSet := make(map[string]struct{}, len(groups))
	for k := range groups {
		if k.exchange != "binance" {
			intervalSet[k.interval] = struct{}{}
		}
	}
	intervals := make([]string, 0, len(intervalSet))
	for iv := range intervalSet {
		intervals = append(intervals, iv)
	}
	s.globalWarmer.EnsureIntervals(intervals)

	// ── STEP 3b: Subscribe new (symbol×interval×sigCfgs) to signal engine ──
	s.botSubsMu.Lock()
	for key, entry := range groups {
		for _, sym := range entry.symbols {
			subID := "botengine:" + key.exchange + ":" + sym + ":" + key.interval + ":" + key.hash
			if !s.botSubs[subID] {
				s.botSubs[subID] = true
				if key.exchange == "binance" {
					s.subscribeBinanceBotSignals(sym, key.interval, entry.sigCfgs)
					continue
				}
				symCopy, ivCopy, cfgCopy := sym, key.interval, make([]signal.Config, len(entry.sigCfgs))
				copy(cfgCopy, entry.sigCfgs)
				go func(id, sym, iv string, cfgs []signal.Config) {
					if err := s.signalEngine.ForExchange(key.exchange).Subscribe(id, sym, iv, cfgs, func(signal.State) {}); err != nil {
						log.Printf("botengine sub %s: %v", id, err)
						s.botSubsMu.Lock()
						delete(s.botSubs, id)
						s.botSubsMu.Unlock()
					}
				}(subID, symCopy, ivCopy, cfgCopy)
			}
		}
	}
	s.botSubsMu.Unlock()

	// ── STEP 4: Compute states once per group ─────────────────────────────
	type stateMap = map[string]signal.State
	stateCache := make(map[groupKey]stateMap, len(groups))
	var stateCacheMu sync.Mutex

	var groupWg sync.WaitGroup
	for key, entry := range groups {
		key, entry := key, entry
		groupWg.Add(1)
		go func() {
			defer groupWg.Done()
			defer recoverEngine("botEngineTick group " + key.interval)

			var (
				mu      sync.Mutex
				results = make(stateMap, len(entry.symbols))
				wg      sync.WaitGroup
				sem     = make(chan struct{}, botEngineSymbolSem)
			)

			for _, sym := range entry.symbols {
				sym := sym
				wg.Add(1)
				go func() {
					defer wg.Done()
					defer recoverEngine("botEngineTick symbol " + sym)
					select {
					case <-ctx.Done():
						return
					case sem <- struct{}{}:
					}
					defer func() { <-sem }()

					st, ok := computeStateWithTimeout(botEngineSymbolStateTimeout, func() signal.State {
						return s.signalEngine.ForExchange(key.exchange).ComputeMultiTFState(sym, entry.sigCfgs)
					})
					if !ok {
						log.Printf("botEngineTick: ComputeMultiTFState(%s) exceeded %s — skipping this symbol this tick",
							sym, botEngineSymbolStateTimeout)
						return
					}
					mu.Lock()
					results[sym] = st
					mu.Unlock()
				}()
			}
			wg.Wait()

			stateCacheMu.Lock()
			stateCache[key] = results
			stateCacheMu.Unlock()
		}()
	}
	groupWg.Wait()

	// ── STEP 5: Process bots in parallel (sem=10) ─────────────────────────
	const botSem = 10
	var (
		botWg       sync.WaitGroup
		botSemCh    = make(chan struct{}, botSem)
		totalOppsMu sync.Mutex
		totalOpps   int
	)

	for key, entry := range groups {
		key, entry := key, entry
		symStates := stateCache[key] // computed above; read-only from here

		for _, item := range entry.bots {
			item := item
			botWg.Add(1)
			go func() {
				defer botWg.Done()
				defer recoverEngine("botEngineTick bot " + item.row.id)
				select {
				case <-ctx.Done():
					return
				case botSemCh <- struct{}{}:
				}
				defer func() { <-botSemCh }()

				b := item.row
				cfg := item.cfg

				// Resolve this bot's own symbol list
				botSymbols := resolveSymbolList(b.whitelist, b.blacklist, s.GetDelistingSymbols(), symbolsByExchange[b.exchange])
				if len(botSymbols) == 0 {
					return
				}

				// Load existing open strategies to avoid duplicates — any bot's active
				// strategy on this account, not just this one's (see loadOpenDirections).
				opened, err := s.loadOpenDirections(ctx, b.accountID)
				if err != nil {
					return
				}

				s.logBotEvent(ctx, b.id, fmt.Sprintf("Тик: сканируем %d символов...", len(botSymbols)), "info", "tick")

				// Collect non-neutral results for this bot's symbols from the group cache
				type sigResult struct {
					sym   string
					state signal.State
				}
				var results []sigResult
				for _, sym := range botSymbols {
					st, ok := symStates[sym]
					if !ok {
						continue
					}
					if st != signal.Neutral {
						results = append(results, sigResult{sym: sym, state: st})
					}
				}

				if len(results) == 0 {
					s.logBotEvent(ctx, b.id, fmt.Sprintf("Тик: нет активных сигналов из %d символов", len(botSymbols)), "info", "tick")
					return
				}
				s.logBotEvent(ctx, b.id, fmt.Sprintf("Тик: активных сигналов %d из %d символов", len(results), len(botSymbols)), "info", "tick")

				// Apply direction / duplicate filtering
				var opportunities []string
				var skippedDir []string
				var skippedOpen []string
				for _, r := range results {
					var openDir string
					switch cfg.Direction {
					case "long":
						if r.state == signal.Buy {
							openDir = "long"
						}
					case "short":
						if r.state == signal.Sell {
							openDir = "short"
						}
					default: // "both"
						if r.state == signal.Buy {
							openDir = "long"
						} else if r.state == signal.Sell {
							openDir = "short"
						}
					}
					if openDir == "" {
						skippedDir = append(skippedDir, fmt.Sprintf("%s(%s)", r.sym, string(r.state)))
						continue
					}
					if opened[openDirectionKey{r.sym, openDir}] {
						skippedOpen = append(skippedOpen, fmt.Sprintf("%s→%s", r.sym, openDir))
						continue
					}
					opportunities = append(opportunities, fmt.Sprintf("%s→%s", r.sym, openDir))
				}

				if len(skippedDir) > 0 {
					s.logBotEvent(ctx, b.id,
						fmt.Sprintf("Тик: %d сигналов не соответствуют направлению бота (%s): %s",
							len(skippedDir), cfg.Direction, joinMax(skippedDir, 5)), "info", "tick")
				}
				if len(skippedOpen) > 0 {
					// opened is account-wide (loadOpenDirections), not just this bot's own
					// strategies — a signal here already has an active/finishing strategy
					// from ANY bot on the same exchange account, so opening another would
					// double up on the same symbol+direction.
					s.logBotEvent(ctx, b.id,
						fmt.Sprintf("Тик: %d сигналов совпадают с уже открытыми слотами на аккаунте: %s",
							len(skippedOpen), joinMax(skippedOpen, 5)), "info", "tick")
				}
				if len(opportunities) > 0 {
					totalOppsMu.Lock()
					totalOpps += len(opportunities)
					totalOppsMu.Unlock()

					if b.autoMode {
						// Ensure the bot has a dedicated worker goroutine, then send
						// each opportunity to it. The worker batches simultaneous
						// arrivals, sorts by score, and applies limits sequentially —
						// no race conditions, no locks needed.
						s.ensureBotWorker(ctx, b.id)
						for _, r := range results {
							var openDir string
							switch cfg.Direction {
							case "long":
								if r.state == signal.Buy {
									openDir = "long"
								}
							case "short":
								if r.state == signal.Sell {
									openDir = "short"
								}
							default:
								if r.state == signal.Buy {
									openDir = "long"
								} else if r.state == signal.Sell {
									openDir = "short"
								}
							}
							if openDir == "" || opened[openDirectionKey{r.sym, openDir}] {
								continue
							}
							score := computeOpportunityScore(s.signalEngine.ForExchange(key.exchange), r.sym, key.interval, entry.sigCfgs, cfg.PrioritySignal)
							s.sendBotOpportunity(b.id, botOpportunity{
								sym: r.sym, dir: openDir, score: score, source: "tick",
							})
						}
					} else {
						s.logBotEvent(ctx, b.id,
							fmt.Sprintf("Тик: %d возможностей для открытия (включите авто-режим или используйте окно сканирования): %s",
								len(opportunities), joinMax(opportunities, 5)), "info", "tick")
					}
				} else if len(skippedDir) == 0 {
					s.logBotEvent(ctx, b.id, "Тик: все сигналы уже в работе", "info", "tick")
				}
			}()
		}
	}

	// ── STEP 4b: No-signal bots — open immediately on every whitelist symbol ──────
	// There's no signal.State to gate on, so every whitelist symbol is itself the
	// opportunity. "both" (the default when direction is unset) opens long AND short
	// as two independent opportunities — the same (symbol,direction) dedup key below
	// is what already lets a direction="both" signal bot hold both sides at once.
	for _, item := range noSignalBots {
		item := item
		botWg.Add(1)
		go func() {
			defer botWg.Done()
			defer recoverEngine("botEngineTick noSignal bot " + item.row.id)
			select {
			case <-ctx.Done():
				return
			case botSemCh <- struct{}{}:
			}
			defer func() { <-botSemCh }()

			b := item.row
			cfg := item.cfg

			botSymbols := resolveSymbolList(b.whitelist, b.blacklist, s.GetDelistingSymbols(), symbolsByExchange[b.exchange])
			if len(botSymbols) == 0 {
				return
			}

			opened, err := s.loadOpenDirections(ctx, b.accountID)
			if err != nil {
				return
			}

			dirs := []string{"long", "short"}
			switch cfg.Direction {
			case "long":
				dirs = []string{"long"}
			case "short":
				dirs = []string{"short"}
			}

			var opportunities []string
			var skippedOpen []string
			for _, sym := range botSymbols {
				for _, d := range dirs {
					if opened[openDirectionKey{sym, d}] {
						skippedOpen = append(skippedOpen, fmt.Sprintf("%s→%s", sym, d))
						continue
					}
					opportunities = append(opportunities, fmt.Sprintf("%s→%s", sym, d))
				}
			}

			if len(skippedOpen) > 0 {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Тик: %d слотов без сигнала уже открыты на аккаунте: %s",
						len(skippedOpen), joinMax(skippedOpen, 5)), "info", "tick")
			}
			if len(opportunities) == 0 {
				return
			}

			totalOppsMu.Lock()
			totalOpps += len(opportunities)
			totalOppsMu.Unlock()

			if b.autoMode {
				s.ensureBotWorker(ctx, b.id)
				for _, sym := range botSymbols {
					for _, d := range dirs {
						if opened[openDirectionKey{sym, d}] {
							continue
						}
						s.sendBotOpportunity(b.id, botOpportunity{sym: sym, dir: d, score: 1.0, source: "tick"})
					}
				}
			} else {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Тик: %d возможностей для открытия без сигнала (включите авто-режим): %s",
						len(opportunities), joinMax(opportunities, 5)), "info", "tick")
			}
		}()
	}
	botWg.Wait()

	// ── Update metrics ────────────────────────────────────────────────────
	elapsed := time.Since(tickStart)
	globalBotMetrics.mu.Lock()
	globalBotMetrics.lastTickAt = time.Now()
	globalBotMetrics.lastTickMs = elapsed.Milliseconds()
	globalBotMetrics.botsActive = len(bots)
	globalBotMetrics.groupsComputed = len(groups)
	globalBotMetrics.opportunities = totalOpps
	globalBotMetrics.mu.Unlock()
}

// botSignalRef is one entry of a bot's activation_signals/signal_configs array: either a
// bare catalog reference (Name is a registered pkg/signal name, e.g. "rsi", "leverage") or a
// saved custom-signal combo (CustomSignalID set — see migrations/091_custom_signals.sql).
// Mirrors pkg/strategy.SignalConfig's shape so the two stay resolvable the same way.
type botSignalRef struct {
	Name           string                 `json:"name"`
	Params         map[string]interface{} `json:"params"`
	CustomSignalID string                 `json:"custom_signal_id,omitempty"`
}

// resolveBotSignalConfigs expands a bot's activation/signal entries into the []signal.Config
// the signal engine actually evaluates. A bare catalog reference (CustomSignalID empty) maps
// 1:1 onto signal.Config{Name, Params} — unchanged from before this existed. A saved combo
// reference (CustomSignalID set) expands into its saved component legs, each with its own
// saved params, exactly mirroring pkg/strategy's AccountRunner.resolveSignalConfigs (same
// custom_signal_components table, same query).
//
// Without this, a bot whose activation signal is a custom combo passed Name="<custom signal's
// display name>" straight to signal.Build/ComputeMultiTFState — not a registered signal type,
// so it either fails signal.Build outright (botEngineTick silently skips the whole bot, no
// log) or never resolves to a real state (ScanBot always reports zero matches) — found live
// (2026-10-06, "ST_Bot v.1.0"/custom signal "123213"): the bot had never once opened a trade
// since creation, with zero bot_events, because every tick's signal.Build("123213", ...)
// errored and silently excluded the bot from the tick entirely.
//
// Fail-open per entry (same posture as pkg/strategy's version): a custom signal that fails to
// resolve (deleted, DB hiccup) is dropped rather than erroring the whole call, since an
// activation check with one fewer leg is preferable to every bot referencing that combo going
// permanently unable to evaluate its activation signal at all.
func (s *Server) resolveBotSignalConfigs(ctx context.Context, refs []botSignalRef) []signal.Config {
	out := make([]signal.Config, 0, len(refs))
	for _, ref := range refs {
		if ref.CustomSignalID == "" {
			out = append(out, signal.Config{Name: ref.Name, Params: ref.Params})
			continue
		}
		rows, err := s.pool.Query(ctx,
			`SELECT component_signal_id, params FROM custom_signal_components
			 WHERE custom_signal_id=$1 ORDER BY position`, ref.CustomSignalID)
		if err != nil {
			log.Printf("resolveBotSignalConfigs: load custom signal %s: %v", ref.CustomSignalID, err)
			continue
		}
		for rows.Next() {
			var id string
			var raw []byte
			if rows.Scan(&id, &raw) != nil {
				continue
			}
			var p map[string]any
			_ = json.Unmarshal(raw, &p)
			out = append(out, signal.Config{Name: id, Params: p})
		}
		rows.Close()
	}
	return out
}

// botCfgJSON mirrors the strategy_config JSONB for bot automation.
type botCfgJSON struct {
	AutoAgreeBybitStockMetals bool           `json:"auto_agree_bybit_stock_metals"`
	BybitStockMetalsAccountID string         `json:"bybit_stock_metals_account_id"`
	Direction                 string         `json:"direction"`
	Category                  string         `json:"category"`
	StrategyType              string         `json:"strategy_type"`
	EntryOrderType            string         `json:"entry_order_type"`
	Leverage                  int            `json:"leverage"`
	StructureSizeUSDT         *float64       `json:"structure_size_usdt"`
	MarginType                string         `json:"margin_type"`
	HedgeMode                 bool           `json:"hedge_mode"`
	GridLevels                int            `json:"grid_levels"`
	GridActive                int            `json:"grid_active"`
	GridStepPct               float64        `json:"grid_step_pct"`
	GridSizeUSDT              float64        `json:"grid_size_usdt"`
	TPMode                    string         `json:"tp_mode"`
	TPPct                     *float64       `json:"tp_pct"`
	SLType                    string         `json:"sl_type"`
	SLPct                     *float64       `json:"sl_pct"`
	SignalFilter              bool           `json:"signal_filter"`
	TrailingEnabled           bool           `json:"trailing_stop_enabled"`
	TrailingActPct            float64        `json:"trailing_activation_pct"`
	TrailingCallPct           float64        `json:"trailing_callback_pct"`
	AfterStopMode             string         `json:"after_stop_mode"`
	MaxCycles                 int            `json:"max_cycles"`
	PrioritySignal            string         `json:"priority_signal"`
	ActivationSignals         []botSignalRef `json:"activation_signals"`
	SignalConfigs             []botSignalRef `json:"signal_configs"`
	Steps                     []struct {
		PriceMovePct float64 `json:"price_move_pct"`
		SizePct      float64 `json:"size_pct"`
		Lots         float64 `json:"lots"`
	} `json:"steps"`

	// BotKind identifies the bot type ("signal" | "parser" | "hedge").
	BotKind string `json:"bot_kind"`

	// Hedge bot configuration fields.
	HedgeActType         int     `json:"hedge_act_type"` // 0=last_order%, 1=drawdown%, 2=pnl$, 3=roi%
	HedgeActValue        float64 `json:"hedge_act_value"`
	HedgeCloseType       int     `json:"hedge_close_type"` // 0=wait_cycle, 1=max_loss$
	HedgeCloseValue      float64 `json:"hedge_close_value"`
	HedgeDeactCloseType  int     `json:"hedge_deact_close_type"` // 0=pnl$, 1=roi%, 2=breakeven
	HedgeDeactCloseValue float64 `json:"hedge_deact_close_value"`
	HedgeBreakevenProfit float64 `json:"hedge_breakeven_profit"` // profit target for type=2 (default 0 = true breakeven)
	HedgeProfitLazy      bool    `json:"hedge_profit_lazy"`
	HedgeProfitLazyPct   float64 `json:"hedge_profit_lazy_pct"`
	HedgeDeactType       int     `json:"hedge_deact_type"` // 0=drawdown%, 1=pnl$, 2=roi%, 3=last_order%, 4=wait_pair
	HedgeDeactValue      float64 `json:"hedge_deact_value"`

	// Bot whitelist/blacklist: which bots' strategies are eligible for hedging.
	// Empty whitelist means "any bot (or manual)". Blacklist always takes priority.
	HedgeBotWhitelist []string `json:"hedge_bot_whitelist"`
	HedgeBotBlacklist []string `json:"hedge_bot_blacklist"`

	// SizeAsMain: when true, each slot's USDT size is derived from the opposite
	// (main) position's volume instead of a fixed GridSizeUSDT.
	SizeAsMain bool `json:"size_as_main"`

	// ALS (Anti-Liquidation System) hedge strategy fields — read/written only when
	// StrategyType="als". Mirrors pkg/strategy/types.go's Strategy.AlsThresholds etc.
	// (same shape; this package never imports pkg/strategy — it's a separate JSON
	// contract that happens to line up). See
	// docs/superpowers/specs/2026-10-18-als-hedge-strategy-design.md.
	AlsThresholds     json.RawMessage `json:"als_thresholds"`
	UnsafeHedgeMinPct float64         `json:"unsafe_hedge_min_pct"`
	UnsafeHedgeMaxPct float64         `json:"unsafe_hedge_max_pct"`
	StopMarketSizeK   float64         `json:"stop_market_size_k"`
	TPControlEnabled  bool            `json:"tp_control_enabled"`
	InitialStopBEPct  *float64        `json:"initial_stop_be_pct,omitempty"`
	AlsStopCondPct    float64         `json:"als_stop_cond_pct"`
	AlsStopReplacePct float64         `json:"als_stop_replace_pct"`
	AlsExchangeOrders bool            `json:"als_exchange_orders"`

	// Hedge → Main control actions (hedge bots only).
	HedgeCancelMainTp bool `json:"hedge_cancel_main_tp"` // cancel TP on main at hedge activation
	HedgeCancelMainSl bool `json:"hedge_cancel_main_sl"` // cancel all SL on main at hedge activation
	HedgeStopMain     bool `json:"hedge_stop_main"`      // hard-stop main at hedge activation
	// HedgeTpMainMode controls what happens when main closes at TP while hedge is active.
	// "cancel" (default) = suppress TP on main; "flip" = TP fires, hedge promoted to main.
	HedgeTpMainMode string `json:"hedge_tp_main_mode"`

	// HedgeForceActivation bypasses activation criteria: hedge is created immediately
	// for every qualifying position (filters and direction rules still apply).
	HedgeForceActivation bool `json:"hedge_force_activation"`

	// Matrix-specific strategy config (used when StrategyType="matrix").
	MatrixLevels           json.RawMessage `json:"matrix_levels"`
	MatrixEntryLevel       json.RawMessage `json:"matrix_entry_level"`
	SafeZonePct            float64         `json:"safe_zone_pct"`
	ProtectedBuild         bool            `json:"protected_build"`
	MatrixRebuildOnSL      bool            `json:"matrix_rebuild_on_sl"`
	MatrixRebuildFromEntry bool            `json:"matrix_rebuild_from_entry"`
	RelativeSlots          bool            `json:"relative_slots"`

	// RescueBot: опциональное частичное закрытие мейн-позиции за счёт накопленного
	// хедж-PnL. Триггеры — указатели: nil = триггер выключен (AND по активным).
	RescuePartialCloseEnabled       bool                  `json:"rescue_partial_close_enabled"`
	RescueTriggerPriceMovePct       *float64              `json:"rescue_trigger_price_move_pct,omitempty"`
	RescueTriggerHedgePriceMovePct  *float64              `json:"rescue_trigger_hedge_price_move_pct,omitempty"`
	RescueTriggerPriceLevel         *float64              `json:"rescue_trigger_price_level,omitempty"`
	RescueTriggerAccumulatedMinUsdt *float64              `json:"rescue_trigger_accumulated_min_usdt,omitempty"`
	RescueTriggerSignal             []rescueSignalTrigger `json:"rescue_trigger_signal,omitempty"`
	RescueMinIntervalSec            int                   `json:"rescue_min_interval_sec"`
}

// effectivePrioritySignal resolves the ranking key computeOpportunityScore should use:
// the bot's explicit priority_signal (base name, with any ":tf" suffix stripped) if
// configured — takes precedence unconditionally. Otherwise, if the bot's activation
// signals include "price-change", auto-select it: a bot driven by price-change signals
// should rank candidates by the strongest move without needing separate priority_signal
// configuration. Otherwise "" — no ranking, every candidate scores 1.0 (first-come order).
func effectivePrioritySignal(priority string, cfgs []signal.Config) string {
	if priority != "" {
		// priority_signal may be "name" or "name:tf" — strip the optional ":tf" suffix
		// so that e.g. "st-flip:1h" and "st-flip" both resolve to "st-flip".
		if idx := strings.Index(priority, ":"); idx >= 0 {
			return priority[:idx]
		}
		return priority
	}
	for _, c := range cfgs {
		if c.Name == "price-change" {
			return "price-change"
		}
	}
	return ""
}

// computeOpportunityScore returns a ranking score for a symbol based on
// effectivePrioritySignal. Higher score = higher priority.
// "st-flip" → TTL remaining (more time left = more recent signal); "price-change" →
// absolute magnitude (a big drop is as strong a signal as a big rise); anything else →
// raw signal value.
func computeOpportunityScore(eng *signal.Engine, sym, interval string, cfgs []signal.Config, priority string) float64 {
	basePriority := effectivePrioritySignal(priority, cfgs)
	if basePriority == "" {
		return 1.0
	}
	if basePriority == "st-flip" {
		ttl := eng.QueryTTLRemaining(sym, interval, cfgs)
		if ttl >= 0 {
			return ttl
		}
		return 0
	}
	if vals := eng.QueryValues(sym, interval, cfgs); vals != nil {
		if v, ok := vals[basePriority]; ok {
			if basePriority == "price-change" {
				return math.Abs(v)
			}
			return v
		}
	}
	return 1.0
}

// joinMax joins up to n items and appends "..." if more.
func joinMax(items []string, n int) string {
	if len(items) <= n {
		return fmt.Sprintf("[%s]", join(items))
	}
	return fmt.Sprintf("[%s ... +%d]", join(items[:n]), len(items)-n)
}

func join(items []string) string {
	result := ""
	for i, v := range items {
		if i > 0 {
			result += ", "
		}
		result += v
	}
	return result
}

// botStrategyCols holds the computed strategy config columns shared by INSERT / reuse /
// bind — a single source of truth so all three write identical config.
type botStrategyCols struct {
	bybitStockMetals                                           bool
	category, tpMode, slType, marginType, stratType, entryType string
	gridLevels, gridActive, leverage                           int
	gridStep, gridSize, tpPct, slPct, safeZonePct              float64
	scJSON                                                     string
	stepsParam, matrixLevelsParam, matrixEntryParam            *string
	trailingEnabled, hedgeMode, sizeAsMain, signalFilter       bool
	protectedBuild, matrixRebuildOnSL, matrixRebuildFromEntry  bool
	relativeSlots                                              bool
	trailingActPct, trailingCallPct                            *float64
	maxCycles                                                  int

	// ALS-only columns — see botCfgJSON's matching fields (bot_engine.go) for meaning.
	alsThresholdsParam                   *string
	unsafeHedgeMinPct, unsafeHedgeMaxPct float64
	stopMarketSizeK                      float64
	tpControlEnabled                     bool
	initialStopBEPct                     *float64
	alsStopCondPct, alsStopReplacePct    float64
	alsExchangeOrders                    bool
}

// computeBotStrategyCols applies defaults (same as strategyPayload.applyDefaults), raises
// grid_size_usdt to the exchange minimum for sym, and derives every other config column
// from cfg. Shared by createBotStrategy's INSERT/reuse paths and the bind endpoint.
//
// accountID picks which exchange's public instrument-info is consulted for the
// grid_size_usdt auto-raise (Plan #4b/#4c) — Binance and Bybit enforce different
// minimum order values, so raising a Binance bot's grid size using Bybit's minimum
// (or vice versa) could under- or over-shoot the real exchange minimum.
// computeBotStrategyCols returns an error — instead of creating a strategy a bot can
// never actually trade — when sym doesn't exist on the account's own exchange. Found
// live (2026-10-18): the bot engine's scan-and-open universe (trader.FetchAllLinearSymbols,
// still Bybit-only — see botEngineTick) is shared across every bot regardless of its
// account's exchange, so a Binance-account bot routinely matches a Bybit-only symbol
// (2ZUSDT, ACEUSDT, PIXELUSDT, 1000TURBOUSDT, ...). createBotStrategy used to insert the
// row anyway — this call already existed (to auto-raise grid_size_usdt to the exchange
// minimum) but only logged the lookup failure and fell through with gridSize unchanged,
// so the broken strategy got created, then sat stuck at 0 volume forever once the
// strategy engine's own first cycle start failed against the real exchange (mirrors
// strategy_handler.go's CreateStrategy fix for the same class of bug via the manual
// creation path, which this scan-and-open path bypasses entirely).
func (s *Server) computeBotStrategyCols(ctx context.Context, cfg botCfgJSON, sym, accountID string, leverageOverride int) (botStrategyCols, error) {
	// Apply defaults (same as strategyPayload.applyDefaults)
	category := cfg.Category
	if category == "" {
		category = "linear"
	}
	stratType := cfg.StrategyType
	if stratType == "" {
		stratType = "grid"
	}
	entryType := cfg.EntryOrderType
	if entryType == "" {
		entryType = "limit"
	}
	tpMode := cfg.TPMode
	if tpMode == "" {
		tpMode = "total"
	}
	slType := cfg.SLType
	if slType == "" {
		slType = "conditional"
	}
	leverage := cfg.Leverage
	if leverageOverride > 0 {
		leverage = leverageOverride
	}
	if leverage == 0 {
		leverage = 1
	}
	marginType := cfg.MarginType
	if marginType == "" {
		marginType = "isolated"
	}
	gridLevels := cfg.GridLevels
	if gridLevels == 0 {
		gridLevels = 5
	}
	gridActive := cfg.GridActive
	if gridActive == 0 {
		gridActive = 3
	}
	gridStep := cfg.GridStepPct
	if gridStep == 0 {
		gridStep = 1.0
	}
	gridSize := cfg.GridSizeUSDT
	if gridSize == 0 {
		gridSize = 100
	}
	// Auto-raise grid_size_usdt to exchange minimum for this specific symbol.
	exchangeName, exErr := s.loadAccountExchangeName(ctx, accountID)
	if exErr != nil {
		log.Printf("createBotStrategy %s/%s: loadAccountExchangeName error: %v (defaulting to bybit)", sym, category, exErr)
		exchangeName = "bybit"
	}
	var bybitStockMetals bool
	if pubInfo, perr := getPublicInstrumentInfoFor(ctx, exchangeName, category, sym); perr != nil {
		log.Printf("createBotStrategy %s/%s: GetPublicInstrumentInfo error: %v (gridSize=%.4f)", sym, category, perr, gridSize)
		return botStrategyCols{}, fmt.Errorf("символ %s не найден на %s: %w", sym, exchangeName, perr)
	} else {
		bybitStockMetals = exchangeName == "bybit" && category == "linear" && pubInfo.RequiresBybitStockMetalsAgreement()
		log.Printf("createBotStrategy %s/%s: MinOrderUSDT=%.4f MinQty=%.6f gridSize=%.4f", sym, category, pubInfo.MinOrderUSDT, pubInfo.MinQty, gridSize)
		if pubInfo.MinOrderUSDT > gridSize {
			gridSize = math.Ceil(pubInfo.MinOrderUSDT*1.1*10) / 10 // 10% buffer above exchange minimum
		}
		// Ensure at least 1 USDT even if API returned 0 (new listings, missing data)
		if gridSize < 1.0 {
			gridSize = 1.0
		}
	}
	tpPct := 2.0 // default
	if cfg.TPPct != nil {
		tpPct = *cfg.TPPct
	}
	slPct := -5.0 // default
	if cfg.SLPct != nil {
		slPct = *cfg.SLPct
		if slPct > 0 {
			slPct = -slPct
		}
		// Clamp to valid range: slPct must be in (-100, 0).
		// Values ≤ -100 produce a non-positive trigger price and are treated as
		// "SL disabled" by updateSL. Store 0 explicitly so the intent is clear.
		if slPct <= -100 {
			slPct = 0
		}
	}

	scJSON, _ := json.Marshal(cfg.SignalConfigs)
	if scJSON == nil {
		scJSON = []byte("[]")
	}

	var stepsParam *string
	if len(cfg.Steps) > 0 {
		sb, err := json.Marshal(cfg.Steps)
		if err == nil {
			sv := string(sb)
			stepsParam = &sv
		}
	}

	var trailingActPct *float64
	var trailingCallPct *float64
	if cfg.TrailingEnabled {
		if cfg.TrailingActPct > 0 {
			v := cfg.TrailingActPct
			trailingActPct = &v
		}
		if cfg.TrailingCallPct > 0 {
			v := cfg.TrailingCallPct
			trailingCallPct = &v
		}
	}

	// Matrix level params — NULL when not a matrix strategy so the columns stay clean.
	matrixLevelsParam := nullableJSONB(cfg.MatrixLevels)
	matrixEntryParam := nullableJSONB(cfg.MatrixEntryLevel)

	// ALS threshold table — NULL when not an ALS strategy, same convention as matrix.
	alsThresholdsParam := nullableJSONB(cfg.AlsThresholds)

	// signal_filter is always false for hedge-bot strategies: signal_configs serves
	// only as a pool for per-level use_signal buttons and must never block cycle start.
	// Ignoring cfg.SignalFilter intentionally — the backend is authoritative here.
	signalFilter := false

	return botStrategyCols{
		bybitStockMetals:       bybitStockMetals,
		category:               category,
		tpMode:                 tpMode,
		slType:                 slType,
		marginType:             marginType,
		stratType:              stratType,
		entryType:              entryType,
		gridLevels:             gridLevels,
		gridActive:             gridActive,
		leverage:               leverage,
		gridStep:               gridStep,
		gridSize:               gridSize,
		tpPct:                  tpPct,
		slPct:                  slPct,
		safeZonePct:            cfg.SafeZonePct,
		scJSON:                 string(scJSON),
		stepsParam:             stepsParam,
		matrixLevelsParam:      matrixLevelsParam,
		matrixEntryParam:       matrixEntryParam,
		trailingEnabled:        cfg.TrailingEnabled,
		hedgeMode:              cfg.HedgeMode,
		sizeAsMain:             cfg.SizeAsMain,
		signalFilter:           signalFilter,
		protectedBuild:         cfg.ProtectedBuild,
		matrixRebuildOnSL:      cfg.MatrixRebuildOnSL,
		matrixRebuildFromEntry: cfg.MatrixRebuildFromEntry,
		relativeSlots:          cfg.RelativeSlots,
		trailingActPct:         trailingActPct,
		trailingCallPct:        trailingCallPct,
		maxCycles:              cfg.MaxCycles,
		alsThresholdsParam:     alsThresholdsParam,
		unsafeHedgeMinPct:      cfg.UnsafeHedgeMinPct,
		unsafeHedgeMaxPct:      cfg.UnsafeHedgeMaxPct,
		stopMarketSizeK:        cfg.StopMarketSizeK,
		tpControlEnabled:       cfg.TPControlEnabled,
		initialStopBEPct:       cfg.InitialStopBEPct,
		alsStopCondPct:         cfg.AlsStopCondPct,
		alsStopReplacePct:      cfg.AlsStopReplacePct,
		alsExchangeOrders:      cfg.AlsExchangeOrders,
	}, nil
}

// pgxExec is satisfied by both *pgxpool.Pool and pgx.Tx, so callers can run
// applyBotConfigToStrategy either standalone (pool) or inside a transaction (tx).
type pgxExec interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// applyBotConfigToStrategy overwrites one strategy row with a bot's config and (re)attaches
// it to the bot: sets status='active', cycle_count=0, bot_id, origin_bot_id (COALESCE),
// strategy_type and all config columns. Used by the bind endpoint (and mirrors reuse).
// db is the executor — pass s.pool for a standalone update, or a pgx.Tx to make the
// update part of a larger transaction (the bind endpoint attaches both legs atomically).
func (s *Server) applyBotConfigToStrategy(ctx context.Context, db pgxExec, strategyID, botID string, cols botStrategyCols, hedgedStrategyID string, adoptJSON *string) error {
	_, err := db.Exec(ctx, `
		UPDATE strategies SET
		   status='active', cycle_count=0, manual_alert=NULL, updated_at=NOW(),
		   bot_id=$2::uuid, origin_bot_id=COALESCE(origin_bot_id, $2::uuid),
		   category=$3,
		   grid_levels=$4, grid_active=$5, grid_step_pct=$6, grid_size_usdt=$7,
		   tp_mode=$8, tp_pct=$9, sl_type=$10, sl_pct=$11, signal_filter=$12,
		   leverage=$13, margin_type=$14, hedge_mode=$15, strategy_type=$16, entry_order_type=$17,
		   signal_configs=$18::jsonb, steps=($19::text)::jsonb,
		   trailing_stop_enabled=$20, trailing_activation_pct=$21, trailing_callback_pct=$22,
		   max_cycles=$23, size_as_main=$24,
		   matrix_levels=($25::text)::jsonb, matrix_entry_level=($26::text)::jsonb, safe_zone_pct=$27,
		   protected_build=$28, matrix_rebuild_on_sl=$29, matrix_rebuild_from_entry=$30, relative_slots=$31,
		   hedged_strategy_id=NULLIF($32,'')::uuid, adopt_position_data=($33::text)::jsonb,
		   als_thresholds=($34::text)::jsonb, unsafe_hedge_min_pct=$35, unsafe_hedge_max_pct=$36,
		   stop_market_size_k=$37, tp_control_enabled=$38, initial_stop_be_pct=$39,
		   als_stop_cond_pct=$40, als_stop_replace_pct=$41, als_exchange_orders=$42
		 WHERE id=$1`,
		strategyID, botID, cols.category,
		cols.gridLevels, cols.gridActive, cols.gridStep, cols.gridSize,
		cols.tpMode, cols.tpPct, cols.slType, cols.slPct, cols.signalFilter,
		cols.leverage, cols.marginType, cols.hedgeMode, cols.stratType, cols.entryType,
		cols.scJSON, cols.stepsParam,
		cols.trailingEnabled, cols.trailingActPct, cols.trailingCallPct,
		cols.maxCycles, cols.sizeAsMain,
		cols.matrixLevelsParam, cols.matrixEntryParam, cols.safeZonePct,
		cols.protectedBuild, cols.matrixRebuildOnSL, cols.matrixRebuildFromEntry, cols.relativeSlots,
		hedgedStrategyID, adoptJSON,
		cols.alsThresholdsParam, cols.unsafeHedgeMinPct, cols.unsafeHedgeMaxPct,
		cols.stopMarketSizeK, cols.tpControlEnabled, cols.initialStopBEPct,
		cols.alsStopCondPct, cols.alsStopReplacePct, cols.alsExchangeOrders,
	)
	return err
}

// createBotStrategy inserts a new bot strategy.
// hedgedStrategyID (non-empty only for hedge bots) records which main strategy this hedge
// covers. A unique partial index on hedged_strategy_id prevents two bots from hedging
// the same main position; if the slot is already taken the INSERT is silently skipped.
func (s *Server) createBotStrategy(ctx context.Context, b botEngineRow, cfg botCfgJSON, sym, dir string, leverageOverride int, hedgedStrategyID string, adoptJSON *string) (string, error) {
	if _, ok := cfg.structureSignal(); ok {
		return "", errors.New("structure bot requires a persisted breakout order")
	}
	var structureOccupied bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM bot_structure_trades WHERE account_id=$1 AND symbol=$2 AND state IN ('queued','submitting','live')
	)`, b.accountID, sym).Scan(&structureOccupied); err != nil {
		return "", err
	}
	if structureOccupied {
		return "", errStructureConflict
	}
	cols, colsErr := s.computeBotStrategyCols(ctx, cfg, sym, b.accountID, leverageOverride)
	if colsErr != nil {
		return "", colsErr
	}
	if cols.bybitStockMetals && adoptJSON == nil {
		if err := s.botStockMetalsAccess(ctx, b.id, b.accountID, nil, false); err != nil {
			return "", err
		}
	}

	// NULLIF converts empty hedgedStrategyID to NULL so the unique partial index
	// only fires when a real main-strategy ID is provided.

	// Reuse the most-recent stopped strategy row for this slot instead of inserting a
	// brand-new one — keeps history and the "Накоплено" counter continuous on the same
	// strategy_id, and stops stopped-row duplicates from accumulating.
	// Only reuse a fully-dead stopped row: one with NO open cycle (ended_at IS NULL).
	// A matrix leg stopped via paired-close (stopMatrixPair) or stopped with an open
	// position keeps its last cycle open; reactivating it would resurrect that stale
	// cycle (loadActiveCycle keys on ended_at IS NULL), making cycle_count=0 and the
	// config/adopt_position_data overwrite meaningless. Rows with an open cycle are
	// skipped here (SELECT → ErrNoRows), falling through to the plain INSERT below.
	var reuseID string
	selErr := s.pool.QueryRow(ctx,
		`SELECT id FROM strategies st
		 WHERE st.bot_id=$1 AND st.account_id=$2 AND st.symbol=$3 AND st.direction=$4 AND st.status='stopped'
		   AND NOT EXISTS (
		     SELECT 1 FROM strategy_cycles c WHERE c.strategy_id=st.id AND c.ended_at IS NULL
		   )
		 ORDER BY st.created_at DESC LIMIT 1`,
		b.id, b.accountID, sym, dir,
	).Scan(&reuseID)
	if selErr == nil && reuseID != "" {
		var rid string
		// created_at намеренно не трогаем: hideSupersededStopped сравнивает created_at
		// живой и stopped-строк одного слота; реюз затрагивает только stopped-строки,
		// поэтому инвариант «одна живая лега на слот» и корректность скрытия сохраняются.
		reErr := s.pool.QueryRow(ctx, `
			UPDATE strategies SET
			   status='active', cycle_count=0, manual_alert=NULL, updated_at=NOW(),
			   category=$2,
			   grid_levels=$3, grid_active=$4, grid_step_pct=$5, grid_size_usdt=$6,
			   tp_mode=$7, tp_pct=$8, sl_type=$9, sl_pct=$10, signal_filter=$11,
			   leverage=$12, margin_type=$13, hedge_mode=$14, strategy_type=$15, entry_order_type=$16,
			   signal_configs=$17::jsonb, steps=($18::text)::jsonb,
			   trailing_stop_enabled=$19, trailing_activation_pct=$20, trailing_callback_pct=$21,
			   max_cycles=$22, size_as_main=$23,
			   matrix_levels=($24::text)::jsonb, matrix_entry_level=($25::text)::jsonb, safe_zone_pct=$26,
			   protected_build=$27, matrix_rebuild_on_sl=$28, matrix_rebuild_from_entry=$29, relative_slots=$30,
			   hedged_strategy_id=NULLIF($31,'')::uuid, adopt_position_data=($32::text)::jsonb,
			   origin_bot_id=COALESCE(origin_bot_id, $33::uuid),
			   als_thresholds=($34::text)::jsonb, unsafe_hedge_min_pct=$35, unsafe_hedge_max_pct=$36,
			   stop_market_size_k=$37, tp_control_enabled=$38, initial_stop_be_pct=$39,
			   als_stop_cond_pct=$40, als_stop_replace_pct=$41, als_exchange_orders=$42
			 WHERE id=$1 AND status='stopped'
			 RETURNING id`,
			reuseID, cols.category,
			cols.gridLevels, cols.gridActive, cols.gridStep, cols.gridSize,
			cols.tpMode, cols.tpPct, cols.slType, cols.slPct, cols.signalFilter,
			cols.leverage, cols.marginType, cols.hedgeMode, cols.stratType, cols.entryType,
			cols.scJSON, cols.stepsParam,
			cols.trailingEnabled, cols.trailingActPct, cols.trailingCallPct,
			cols.maxCycles, cols.sizeAsMain,
			cols.matrixLevelsParam, cols.matrixEntryParam, cols.safeZonePct,
			cols.protectedBuild, cols.matrixRebuildOnSL, cols.matrixRebuildFromEntry, cols.relativeSlots,
			hedgedStrategyID, adoptJSON,
			b.id,
			cols.alsThresholdsParam, cols.unsafeHedgeMinPct, cols.unsafeHedgeMaxPct,
			cols.stopMarketSizeK, cols.tpControlEnabled, cols.initialStopBEPct,
			cols.alsStopCondPct, cols.alsStopReplacePct, cols.alsExchangeOrders,
		).Scan(&rid)
		if reErr == nil {
			go s.engine.Notify(context.Background(), rid)
			return rid, nil
		}
		// Hedge slot already claimed by another bot (unique partial index on
		// hedged_strategy_id) — skip, mirroring the INSERT ON CONFLICT DO NOTHING path.
		var pgErr *pgconn.PgError
		if errors.As(reErr, &pgErr) && pgErr.Code == "23505" {
			return "", nil
		}
		// Race: another tick reactivated this row first (guard matched 0 rows) — skip
		// rather than INSERT a duplicate.
		if errors.Is(reErr, pgx.ErrNoRows) {
			return "", nil
		}
		return "", reErr
	} else if selErr != nil && !errors.Is(selErr, pgx.ErrNoRows) {
		// Real DB error on the reuse lookup (not "no stopped row") — log it so a genuine
		// failure isn't silently masked by falling through to the INSERT path below.
		log.Printf("createBotStrategy %s/%s: reuse SELECT error (fallback to INSERT): %v", sym, dir, selErr)
	}

	var id string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO strategies
		  (owner_id, account_id, bot_id, symbol, category, direction, status,
		   grid_levels, grid_active, grid_step_pct, grid_size_usdt,
		   tp_mode, tp_pct, sl_type, sl_pct, signal_filter,
		   leverage, margin_type, hedge_mode, strategy_type, entry_order_type,
		   signal_configs, steps,
		   trailing_stop_enabled, trailing_activation_pct, trailing_callback_pct,
		   cycle_count, max_cycles, size_as_main,
		   matrix_levels, matrix_entry_level, safe_zone_pct,
		   protected_build, matrix_rebuild_on_sl, matrix_rebuild_from_entry, relative_slots,
		   hedged_strategy_id, adopt_position_data, origin_bot_id,
		   als_thresholds, unsafe_hedge_min_pct, unsafe_hedge_max_pct, stop_market_size_k,
		   tp_control_enabled, initial_stop_be_pct, als_stop_cond_pct, als_stop_replace_pct,
		   als_exchange_orders)
		VALUES ($1,$2,$3,$4,$5,$6,'active',
		        $7,$8,$9,$10,
		        $11,$12,$13,$14,$15,
		        $16,$17,$18,$19,$20,
		        $21::jsonb, ($22::text)::jsonb,
		        $23,$24,$25,
		        $26, $27, $28,
		        ($29::text)::jsonb, ($30::text)::jsonb, $31,
		        $32, $33, $34, $35,
		        NULLIF($36,'')::uuid, ($37::text)::jsonb, $38,
		        ($39::text)::jsonb, $40, $41, $42,
		        $43, $44, $45, $46,
		        $47)
		ON CONFLICT DO NOTHING
		RETURNING id`,
		b.ownerID, b.accountID, b.id, sym, cols.category, dir,
		cols.gridLevels, cols.gridActive, cols.gridStep, cols.gridSize,
		cols.tpMode, cols.tpPct, cols.slType, cols.slPct, cols.signalFilter,
		cols.leverage, cols.marginType, cols.hedgeMode, cols.stratType, cols.entryType,
		cols.scJSON, cols.stepsParam,
		cols.trailingEnabled, cols.trailingActPct, cols.trailingCallPct,
		0, cols.maxCycles, cols.sizeAsMain,
		cols.matrixLevelsParam, cols.matrixEntryParam, cols.safeZonePct,
		cols.protectedBuild, cols.matrixRebuildOnSL, cols.matrixRebuildFromEntry, cols.relativeSlots,
		hedgedStrategyID, adoptJSON, b.id,
		cols.alsThresholdsParam, cols.unsafeHedgeMinPct, cols.unsafeHedgeMaxPct, cols.stopMarketSizeK,
		cols.tpControlEnabled, cols.initialStopBEPct, cols.alsStopCondPct, cols.alsStopReplacePct,
		cols.alsExchangeOrders,
	).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		// Another hedge bot already claimed this main strategy — silently skip.
		return "", nil
	}
	if err != nil {
		return "", err
	}

	// Notify strategy engine to load and start this new strategy
	go s.engine.Notify(context.Background(), id)
	return id, nil
}

// loadBotAccountCreds decrypts and returns trading credentials for an exchange account.
func (s *Server) loadBotAccountCreds(ctx context.Context, accountID string) (trader.Credentials, error) {
	var apiKeyEnc, secretEnc string
	var whitelistedIPs []string
	if err := s.pool.QueryRow(ctx,
		`SELECT api_key_enc, secret_enc, whitelisted_ips FROM exchange_accounts WHERE id=$1`, accountID,
	).Scan(&apiKeyEnc, &secretEnc, &whitelistedIPs); err != nil {
		return trader.Credentials{}, err
	}
	apiKey, err := crypto.Decrypt(apiKeyEnc, s.encKey)
	if err != nil {
		return trader.Credentials{}, err
	}
	secret, err := crypto.Decrypt(secretEnc, s.encKey)
	if err != nil {
		return trader.Credentials{}, err
	}
	return trader.Credentials{APIKey: apiKey, SecretKey: secret, AccountID: accountID, WhitelistedIPs: whitelistedIPs}, nil
}

// loadAccountExchangeName returns just the "bybit"/"binance" column for an account —
// a cheap indexed-PK lookup for call sites (computeBotStrategyCols's auto-raise logic)
// that only need to pick the right public-instrument-info function and don't need
// decrypted credentials or a full trader.Exchange.
func (s *Server) loadAccountExchangeName(ctx context.Context, accountID string) (string, error) {
	var exchangeName string
	if err := s.pool.QueryRow(ctx,
		`SELECT exchange FROM exchange_accounts WHERE id=$1`, accountID,
	).Scan(&exchangeName); err != nil {
		return "", err
	}
	return exchangeName, nil
}

// loadBotAccountExchange resolves an exchange account's trader.Exchange (Bybit or
// Binance) — the Exchange-returning counterpart to loadBotAccountCreds, added for
// Plan #4c's migration. loadBotAccountCreds itself is left unchanged.
func (s *Server) loadBotAccountExchange(ctx context.Context, accountID string) (trader.Exchange, error) {
	var apiKeyEnc, secretEnc, exchangeName string
	var whitelistedIPs []string
	if err := s.pool.QueryRow(ctx,
		`SELECT api_key_enc, secret_enc, exchange, whitelisted_ips FROM exchange_accounts WHERE id=$1`, accountID,
	).Scan(&apiKeyEnc, &secretEnc, &exchangeName, &whitelistedIPs); err != nil {
		return nil, err
	}
	apiKey, err := crypto.Decrypt(apiKeyEnc, s.encKey)
	if err != nil {
		return nil, err
	}
	secret, err := crypto.Decrypt(secretEnc, s.encKey)
	if err != nil {
		return nil, err
	}
	creds := trader.Credentials{APIKey: apiKey, SecretKey: secret, AccountID: accountID, WhitelistedIPs: whitelistedIPs}
	return strategy.ResolveExchange(exchangeName, creds, trader.NewTradeStream(creds)), nil
}

// stoppedStrategy is a stopped strategy row considered for deletion by
// cleanupStoppedBotStrategies/cleanupStoppedStrategies.
type stoppedStrategy struct {
	id        string
	symbol    string
	category  string
	direction string
}

// cleanupStoppedBotStrategies deletes stopped bot strategies that have no open exchange position.
// Called each tick for bots configured with after_stop_mode="delete".
//
// For news bots (bybit-news activation signal) stopped strategies are held for lifetime_minutes
// (the same window configured in the signal) so that processNewsBots cannot immediately re-create
// the same strategy after a TP/SL close. Once the window expires the record is deleted.
func (s *Server) cleanupStoppedBotStrategies(ctx context.Context, b botEngineRow, cfg botCfgJSON) {
	// Detect news bot and read its lifetime_minutes.
	isNewsBot := false
	lifetimeMin := 60
	for _, a := range cfg.ActivationSignals {
		if a.Name == "bybit-news" {
			isNewsBot = true
			if v, ok := a.Params["lifetime_minutes"]; ok {
				switch n := v.(type) {
				case float64:
					if n > 0 {
						lifetimeMin = int(n)
					}
				case int:
					if n > 0 {
						lifetimeMin = n
					}
				}
			}
			break
		}
	}

	// For news bots only include strategies older than lifetime_minutes so that the
	// re-creation guard in processNewsBots remains active until the window expires.
	query := `SELECT id, symbol, category, direction FROM strategies WHERE bot_id=$1 AND status='stopped'`
	if isNewsBot {
		query = fmt.Sprintf(`SELECT id, symbol, category, direction FROM strategies
		         WHERE bot_id=$1 AND status='stopped'
		           AND created_at < NOW() - INTERVAL '%d minutes'`, lifetimeMin)
	}

	rows, err := s.pool.Query(ctx, query, b.id)
	if err != nil {
		return
	}
	var stopped []stoppedStrategy
	for rows.Next() {
		var st stoppedStrategy
		if rows.Scan(&st.id, &st.symbol, &st.category, &st.direction) == nil {
			stopped = append(stopped, st)
		}
	}
	rows.Close()

	if len(stopped) == 0 {
		return
	}

	ex, err := s.loadBotAccountExchange(ctx, b.accountID)
	if err != nil {
		s.logBotEvent(ctx, b.id, fmt.Sprintf("Очистка: ошибка загрузки ключей аккаунта: %v", err), "error", "system")
		return
	}

	positions, err := ex.FetchPositions(ctx)
	if err != nil {
		s.logBotEvent(ctx, b.id, fmt.Sprintf("Очистка: ошибка получения позиций с биржи: %v", err), "error", "system")
		return
	}

	openPositions := make(map[string]bool, len(positions))
	for _, p := range positions {
		if size, err2 := strconv.ParseFloat(p.Size, 64); err2 == nil && size > 0 {
			dir := "long"
			if p.Side == "Sell" {
				dir = "short"
			}
			openPositions[p.Symbol+":"+dir] = true
		}
	}

	s.cleanupStoppedStrategies(ctx, b, stopped, openPositions)
}

// cleanupStoppedStrategiesMaxWait is the grace period cleanupStoppedStrategies waits,
// per strategy, for an exchange position it still sees open to close on its own before
// escalating to a persistent alert. Var (not const) so tests can shrink it.
var cleanupStoppedStrategiesMaxWait = 10 * time.Minute

// cleanupStoppedStrategies applies the keep/delete decision for each stopped strategy
// given a snapshot of which symbol+direction slots the exchange still reports an open
// position for. Split out of cleanupStoppedBotStrategies so the decision logic is
// testable without a live exchange connection.
//
// A strategy is deleted ONLY once the exchange confirms its position is actually closed.
// It must NEVER be deleted while openPositions still reports it open — no matter how long
// that has been true. Found live 2026-09-18: this cleanup used to force-delete a strategy
// after a fixed 10-minute grace period even when the position was still open (a hedge
// leg's cycle had been wrongly cleared by a separate startup-reconcile bug), orphaning a
// real ICXUSDT position with no strategy left to manage its TP/SL. Past the grace period
// this now logs a persistent error-level alert instead of deleting, so a human can
// investigate — the row stays until the position genuinely closes.
//
// A strategy is likewise NEVER deleted while it has an ended cycle with no matching
// trade_history row yet. closeCycle's own RecordStrategyTrade write (and ClosedPnlSyncer's
// fallback attribution) both depend on the strategies row still existing to resolve
// strategy_id/bot_id — once this DELETE runs, that context is gone for good, and the close
// permanently falls back to an unattributed source='manual' row with no strategy or bot
// linked. Found via a full account audit, 2026-10-18: a bot that stops and deletes one
// strategy per symbol right after its TP closes raced ahead of its own trade recorder on
// dozens of closes. Same grace-period/escalation pattern as the open-position guard above —
// this is a timing race the recorder should win within seconds, not a permanent block.
func (s *Server) cleanupStoppedStrategies(ctx context.Context, b botEngineRow, stopped []stoppedStrategy, openPositions map[string]bool) {
	for _, st := range stopped {
		posKey := st.symbol + ":" + st.direction
		if openPositions[posKey] {
			now := time.Now()
			firstSeen, _ := s.cleanupWaiters.LoadOrStore(st.id, now)
			waited := now.Sub(firstSeen.(time.Time))
			if waited < cleanupStoppedStrategiesMaxWait {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Очистка: стратегия %s ожидает закрытия позиции на бирже", st.symbol),
					"info", "strategy")
			} else {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Очистка: стратегия %s — позиция всё ещё открыта спустя %v, требуется ручная проверка (стратегия НЕ удаляется)", st.symbol, cleanupStoppedStrategiesMaxWait),
					"error", "strategy")
			}
			continue
		}
		var tradeHistoryGapExists bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM strategy_cycles sc
				WHERE sc.strategy_id = $1 AND sc.ended_at IS NOT NULL
				  AND NOT EXISTS (
					SELECT 1 FROM trade_history th
					WHERE th.strategy_id = sc.strategy_id AND th.cycle_num = sc.cycle_num AND th.is_partial = false
				  )
			)`, st.id,
		).Scan(&tradeHistoryGapExists); err != nil {
			s.logBotEvent(ctx, b.id,
				fmt.Sprintf("Очистка: ошибка проверки истории сделок для %s: %v", st.symbol, err),
				"error", "strategy")
			continue
		}
		if tradeHistoryGapExists {
			now := time.Now()
			firstSeen, _ := s.cleanupWaiters.LoadOrStore(st.id, now)
			waited := now.Sub(firstSeen.(time.Time))
			if waited < cleanupStoppedStrategiesMaxWait {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Очистка: стратегия %s ожидает записи в историю сделок", st.symbol),
					"info", "strategy")
			} else {
				s.logBotEvent(ctx, b.id,
					fmt.Sprintf("Очистка: стратегия %s — запись в историю сделок отсутствует спустя %v, требуется ручная проверка (стратегия НЕ удаляется)", st.symbol, cleanupStoppedStrategiesMaxWait),
					"error", "strategy")
			}
			continue
		}
		// Delete first, record the symbol run in history only once that actually
		// succeeds. Previously this order was reversed ("record before deletion so
		// consecutive-run checks stay accurate even after the row is gone") — but a
		// DELETE can fail (e.g. FK violation: another strategy's hedged_strategy_id
		// still points at this row) and then just repeats every tick forever, writing
		// a fresh bot_symbol_history row each time while the strategy itself is never
		// actually removed. Found live (2026-08-13): a strategy stuck behind
		// strategies_hedged_strategy_id_fkey wrote 10+ history rows in 5 minutes.
		if _, err := s.pool.Exec(ctx, `DELETE FROM strategies WHERE id=$1`, st.id); err != nil {
			s.logBotEvent(ctx, b.id,
				fmt.Sprintf("Очистка: ошибка удаления стратегии %s: %v", st.symbol, err),
				"error", "strategy")
			continue
		}
		s.pool.Exec(ctx, //nolint:errcheck
			`INSERT INTO bot_symbol_history (bot_id, symbol) VALUES ($1, $2)`,
			b.id, st.symbol)
		s.cleanupWaiters.Delete(st.id)
		s.engine.ForceRemoveStrategy(ctx, st.id, b.accountID)
		s.logBotEvent(ctx, b.id,
			fmt.Sprintf("Очистка: стратегия %s удалена (позиция закрыта)", st.symbol),
			"info", "strategy")
	}
}

// parseLeverage extracts the numeric leverage from strings like "50x".
func parseLeverage(s string) int {
	if s == "" {
		return 0
	}
	var n int
	if _, err := fmt.Sscanf(s, "%dx", &n); err == nil {
		return n
	}
	return 0
}

// processNewsBots scans new Bybit listing announcements and creates strategies
// for bots whose activation_signals include "bybit-news".
func (s *Server) processNewsBots(ctx context.Context) {
	defer recoverEngine("processNewsBots")
	// Load active bots from DB
	rows, err := s.pool.Query(ctx, `
		SELECT id, owner_id, account_id,
		       symbol_whitelist, symbol_blacklist,
		       strategy_config, max_strategies, max_margin_usdt, auto_mode,
		       max_long_strategies, max_short_strategies
		FROM bots
		WHERE status = 'active' AND account_id IS NOT NULL`)
	if err != nil {
		log.Printf("news bot: load bots: %v", err)
		return
	}
	var bots []botEngineRow
	for rows.Next() {
		var b botEngineRow
		if err := rows.Scan(
			&b.id, &b.ownerID, &b.accountID,
			&b.whitelist, &b.blacklist,
			&b.stratCfg, &b.maxStrat, &b.maxMargin, &b.autoMode,
			&b.maxLong, &b.maxShort,
		); err == nil {
			bots = append(bots, b)
		}
	}
	rows.Close()

	if len(bots) == 0 {
		return
	}

	allSymbols, _ := trader.FetchAllLinearSymbols(ctx)

	// Find bots with bybit-news activation signal
	var newsBots []struct {
		row botEngineRow
		cfg botCfgJSON
	}
	for _, b := range bots {
		var cfg botCfgJSON
		if err := json.Unmarshal(b.stratCfg, &cfg); err != nil {
			continue
		}
		hasNews := false
		for _, a := range cfg.ActivationSignals {
			if a.Name == "bybit-news" {
				hasNews = true
				break
			}
		}
		if hasNews {
			newsBots = append(newsBots, struct {
				row botEngineRow
				cfg botCfgJSON
			}{row: b, cfg: cfg})
		}
	}
	if len(newsBots) == 0 {
		return
	}

	// Fetch all recent listing announcements (broad 24 h window).
	// Per-bot lifetime_minutes filtering happens inside the bot loop below.
	announcements, err := bybitnews.ListingAnnouncementsFromDB(ctx, s.pool, time.Now().Add(-24*time.Hour))
	if err != nil {
		log.Printf("news bot: listing announcements: %v", err)
		return
	}
	if len(announcements) == 0 {
		return
	}

	// Build a set of known exchange symbols for availability gating.
	allSymSet := make(map[string]bool, len(allSymbols))
	for _, s := range allSymbols {
		allSymSet[s] = true
	}

	for _, nb := range newsBots {
		b := nb.row
		cfg := nb.cfg
		if !b.autoMode {
			continue
		}

		// Read lifetime_minutes from the bybit-news signal params (default 60).
		// This controls both how long after an announcement the strategy can open
		// and how long a stopped strategy blocks re-entry.
		lifetimeMin := 60
		for _, a := range cfg.ActivationSignals {
			if a.Name == "bybit-news" {
				if v, ok := a.Params["lifetime_minutes"]; ok {
					switch n := v.(type) {
					case float64:
						if n > 0 {
							lifetimeMin = int(n)
						}
					case int:
						if n > 0 {
							lifetimeMin = n
						}
					}
				}
				break
			}
		}
		windowCutoff := time.Now().Add(-time.Duration(lifetimeMin) * time.Minute)

		for _, ann := range announcements {
			// Skip announcements outside this bot's lifetime window.
			if ann.CreatedAt.Before(windowCutoff) {
				continue
			}

			for _, sym := range ann.Symbols {
				// Skip symbols not yet available on the exchange.
				// New listings may be announced before the perpetual contract is live.
				if len(allSymbols) > 0 && !allSymSet[sym] {
					continue
				}

				// Only long direction for listings
				openDir := "long"
				if cfg.Direction == "short" {
					continue
				}

				// Check max_strategies
				if b.maxStrat > 0 {
					var cnt int
					if err := s.pool.QueryRow(ctx,
						`SELECT COUNT(*) FROM strategies WHERE bot_id = $1 AND status IN ('active','finishing')`,
						b.id).Scan(&cnt); err != nil || cnt >= b.maxStrat {
						continue
					}
				}
				// Check per-direction limits
				if dirLimit := b.maxLong; openDir == "long" && dirLimit > 0 {
					var cnt int
					if err := s.pool.QueryRow(ctx,
						`SELECT COUNT(*) FROM strategies WHERE bot_id = $1 AND direction = 'long' AND status IN ('active','finishing')`,
						b.id).Scan(&cnt); err != nil || cnt >= dirLimit {
						continue
					}
				}

				// Guard: skip if strategy already active/finishing OR was stopped within
				// the bot's lifetime window (prevents re-entry on the same announcement).
				var existing int
				if err := s.pool.QueryRow(ctx,
					fmt.Sprintf(`SELECT COUNT(*) FROM strategies
					 WHERE symbol = $1 AND direction = $2
					   AND (bot_id = $3 OR (bot_id IS NULL AND owner_id = $4 AND account_id = $5))
					   AND (
					     status IN ('active','finishing')
					     OR (status = 'stopped' AND created_at > NOW() - INTERVAL '%d minutes')
					   )`, lifetimeMin),
					sym, openDir, b.id, b.ownerID, b.accountID).Scan(&existing); err != nil || existing > 0 {
					continue
				}

				// Determine leverage: from announcement, fallback to bot config
				levOverride := 0
				if ann.MaxLeverage != nil {
					levOverride = parseLeverage(*ann.MaxLeverage)
				}

				if _, err := s.createBotStrategy(ctx, b, cfg, sym, openDir, levOverride, "", nil); err != nil {
					if !strings.Contains(err.Error(), "unique") {
						s.logBotEvent(ctx, b.id, fmt.Sprintf("Bybit News: ошибка открытия %s %s: %v", sym, openDir, err), "error", "strategy")
					}
				} else {
					s.logBotEvent(ctx, b.id, fmt.Sprintf("Bybit News: открыта стратегия %s %s (плечо %dx)", sym, openDir, levOverride), "info", "strategy")
				}
			}
		}
	}
}

// logBotEvent inserts a bot event into bot_events table.
func (s *Server) logBotEvent(ctx context.Context, botID, msg, level, category string) {
	s.pool.Exec(ctx, //nolint:errcheck
		`INSERT INTO bot_events (bot_id, message, level, category) VALUES ($1, $2, $3, $4)`,
		botID, msg, level, category)
}

// runReactiveProcessor drains reactiveSignals and dispatches each opportunity
// to processBotSymbol with a semaphore of 20 concurrent workers.
func (s *Server) runReactiveProcessor(ctx context.Context) {
	const workers = 20
	sem := make(chan struct{}, workers)
	for {
		select {
		case <-ctx.Done():
			return
		case opp := <-s.reactiveSignals:
			sem <- struct{}{}
			go func(o reactiveOpp) {
				defer func() { <-sem }()
				defer recoverEngine("processBotSymbol " + o.symbol)
				s.processBotSymbol(ctx, o.exchange, o.symbol, o.interval, o.hash, o.state)
			}(opp)
		}
	}
}

// runNewsBotTicker polls the local DB every 5 seconds for new Bybit listing
// announcements and immediately creates strategies for news bots.
func (s *Server) runNewsBotTicker(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	running := make(chan struct{}, 1) // prevents concurrent processNewsBots calls
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			select {
			case running <- struct{}{}: // acquired
				go func() {
					defer func() { <-running }()
					s.processNewsBots(ctx)
				}()
			default: // previous call still running, skip tick
			}
		}
	}
}

// processWhaleBots scans whale_events and creates strategies for bots
// whose activation_signals include "whale".
func (s *Server) processWhaleBots(ctx context.Context) {
	defer recoverEngine("processWhaleBots")
	rows, err := s.pool.Query(ctx, `
		SELECT id, owner_id, account_id,
		       symbol_whitelist, symbol_blacklist,
		       strategy_config, max_strategies, max_margin_usdt, auto_mode,
		       max_long_strategies, max_short_strategies
		FROM bots
		WHERE status = 'active' AND account_id IS NOT NULL`)
	if err != nil {
		log.Printf("whale bot: load bots: %v", err)
		return
	}
	var bots []botEngineRow
	for rows.Next() {
		var b botEngineRow
		if err := rows.Scan(
			&b.id, &b.ownerID, &b.accountID,
			&b.whitelist, &b.blacklist,
			&b.stratCfg, &b.maxStrat, &b.maxMargin, &b.autoMode,
			&b.maxLong, &b.maxShort,
		); err == nil {
			bots = append(bots, b)
		}
	}
	rows.Close()

	if len(bots) == 0 {
		return
	}

	allSymbols, _ := trader.FetchAllLinearSymbols(ctx)
	allSymSet := make(map[string]bool, len(allSymbols))
	for _, sym := range allSymbols {
		allSymSet[sym] = true
	}

	delistSymbols := s.GetDelistingSymbols()

	type whaleBot struct {
		row           botEngineRow
		cfg           botCfgJSON
		thresholdUSDT float64
		minWallets    int
		ttlHours      float64
	}

	var whaleBots []whaleBot
	for _, b := range bots {
		var cfg botCfgJSON
		if err := json.Unmarshal(b.stratCfg, &cfg); err != nil {
			continue
		}
		for _, a := range cfg.ActivationSignals {
			if a.Name != "whale" {
				continue
			}
			threshold := 50000.0
			if v, ok := a.Params["threshold_usdt"]; ok {
				if n, ok := v.(float64); ok && n > 0 {
					threshold = n
				}
			}
			minW := 3
			if v, ok := a.Params["min_wallets"]; ok {
				if n, ok := v.(float64); ok && n >= 1 {
					minW = int(n)
				}
			}
			ttl := 1.0
			if v, ok := a.Params["ttl_hours"]; ok {
				if n, ok := v.(float64); ok && n > 0 {
					ttl = n
				}
			}
			whaleBots = append(whaleBots, whaleBot{
				row: b, cfg: cfg,
				thresholdUSDT: threshold,
				minWallets:    minW,
				ttlHours:      ttl,
			})
			break
		}
	}

	if len(whaleBots) == 0 {
		return
	}

	for _, wb := range whaleBots {
		b := wb.row
		cfg := wb.cfg
		if !b.autoMode {
			continue
		}

		type whaleSignal struct {
			symbol    string
			direction string
			count     int
		}
		sigRows, err := s.pool.Query(ctx, `
			SELECT symbol, direction, COUNT(DISTINCT address) AS cnt
			FROM whale_events
			WHERE detected_at >= now() - ($1 * interval '1 hour')
			  AND amount_usd >= $2
			GROUP BY symbol, direction
			HAVING COUNT(DISTINCT address) >= $3
			ORDER BY cnt DESC`,
			wb.ttlHours, wb.thresholdUSDT, wb.minWallets)
		if err != nil {
			log.Printf("whale bot: query events: %v", err)
			continue
		}
		var whaleSignals []whaleSignal
		for sigRows.Next() {
			var ws whaleSignal
			if err := sigRows.Scan(&ws.symbol, &ws.direction, &ws.count); err == nil {
				whaleSignals = append(whaleSignals, ws)
			}
		}
		sigRows.Close()

		if len(whaleSignals) == 0 {
			continue
		}

		s.ensureBotWorker(ctx, b.id)

		for _, ws := range whaleSignals {
			if len(allSymbols) > 0 && !allSymSet[ws.symbol] {
				continue // symbol not listed on Bybit
			}
			if !symbolPassesHedgeFilter(ws.symbol, b.whitelist, b.blacklist, delistSymbols) {
				continue
			}

			var openDir string
			switch {
			case cfg.Direction == "long" && ws.direction == "buy":
				openDir = "long"
			case cfg.Direction == "short" && ws.direction == "sell":
				openDir = "short"
			case cfg.Direction == "both":
				if ws.direction == "buy" {
					openDir = "long"
				} else if ws.direction == "sell" {
					openDir = "short"
				}
			}
			if openDir == "" {
				continue
			}

			// Skip if strategy already open for this bot+symbol+direction
			var existing int
			if err := s.pool.QueryRow(ctx,
				`SELECT COUNT(*) FROM strategies
				 WHERE bot_id = $1 AND symbol = $2 AND direction = $3
				   AND status IN ('active','finishing')`,
				b.id, ws.symbol, openDir,
			).Scan(&existing); err == nil && existing > 0 {
				continue
			}

			s.logBotEvent(ctx, b.id,
				fmt.Sprintf("Кит: %s %s — %d кошельков (порог=$%.0f, окно=%.1fч)",
					ws.symbol, openDir, ws.count, wb.thresholdUSDT, wb.ttlHours),
				"info", "whale")
			s.sendBotOpportunity(b.id, botOpportunity{
				sym:    ws.symbol,
				dir:    openDir,
				score:  float64(ws.count),
				source: "whale",
			})
		}
	}
}

// runWhaleBotTicker polls whale_events every 60 seconds and triggers whale bots.
func (s *Server) runWhaleBotTicker(ctx context.Context) {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	running := make(chan struct{}, 1)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			select {
			case running <- struct{}{}:
				go func() {
					defer func() { <-running }()
					s.processWhaleBots(ctx)
				}()
			default:
			}
		}
	}
}

// processBotSymbol checks all active bots for a given symbol/interval/state and
// opens strategies where applicable, replicating the logic of botEngineTick but
// scoped to a single symbol that just fired a signal.
func (s *Server) processBotSymbol(ctx context.Context, exchange, symbol, interval, hash string, state signal.State) {
	s.botSnapshotMu.RLock()
	bots := make([]botEngineRow, len(s.botSnapshot))
	copy(bots, s.botSnapshot)
	cfgsSnap := make(map[string]botCfgJSON, len(s.botSnapshotCfgs))
	for k, v := range s.botSnapshotCfgs {
		cfgsSnap[k] = v
	}
	s.botSnapshotMu.RUnlock()

	if len(bots) == 0 {
		return
	}

	s.allSymbolsSnapMu.RLock()
	allSymbols := s.allSymbolsSnap
	if exchange == "binance" {
		s.binanceSymbolsMu.Lock()
		allSymbols = s.binanceSymbolsSnap
		s.binanceSymbolsMu.Unlock()
	}
	s.allSymbolsSnapMu.RUnlock()

	for _, b := range bots {
		if b.exchange != exchange {
			continue
		}
		cfg, ok := cfgsSnap[b.id]
		if !ok {
			continue
		}
		if len(cfg.ActivationSignals) == 0 {
			continue
		}

		if _, ok := cfg.structureSignal(); ok {
			continue
		}

		// Determine this bot's interval
		botInterval := "15"
		for _, a := range cfg.ActivationSignals {
			if v, ok := a.Params["tf"].(string); ok && v != "" {
				botInterval = v
				break
			}
		}
		if botInterval != interval {
			continue
		}

		// Compute this bot's signal config hash and compare with the fired hash.
		// NOTE: HashConfigs includes the symbol in the digest, so we must pass
		// the actual symbol here — NOT "" (which would produce a different hash
		// and never match the hash emitted by the compute unit).
		// Must resolve custom-signal-combo entries the same way botEngineTick's
		// subscription side does (STEP 3b) — otherwise this hash is computed over the
		// raw unresolved entries while the subscription was keyed by the resolved ones,
		// and the two never match for any bot using a custom signal.
		sigCfgs := s.resolveBotSignalConfigs(ctx, cfg.ActivationSignals)
		botHash := signal.HashConfigs(symbol, interval, sigCfgs)
		if botHash != hash {
			continue
		}

		// Check this symbol passes the bot's whitelist/blacklist
		delistSymbols := s.GetDelistingSymbols()
		botSymbols := resolveSymbolList(b.whitelist, b.blacklist, delistSymbols, allSymbols)
		found := false
		for _, sym := range botSymbols {
			if sym == symbol {
				found = true
				break
			}
		}
		if !found {
			continue
		}

		botState := state
		if exchange == "binance" {
			var ok bool
			botState, ok = computeStateWithTimeout(botEngineSymbolStateTimeout, func() signal.State {
				return s.signalEngine.ForExchange(exchange).ComputeMultiTFState(symbol, sigCfgs)
			})
			if !ok || botState == signal.Neutral {
				continue
			}
		}

		// Check direction
		var openDir string
		switch cfg.Direction {
		case "long":
			if botState == signal.Buy {
				openDir = "long"
			}
		case "short":
			if botState == signal.Sell {
				openDir = "short"
			}
		default:
			if botState == signal.Buy {
				openDir = "long"
			} else if botState == signal.Sell {
				openDir = "short"
			}
		}
		if openDir == "" {
			continue
		}

		// Reactive path only fires for auto_mode bots.
		if !b.autoMode {
			continue
		}

		// Route the opportunity through the bot's dedicated worker goroutine.
		// The worker applies limits and ranking — no race conditions possible
		// because only one goroutine per bot ever calls createBotStrategy.
		s.ensureBotWorker(ctx, b.id)
		reactiveScore := computeOpportunityScore(s.signalEngine.ForExchange(exchange), symbol, interval, sigCfgs, cfg.PrioritySignal)
		s.sendBotOpportunity(b.id, botOpportunity{
			sym: symbol, dir: openDir, score: reactiveScore, source: "reactive",
		})
	}
}

func (s *Server) botSymbolsForExchange(ctx context.Context, exchangeName string) []string {
	if exchangeName == "binance" {
		s.binanceSymbolsMu.Lock()
		defer s.binanceSymbolsMu.Unlock()
		if time.Since(s.binanceSymbolsAt) < 5*time.Minute {
			return s.binanceSymbolsSnap
		}
		if symbols := fetchBinanceFuturesSymbols(ctx, proxy.HTTPClient()); len(symbols) != 0 {
			s.binanceSymbolsSnap = symbols
			s.binanceSymbolsAt = time.Now()
		}
		return s.binanceSymbolsSnap
	}
	symbols, _ := trader.FetchAllLinearSymbols(ctx)
	return symbols
}

func (s *Server) subscribeBinanceBotSignals(symbol, interval string, configs []signal.Config) {
	hub := s.signalEngine.ForExchange("binance").Hub()
	hash := signal.HashConfigs(symbol, interval, configs)
	timeframes := make(map[string]struct{})
	for _, cfg := range configs {
		timeframes[cfg.Str("tf", "15")] = struct{}{}
	}
	for tf := range timeframes {
		hub.Subscribe(symbol, tf, func([]signal.Candle) {
			select {
			case s.reactiveSignals <- reactiveOpp{exchange: "binance", symbol: symbol, interval: interval, hash: hash}:
			default:
			}
		})
	}
}
