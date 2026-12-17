// services/api-gateway/hedge_engine.go
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"sis/pkg/signal"
	"sis/pkg/trader"
)

const hedgeEngineInterval = 30 * time.Second

// hedgeWatchEntry holds the WS activation threshold for a single symbol.
// When markPrice crosses threshold in the loss direction, an immediate tick fires.
type hedgeWatchEntry struct {
	threshold float64
	isLong    bool // true: trigger when markPrice <= threshold; false: >= threshold
}

// runHedgeEngine runs the hedge bot automation loop every 30 s.
// Also reacts immediately when a WS price callback crosses an activation threshold.
func (s *Server) runHedgeEngine(ctx context.Context) {
	ticker := time.NewTicker(hedgeEngineInterval)
	defer ticker.Stop()
	defer func() {
		s.hedgeWatchMu.Lock()
		old := s.hedgeUnsubs
		s.hedgeUnsubs = nil
		s.hedgeWatches = make(map[string]hedgeWatchEntry)
		s.hedgeWatchMu.Unlock()
		for _, u := range old {
			u()
		}
	}()

	s.hedgeEngineTick(ctx)
	lastTick := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			lastTick = time.Now()
			s.hedgeEngineTick(ctx)
		case <-s.hedgeTriggerCh:
			if time.Since(lastTick) < 2*time.Second {
				continue
			}
			lastTick = time.Now()
			log.Printf("hedge engine: WS price trigger → немедленная проверка хеджей")
			s.hedgeEngineTick(ctx)
		case mainID := <-s.flipChan:
			s.handleMainTpFlip(ctx, mainID)
		}
	}
}

// hedgeEngineTick loads all active hedge and matrix bots and processes each one.
func (s *Server) hedgeEngineTick(ctx context.Context) {
	defer recoverEngine("hedgeEngineTick")
	// Bound the whole tick so a hung ctx-aware call (slow Bybit request, DB row lock)
	// aborts instead of freezing the engine loop indefinitely.
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	rows, err := s.pool.Query(ctx, `
		SELECT id, owner_id, account_id,
		       symbol_whitelist, symbol_blacklist,
		       strategy_config
		FROM bots
		WHERE status = 'active'
		  AND account_id IS NOT NULL
		  AND strategy_config->>'bot_kind' IN ('hedge', 'matrix')`)
	if err != nil {
		log.Printf("hedge engine tick: %v", err)
		return
	}

	type hedgeBotRow struct {
		id        string
		ownerID   string
		accountID string
		whitelist []string
		blacklist []string
		stratCfg  []byte
	}

	var bots []hedgeBotRow
	for rows.Next() {
		var b hedgeBotRow
		if err := rows.Scan(&b.id, &b.ownerID, &b.accountID,
			&b.whitelist, &b.blacklist, &b.stratCfg); err == nil {
			bots = append(bots, b)
		}
	}
	rows.Close()

	newWatches := make(map[string]hedgeWatchEntry)
	newPairedWatches := make(map[string]pairedCloseWatchEntry)
	for _, b := range bots {
		// Per-bot recovery: a panic while processing one bot must not abort the whole
		// tick (which would freeze every other hedge/matrix bot until restart).
		func() {
			defer recoverEngine("hedge/matrix bot " + b.id)
			var cfg botCfgJSON
			if err := json.Unmarshal(b.stratCfg, &cfg); err != nil {
				return
			}
			switch cfg.BotKind {
			case "hedge":
				s.processHedgeBot(ctx, b.id, b.ownerID, b.accountID, b.whitelist, b.blacklist, cfg, newWatches, newPairedWatches)
			case "matrix":
				s.processMatrixBot(ctx, b.id, b.ownerID, b.accountID, b.whitelist, b.blacklist, cfg, newPairedWatches)
			}
		}()
	}
	s.applyHedgeWatches(newWatches)
	s.applyPairedCloseWatches(newPairedWatches)
}

// processHedgeBot processes a single hedge bot for one tick:
//  1. Fetches open exchange positions.
//  2. Checks existing hedges for deactivation.
//  3. Checks unhedged positions for activation.
func (s *Server) processHedgeBot(ctx context.Context, botID, ownerID, accountID string, whitelist, blacklist []string, cfg botCfgJSON, watches map[string]hedgeWatchEntry, pairedWatches map[string]pairedCloseWatchEntry) {
	ex, err := s.loadBotAccountExchange(ctx, accountID)
	if err != nil {
		s.publishHedgeActivationChecks(ctx, botID, "account_unavailable", nil)
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: ошибка ключей аккаунта: %v", err), "error", "system")
		return
	}

	rawPositions, err := ex.FetchPositions(ctx)
	if err != nil {
		s.publishHedgeActivationChecks(ctx, botID, "positions_unavailable", nil)
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: ошибка получения позиций: %v", err), "error", "system")
		return
	}

	posMap, badPositions := buildHedgePosMap(rawPositions)

	for _, p := range badPositions {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: позиция %s %s (size=%s) отфильтрована — невалидный avgPrice=%q или markPrice=%q",
				p.Symbol, p.Side, p.Size, p.EntryPrice, p.MarkPrice),
			"warn", "system")
	}

	s.checkHedgeDeactivation(ctx, botID, accountID, cfg, ex, posMap)
	checks := s.checkHedgeActivation(ctx, botID, ownerID, accountID, whitelist, blacklist, cfg, ex, posMap, watches)
	for _, position := range badPositions {
		check := newHedgeActivationCheck(position.Symbol, hedgeSideToDir(position.Side), cfg)
		check.Result = "invalid_position"
		checks = append(checks, check)
	}
	s.buildPairedCloseWatches(ctx, botID, accountID, "hedge", cfg, posMap, pairedWatches)
	if cfg.RescuePartialCloseEnabled {
		s.checkRescuePartialClose(ctx, botID, accountID, cfg, ex, posMap)
	}
	s.publishHedgeActivationChecks(ctx, botID, "checked", checks)
}

// ── Data types ────────────────────────────────────────────────────────────────

// hedgePosInfo holds parsed position data used for hedge decisions.
type hedgePosInfo struct {
	Symbol        string
	Side          string // "Buy" | "Sell"
	Size          float64
	SizeStr       string // raw exchange size string — used verbatim as reduce-only close qty
	EntryPrice    float64
	MarkPrice     float64
	UnrealisedPnl float64
	Leverage      float64
}

// buildHedgePosMap indexes positions by symbol → exchange-side → hedgePosInfo.
// Positions with zero size are excluded.
// Returns the posMap and a slice of raw positions that had size>0 but were
// filtered due to invalid avgPrice or markPrice (for diagnostic logging).
func buildHedgePosMap(positions []trader.Position) (map[string]map[string]hedgePosInfo, []trader.Position) {
	m := make(map[string]map[string]hedgePosInfo)
	var filtered []trader.Position
	for _, raw := range positions {
		p, ok := parseHedgePos(raw)
		if !ok {
			size, _ := strconv.ParseFloat(raw.Size, 64)
			if size > 0 {
				filtered = append(filtered, raw)
			}
			continue
		}
		if m[p.Symbol] == nil {
			m[p.Symbol] = make(map[string]hedgePosInfo)
		}
		m[p.Symbol][p.Side] = p
	}
	return m, filtered
}

// parseHedgePos parses a raw trader.Position into hedgePosInfo.
// Returns false if the position is empty or contains invalid data.
func parseHedgePos(raw trader.Position) (hedgePosInfo, bool) {
	size, err := strconv.ParseFloat(raw.Size, 64)
	if err != nil || size <= 0 {
		return hedgePosInfo{}, false
	}
	entry, err := strconv.ParseFloat(raw.EntryPrice, 64)
	if err != nil || entry <= 0 {
		return hedgePosInfo{}, false
	}
	mark, err := strconv.ParseFloat(raw.MarkPrice, 64)
	if err != nil || mark <= 0 {
		return hedgePosInfo{}, false
	}
	pnl, _ := strconv.ParseFloat(raw.UnrealisedPnl, 64)
	lev, _ := strconv.ParseFloat(raw.Leverage, 64)
	if lev <= 0 {
		lev = 1
	}
	return hedgePosInfo{
		Symbol:        raw.Symbol,
		Side:          raw.Side,
		Size:          size,
		SizeStr:       raw.Size,
		EntryPrice:    entry,
		MarkPrice:     mark,
		UnrealisedPnl: pnl,
		Leverage:      lev,
	}, true
}

// ── Direction helpers ─────────────────────────────────────────────────────────

func hedgeDirToSide(dir string) string {
	if dir == "long" {
		return "Buy"
	}
	return "Sell"
}

func hedgeSideToDir(side string) string {
	if side == "Buy" {
		return "long"
	}
	return "short"
}

func oppositeHedgeDir(dir string) string {
	if dir == "long" {
		return "short"
	}
	return "long"
}

// ── Metric helpers ────────────────────────────────────────────────────────────

// hedgeDrawdown returns how far the position is from entry in %, always ≥ 0 when losing.
func hedgeDrawdown(p hedgePosInfo) float64 {
	if p.Side == "Buy" { // long: losing when mark < entry
		return (p.EntryPrice - p.MarkPrice) / p.EntryPrice * 100
	}
	// short: losing when mark > entry
	return (p.MarkPrice - p.EntryPrice) / p.EntryPrice * 100
}

// hedgeROI returns ROI % relative to initial margin.
func hedgeROI(p hedgePosInfo) float64 {
	margin := p.EntryPrice * p.Size / p.Leverage
	if margin == 0 {
		return 0
	}
	return p.UnrealisedPnl / margin * 100
}

// ── Criteria checkers ─────────────────────────────────────────────────────────

// meetsActivationCriteria returns true when the main position should trigger a hedge.
//
// Sign convention for threshold:
//
//	negative → activate when position is LOSING by |threshold| (drawdown trigger)
//	positive → activate when position is PROFITABLE by threshold (buffer/profit trigger)
func meetsActivationCriteria(p hedgePosInfo, cfg botCfgJSON) bool {
	threshold := cfg.HedgeActValue
	switch cfg.HedgeActType {
	case 0, 1: // last_order% / drawdown% — hedgeDrawdown: positive=losing, negative=profitable
		if threshold < 0 {
			return hedgeDrawdown(p) >= -threshold // drawdown >= |threshold|
		} else if threshold > 0 {
			return hedgeDrawdown(p) <= -threshold // profitable by >= threshold%
		}
		return false
	case 2: // pnl$
		if threshold < 0 {
			return p.UnrealisedPnl <= threshold // pnl ≤ threshold (loss)
		} else if threshold > 0 {
			return p.UnrealisedPnl >= threshold // pnl ≥ threshold (gain)
		}
		return false
	case 3: // roi%
		roi := hedgeROI(p)
		if threshold < 0 {
			return roi <= threshold // roi ≤ threshold (loss)
		} else if threshold > 0 {
			return roi >= threshold // roi ≥ threshold (gain)
		}
		return false
	}
	return false
}

// meetsDeactivationCriteria returns true when the main position has recovered enough
// to warrant deactivating the hedge.
func meetsDeactivationCriteria(mainPos hedgePosInfo, cfg botCfgJSON) bool {
	threshold := cfg.HedgeDeactValue
	switch cfg.HedgeDeactType {
	case 0: // drawdown% — deactivate when drawdown is below threshold (recovered)
		return hedgeDrawdown(mainPos) < threshold
	case 1: // pnl$ — deactivate when main pnl ≥ threshold
		return mainPos.UnrealisedPnl >= threshold
	case 2: // roi% — deactivate when main roi ≥ threshold
		return hedgeROI(mainPos) >= threshold
	case 3: // last_order% — treat as drawdown%
		return hedgeDrawdown(mainPos) < threshold
	case 4: // wait_pair — only paired-close condition controls deactivation
		return false
	}
	return false
}

// meetsPairedCloseCriteria returns true when both positions together satisfy the
// combined P&L/ROI/breakeven condition. accumulatedPnl is this session's
// hedge_sessions.accumulated_pnl (both legs' realized PnL since the last
// paired_close, fee-adjusted where the source event was fee-aware — see
// AccumulateHedgeSessionPnl) — used only by mode 2 (breakeven), which must account for
// realized history, not just the live open position. Modes 0/1 stay live-only.
func meetsPairedCloseCriteria(mainPos, hPos hedgePosInfo, cfg botCfgJSON, accumulatedPnl float64) bool {
	combined := mainPos.UnrealisedPnl + hPos.UnrealisedPnl
	switch cfg.HedgeDeactCloseType {
	case 0: // combined pnl$ ≥ threshold
		return combined >= cfg.HedgeDeactCloseValue
	case 1: // combined roi%
		mainMargin := mainPos.EntryPrice * mainPos.Size / mainPos.Leverage
		hMargin := hPos.EntryPrice * hPos.Size / hPos.Leverage
		totalMargin := mainMargin + hMargin
		if totalMargin == 0 {
			return false
		}
		return combined/totalMargin*100 >= cfg.HedgeDeactCloseValue
	case 2: // breakeven: accumulated realized history + current live position vs threshold
		return accumulatedPnl+combined >= cfg.HedgeBreakevenProfit
	}
	return false
}

// pairedCloseTargetPrice computes the price at which a pair's combined unrealized PnL
// (both legs, given their known entry/size/direction) plus, for breakeven mode,
// накопление, would exactly equal the configured close threshold — the same condition
// meetsPairedCloseCriteria enforces, solved for price instead of evaluated at a known
// price. Used both to decide which price to watch for an early wake-up (component 2/3 of
// docs/superpowers/specs/2026-07-23-paired-close-realtime-design.md) and to drive the
// frontend's chart target-price line via the WS push, replacing the old
// HedgePairCard.tsx client-side formula entirely.
//
// dir must be "long" or "short". accumulatedPnl is ignored for modes 0/1 (live-only, same
// as meetsPairedCloseCriteria) — pass 0 if unknown/inapplicable.
//
// Returns ok=false when there is no finite price (denom ~= 0): the pair's legs are sized
// such that combined PnL doesn't move with price at all (e.g. perfectly-hedged equal
// sizes) — the threshold is either always or never met regardless of price.
func pairedCloseTargetPrice(mainDir, hedgeDir string, mainEntry, hedgeEntry, mainSize, hedgeSize, mainLeverage, hedgeLeverage float64, closeType int, closeValue, accumulatedPnl float64) (float64, bool) {
	dm := 1.0
	if mainDir == "short" {
		dm = -1.0
	}
	dh := 1.0
	if hedgeDir == "short" {
		dh = -1.0
	}

	var effectiveThreshold float64
	switch closeType {
	case 1: // roi%: threshold is a % of total MARGIN (entry*size/leverage per leg), not notional
		effectiveThreshold = (mainEntry*mainSize/mainLeverage + hedgeEntry*hedgeSize/hedgeLeverage) * closeValue / 100
	case 2: // breakeven: накопление already covers part of the threshold
		effectiveThreshold = closeValue - accumulatedPnl
	default: // pnl$: threshold is a flat $ value
		effectiveThreshold = closeValue
	}

	denom := dm*mainSize + dh*hedgeSize
	if denom > -1e-9 && denom < 1e-9 {
		return 0, false
	}
	price := (effectiveThreshold + dm*mainEntry*mainSize + dh*hedgeEntry*hedgeSize) / denom
	return price, true
}

// pairedCloseCurrentValue computes the pair's current progress toward its close threshold
// at the given live price mp — the forward counterpart to pairedCloseTargetPrice (which
// solves the same relationship for price instead of value). Mirrors
// meetsPairedCloseCriteria's three close_type modes exactly: mode 0 (pnl$) and mode 2
// (breakeven) return a dollar current value comparable directly to threshold; mode 1 (roi%)
// returns a percentage.
//
// dir must be "long" or "short", same dm/dh direction-sign convention as
// pairedCloseTargetPrice. accumulatedPnl is накопление — used only by mode 2, same as
// meetsPairedCloseCriteria; pass 0 if unknown/inapplicable for modes 0/1.
func pairedCloseCurrentValue(mainDir, hedgeDir string, mainEntry, hedgeEntry, mainSize, hedgeSize, mainLeverage, hedgeLeverage, mp float64, closeType int, accumulatedPnl float64) float64 {
	dm := 1.0
	if mainDir == "short" {
		dm = -1.0
	}
	dh := 1.0
	if hedgeDir == "short" {
		dh = -1.0
	}

	combined := dm*(mp-mainEntry)*mainSize + dh*(mp-hedgeEntry)*hedgeSize

	switch closeType {
	case 1: // roi%: combined as a % of total margin (entry*size/leverage per leg)
		mainMargin := mainEntry * mainSize / mainLeverage
		hMargin := hedgeEntry * hedgeSize / hedgeLeverage
		totalMargin := mainMargin + hMargin
		if totalMargin == 0 {
			return 0
		}
		return combined / totalMargin * 100
	case 2: // breakeven: накопление + live combined
		return accumulatedPnl + combined
	default: // pnl$: plain combined
		return combined
	}
}

// pairedCloseWatchEntry holds everything the paired-close watcher needs to recompute
// current/pct/target_price and, on a threshold crossing, re-verify and close — without
// re-querying the DB on every price tick. Refreshed once per 30s tick (see
// buildPairedCloseWatches) and additionally by the накопление-change hook (a later task).
type pairedCloseWatchEntry struct {
	botID, accountID, botKind   string
	cfg                         botCfgJSON
	symbol                      string
	mainID, hedgeID             string
	mainDir, hedgeDir           string
	mainEntry, hedgeEntry       float64
	mainSize, hedgeSize         float64
	mainLeverage, hedgeLeverage float64
	accumulatedPnl              float64
}

// buildPairedCloseWatches finds this bot's complete, currently-open pairs (both legs
// active/finishing, matched via an open hedge_sessions row, both legs present with a real
// position in posMap) and adds one watch entry per pair to out, keyed by symbol.
//
// Keyed by symbol only, same as the existing hedgeWatches map — if two different bots both
// have an open pair on the identical symbol, only one gets a live watch entry (last one
// processed wins); the periodic 30s tick remains a full-coverage fallback regardless. This
// is a pre-existing, accepted limitation of the hedgeWatches pattern this mirrors, not a
// new one.
func (s *Server) buildPairedCloseWatches(ctx context.Context, botID, accountID, botKind string, cfg botCfgJSON, posMap map[string]map[string]hedgePosInfo, out map[string]pairedCloseWatchEntry) {
	rows, err := s.pool.Query(ctx, `
		SELECT hs.main_strategy_id, hs.hedge_strategy_id, hs.accumulated_pnl,
		       ms.symbol, ms.direction, hst.direction
		FROM hedge_sessions hs
		JOIN strategies ms ON ms.id = hs.main_strategy_id
		JOIN strategies hst ON hst.id = hs.hedge_strategy_id
		WHERE hs.bot_id = $1 AND hs.ended_at IS NULL
		  AND ms.status IN ('active','finishing') AND hst.status IN ('active','finishing')`,
		botID)
	if err != nil {
		return
	}
	defer rows.Close()

	for rows.Next() {
		var mainID, hedgeID, symbol, mainDir, hedgeDir string
		var accumulatedPnl float64
		if rows.Scan(&mainID, &hedgeID, &accumulatedPnl, &symbol, &mainDir, &hedgeDir) != nil {
			continue
		}
		bySymbol, ok := posMap[symbol]
		if !ok {
			continue
		}
		mainPos, hasMain := bySymbol[hedgeDirToSide(mainDir)]
		hedgePos, hasHedge := bySymbol[hedgeDirToSide(hedgeDir)]
		if !hasMain || !hasHedge {
			continue
		}
		out[symbol] = pairedCloseWatchEntry{
			botID:          botID,
			accountID:      accountID,
			botKind:        botKind,
			cfg:            cfg,
			symbol:         symbol,
			mainID:         mainID,
			hedgeID:        hedgeID,
			mainDir:        mainDir,
			hedgeDir:       hedgeDir,
			mainEntry:      mainPos.EntryPrice,
			hedgeEntry:     hedgePos.EntryPrice,
			mainSize:       mainPos.Size,
			hedgeSize:      hedgePos.Size,
			mainLeverage:   mainPos.Leverage,
			hedgeLeverage:  hedgePos.Leverage,
			accumulatedPnl: accumulatedPnl,
		}
	}
}

// runPairedCloseCheck runs check for symbol, gated by a per-symbol in-flight flag: if a
// check for this symbol is already running, this call is a no-op (dropped) rather than
// blocking or running concurrently — the in-flight check already has the freshest data.
func (s *Server) runPairedCloseCheck(symbol string, check func()) {
	s.pairedCloseInFlightMu.Lock()
	if s.pairedCloseInFlight[symbol] {
		s.pairedCloseInFlightMu.Unlock()
		return
	}
	s.pairedCloseInFlight[symbol] = true
	s.pairedCloseInFlightMu.Unlock()

	defer func() {
		s.pairedCloseInFlightMu.Lock()
		delete(s.pairedCloseInFlight, symbol)
		s.pairedCloseInFlightMu.Unlock()
	}()
	check()
}

// runPairedCloseCheckForAccount additionally bounds concurrent checks to
// pairedCloseSemaphoreSize FOR THE SAME accountID — a different account's checks are
// entirely unaffected, since Bybit's rate limits are per-API-key.
func (s *Server) runPairedCloseCheckForAccount(accountID, symbol string, check func()) {
	s.pairedCloseSemMu.Lock()
	sem, ok := s.pairedCloseSemPer[accountID]
	if !ok {
		sem = make(chan struct{}, pairedCloseSemaphoreSize)
		s.pairedCloseSemPer[accountID] = sem
	}
	s.pairedCloseSemMu.Unlock()

	sem <- struct{}{}
	defer func() { <-sem }()
	s.runPairedCloseCheck(symbol, check)
}

// pairedCloseMsg is the WS message shape pushed to the frontend.
type pairedCloseMsg struct {
	Type            string  `json:"type"`
	MainStrategyID  string  `json:"main_strategy_id"`
	HedgeStrategyID string  `json:"hedge_strategy_id"`
	Current         float64 `json:"current"`
	Threshold       float64 `json:"threshold"`
	CloseType       int     `json:"close_type"`
	Pct             float64 `json:"pct"`
	TargetPrice     float64 `json:"target_price"`
}

// pairedCloseThreshold returns the configured threshold value for entry.cfg's active
// close_type — mirrors the exact mode-to-field mapping already used in
// services/api-gateway/strategy_handler.go's GetHedgeSession and (until this task's
// frontend counterpart lands) frontend/src/components/strategies/HedgePairCard.tsx.
func (entry pairedCloseWatchEntry) threshold() float64 {
	switch entry.cfg.HedgeDeactCloseType {
	case 1:
		return entry.cfg.HedgeDeactCloseValue
	case 2:
		return entry.cfg.HedgeBreakevenProfit
	default:
		return entry.cfg.HedgeDeactCloseValue
	}
}

// recomputeAndPushPairedClose recomputes current/pct/target_price for entry (using its
// cached leg entry/size/leverage and накопление — refreshed by either trigger below) and
// pushes the WS message unconditionally. If the threshold is crossed based on the
// PRECOMPUTED target price, triggers a targeted verify-and-close for entry's bot, which
// re-fetches fresh data before actually deciding to close (see verifyAndClosePairedBot).
func (s *Server) recomputeAndPushPairedClose(entry pairedCloseWatchEntry) {
	threshold := entry.threshold()
	targetPrice, hasTarget := pairedCloseTargetPrice(
		entry.mainDir, entry.hedgeDir,
		entry.mainEntry, entry.hedgeEntry,
		entry.mainSize, entry.hedgeSize,
		entry.mainLeverage, entry.hedgeLeverage,
		entry.cfg.HedgeDeactCloseType, threshold, entry.accumulatedPnl,
	)

	// mp is 0 when the symbol hasn't ticked yet (e.g. right after startup) — we still push
	// the message with Current: 0 in that case rather than skipping it, matching this
	// feature's established "renders nothing until the first message arrives" precedent
	// (docs/superpowers/specs/2026-07-23-paired-close-realtime-design.md, component 7)
	// rather than inventing a new "no data" signal.
	// TODO(plan #4): "bybit" is hardcoded until this reads the account's real
	// exchange — see the identical note in pkg/strategy/cycle.go.
	mp := s.signalEngine.PriceHub().LatestPrice("bybit", entry.symbol)
	current := pairedCloseCurrentValue(
		entry.mainDir, entry.hedgeDir,
		entry.mainEntry, entry.hedgeEntry,
		entry.mainSize, entry.hedgeSize,
		entry.mainLeverage, entry.hedgeLeverage,
		mp, entry.cfg.HedgeDeactCloseType, entry.accumulatedPnl,
	)
	pct := 0.0
	if threshold != 0 {
		pct = current / threshold * 100
	}

	s.broadcast(entry.accountID, pairedCloseMsg{
		Type:            "paired_close",
		MainStrategyID:  entry.mainID,
		HedgeStrategyID: entry.hedgeID,
		Current:         current,
		Threshold:       threshold,
		CloseType:       entry.cfg.HedgeDeactCloseType,
		Pct:             pct,
		TargetPrice:     targetPrice,
	})

	if !hasTarget {
		return
	}

	s.runPairedCloseCheckForAccount(entry.accountID, entry.symbol, func() {
		s.verifyAndClosePairedBot(context.Background(), entry)
	})
}

// loadFreshBotCfg reads botID's CURRENT strategy_config straight from the bots table and
// unmarshals it into a botCfgJSON — same query+unmarshal pattern as handleMainTpFlip's
// config load (see around line 1957). Extracted as its own method so the "read fresh, not
// stale" behavior is independently testable without needing to mock trader.FetchPositions
// (see verifyAndClosePairedBot, which calls this and falls back to a cached snapshot on
// error).
func (s *Server) loadFreshBotCfg(ctx context.Context, botID string) (botCfgJSON, error) {
	var cfgRaw []byte
	if err := s.pool.QueryRow(ctx,
		`SELECT strategy_config FROM bots WHERE id = $1`, botID,
	).Scan(&cfgRaw); err != nil {
		return botCfgJSON{}, err
	}
	var cfg botCfgJSON
	if err := json.Unmarshal(cfgRaw, &cfg); err != nil {
		return botCfgJSON{}, err
	}
	return cfg, nil
}

// verifyAndClosePairedBot re-fetches this account's live positions and re-runs the
// existing, already-tested per-bot close logic (checkHedgeDeactivation for a hedge bot,
// checkMatrixPairedClose for a matrix bot) — the ONLY thing that actually decides to
// close. This function never closes anything itself; it only gets fresh data in front of
// the existing decision logic faster than waiting for the next 30s tick. Scoped to entry's
// one bot (not entry's one pair, and not the whole account/server) — checkHedgeDeactivation
// has significant edge-case handling (standalone hedges, flip-mode recovery, stale-API
// guards) that iterates all of one bot's pairs internally; there is no small, safely-
// extractable "single pair" slice of it without a risky refactor of already-tested,
// edge-case-heavy code on a live-money system, so this deliberately re-runs the whole
// per-bot check rather than a narrower per-pair one.
func (s *Server) verifyAndClosePairedBot(ctx context.Context, entry pairedCloseWatchEntry) {
	ex, err := s.loadBotAccountExchange(ctx, entry.accountID)
	if err != nil {
		return
	}
	rawPositions, err := ex.FetchPositions(ctx)
	if err != nil {
		return
	}
	posMap, _ := buildHedgePosMap(rawPositions)

	// entry.cfg is a snapshot up to ~30s stale (refreshed once per hedge-engine tick — see
	// buildPairedCloseWatches). A user editing the bot's close threshold live (via
	// bots_handler.go's update endpoint) between ticks must take effect immediately for this
	// fast path to serve its purpose, so re-read the CURRENT config here rather than trusting
	// the cached one. Fall back to entry.cfg on error (transient DB hiccup): acting on
	// slightly-stale data beats silently skipping this close check altogether — the next 30s
	// tick self-heals regardless.
	cfg, err := s.loadFreshBotCfg(ctx, entry.botID)
	if err != nil {
		cfg = entry.cfg
	}

	switch entry.botKind {
	case "hedge":
		s.checkHedgeDeactivation(ctx, entry.botID, entry.accountID, cfg, ex, posMap)
	case "matrix":
		s.checkMatrixPairedClose(ctx, entry.botID, entry.accountID, cfg, ex, posMap)
	}
}

// applyPairedCloseWatches replaces the current set of paired-close PriceHub subscriptions
// with newWatches, subscribing to symbols not already watched and unsubscribing those no
// longer present — same lifecycle pattern as applyHedgeWatches (activation).
func (s *Server) applyPairedCloseWatches(newWatches map[string]pairedCloseWatchEntry) {
	s.pairedCloseWatchMu.Lock()
	old := s.pairedCloseUnsubs
	s.pairedCloseUnsubs = nil
	s.pairedCloseWatches = newWatches
	s.pairedCloseWatchMu.Unlock()

	for _, u := range old {
		u()
	}

	hub := s.signalEngine.PriceHub()
	for sym := range newWatches {
		sym := sym
		// TODO(plan #4): "bybit" is hardcoded until this reads the account's real
		// exchange — see the identical note in pkg/strategy/cycle.go.
		u := hub.Subscribe("bybit", sym, func(mp float64) {
			s.pairedClosePriceCallback(sym)
		})
		s.pairedCloseWatchMu.Lock()
		s.pairedCloseUnsubs = append(s.pairedCloseUnsubs, u)
		s.pairedCloseWatchMu.Unlock()
	}
}

// pairedClosePriceCallback is called by PriceHub on each markPrice update for a watched
// symbol, throttled to pairedCloseRecomputeThrottle per symbol. Wrapped in its own
// recover(): this is an entry point from pkg/signal's TickerHub, a call chain not
// necessarily protected by any recover further up — see the MANDATORY panic-safety note
// at the top of this task. A panic anywhere in the downstream recompute/push/verify/close
// chain must not crash the whole process.
func (s *Server) pairedClosePriceCallback(symbol string) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("pairedClosePriceCallback: recovered panic for %s: %v", symbol, r)
		}
	}()

	s.pairedCloseThrottleMu.Lock()
	last, ok := s.pairedCloseLastRecompute[symbol]
	if ok && time.Since(last) < pairedCloseRecomputeThrottle {
		s.pairedCloseThrottleMu.Unlock()
		return
	}
	s.pairedCloseLastRecompute[symbol] = time.Now()
	s.pairedCloseThrottleMu.Unlock()

	s.pairedCloseWatchMu.RLock()
	entry, ok := s.pairedCloseWatches[symbol]
	s.pairedCloseWatchMu.RUnlock()
	if !ok {
		return
	}
	s.recomputeAndPushPairedClose(entry)
}

// onAccumulateChange is registered as strategy.OnAccumulate at startup (see Step 4) — it
// updates the cached watch entry (if any) for whichever pair stratID belongs to, and
// triggers an immediate recompute for that one pair, independent of price ticks.
//
// Wrapped in its own recover(): this is called from pkg/strategy.AccumulateHedgeSessionPnl,
// which is itself reached from FOUR real production call sites, ALL via bare unrecovered
// goroutines (go RecordStrategyTrade(...) at pkg/strategy/cycle.go, startup_reconcile.go,
// services/api-gateway/closed_pnl_syncer.go; go AccumulateMatrixLevelSLPnl(...) at
// pkg/strategy/matrix.go). An unrecovered panic here would crash the ENTIRE process, not
// just this goroutine — every strategy runner managing live positions would stop
// simultaneously. This recover() is a MANDATORY safety requirement, not optional
// defensive style — see this task's corrections section.
func (s *Server) onAccumulateChange(stratID string, netPnl float64) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("onAccumulateChange: recovered panic for strategy %s: %v", stratID, r)
		}
	}()

	s.pairedCloseWatchMu.Lock()
	var found *pairedCloseWatchEntry
	for sym, entry := range s.pairedCloseWatches {
		if entry.mainID == stratID || entry.hedgeID == stratID {
			entry.accumulatedPnl += netPnl
			s.pairedCloseWatches[sym] = entry
			e := entry
			found = &e
			break
		}
	}
	s.pairedCloseWatchMu.Unlock()

	if found != nil {
		s.recomputeAndPushPairedClose(*found)
	}
}

// ── Bot filter ────────────────────────────────────────────────────────────────

// positionPassesBotFilter returns true if the position at symbol/mainDir on
// accountID is allowed by the hedge bot's bot whitelist/blacklist.
//
// Logic:
//   - Finds the MOST RELEVANT strategy for this symbol+direction+account
//     (priority: active > finishing > stopped, then most recently created).
//     Only the top-priority strategy is checked to avoid false whitelist matches
//     from old stopped strategies of another bot.
//   - If no strategy is found (manual trade): whitelist rejects, blacklist-only allows.
//   - Blacklist takes priority: if the strategy's bot is blacklisted → false.
//   - Whitelist (non-empty): the strategy's bot must be whitelisted → true.
//   - Empty whitelist + empty blacklist → always true.
func (s *Server) positionPassesBotFilter(
	ctx context.Context,
	accountID, symbol, mainDir string,
	whitelist, blacklist []string,
) bool {
	return s.positionPassesBotFilterFor(ctx, accountID, symbol, mainDir, "", whitelist, blacklist)
}

// positionPassesBotFilterFor is positionPassesBotFilter for a specific hedge bot (ownBotID).
// A main that lost its bot_id (e.g. a hedge leg promoted to main by an older flip) but still
// remembers this hedge bot in origin_bot_id / flip_origin_bot_id counts as the bot's own, so
// the bot's whitelist (locked to its paired signal bot) no longer silently drops it.
func (s *Server) positionPassesBotFilterFor(
	ctx context.Context,
	accountID, symbol, mainDir, ownBotID string,
	whitelist, blacklist []string,
) bool {
	if len(whitelist) == 0 && len(blacklist) == 0 {
		return true
	}

	// Find the most relevant strategy for this symbol+direction+account.
	// Priority: active first, then finishing, then stopped; most recently created within
	// each status. This prevents a stale stopped strategy from a whitelisted bot from
	// granting access to a position that is currently owned by a different (non-whitelisted) bot.
	var botID, originID, flipOriginID, hedgedID string
	err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(bot_id::text, ''), COALESCE(origin_bot_id::text, ''), COALESCE(flip_origin_bot_id::text, ''),
		        COALESCE(hedged_strategy_id::text, '')
		 FROM strategies
		 WHERE account_id = $1
		   AND symbol     = $2
		   AND direction  = $3
		   AND status IN ('active', 'finishing', 'stopped')
		 ORDER BY CASE status
		          WHEN 'active'    THEN 0
		          WHEN 'finishing' THEN 1
		          ELSE 2 END,
		          created_at DESC
		 LIMIT 1`,
		accountID, symbol, mainDir,
	).Scan(&botID, &originID, &flipOriginID, &hedgedID)
	if err != nil {
		// No strategy found — position has no DB owner (manual trade or fully deleted strategy).
		// With a whitelist we cannot verify ownership → reject.
		// With only a blacklist there's nothing to blacklist → allow.
		return len(whitelist) == 0
	}
	return botFilterVerdict(botID, originID, flipOriginID, hedgedID, ownBotID, whitelist, blacklist)
}

// botFilterVerdict decides the bot whitelist/blacklist for a main strategy owned by botID.
// Two kinds of the hedge bot's own mains pass its whitelist (which is locked to the paired
// signal bot): an orphan main (empty botID) whose origin/flip-origin is ownBotID, and a hedge
// leg promoted to main in place by a flip — still bot-owned (botID == ownBotID) but no longer
// anyone's hedge (empty hedgedID). Without the latter the promoted leg was silently dropped
// and its new hedge sat paused forever. A leg that still hedges something (hedgedID set) is
// never a main, so the bot cannot end up hedging its own hedges.
func botFilterVerdict(botID, originID, flipOriginID, hedgedID, ownBotID string, whitelist, blacklist []string) bool {
	for _, bl := range blacklist {
		if botID == bl {
			return false
		}
	}
	if len(whitelist) > 0 {
		for _, wl := range whitelist {
			if botID == wl {
				return true
			}
		}
		if ownBotID == "" {
			return false
		}
		if botID == "" {
			return originID == ownBotID || flipOriginID == ownBotID
		}
		return botID == ownBotID && hedgedID == ""
	}
	return true
}

// ── Symbol filter ─────────────────────────────────────────────────────────────

// symbolPassesHedgeFilter checks whether a symbol should be considered by this hedge bot.
// For hedge bots, whitelist/blacklist are applied directly to position symbols
// (not expanded via glob against the full exchange universe).
func symbolPassesHedgeFilter(symbol string, whitelist, blacklist, delistSymbols []string) bool {
	for _, d := range delistSymbols {
		if d == symbol {
			return false
		}
	}
	for _, b := range blacklist {
		if b == symbol {
			return false
		}
	}
	if len(whitelist) == 0 {
		return true
	}
	for _, w := range whitelist {
		if w == symbol {
			return true
		}
	}
	return false
}

// ── Activation ────────────────────────────────────────────────────────────────

// checkHedgeActivation iterates over open exchange positions and creates hedge
// strategies for those that meet the activation criteria and have no active hedge yet.
func (s *Server) checkHedgeActivation(ctx context.Context, botID, ownerID, accountID string, whitelist, blacklist []string, cfg botCfgJSON, ex trader.Exchange, posMap map[string]map[string]hedgePosInfo, watches map[string]hedgeWatchEntry) []*hedgeActivationCheck {
	delistSymbols := s.GetDelistingSymbols()

	// Resolve/validate activation signals once per bot call, not once per position below —
	// cfg.ActivationSignals is the same for every position this bot checks, so re-expanding
	// a custom-signal combo (a DB round-trip) on every posMap iteration was pure waste that
	// could exhaust the pool under load. Found live (2026-10-07): hedgeEngineTick itself
	// started timing out ("context deadline exceeded") on its own simple bots-listing query
	// after this fix shipped, because checkHedgeActivation was re-resolving inside the
	// per-position loop.
	var activationSigCfgs []signal.Config
	activationSignalsValid := true
	if len(cfg.ActivationSignals) > 0 {
		resolved := s.resolveBotSignalConfigs(ctx, cfg.ActivationSignals)
		for _, sc := range resolved {
			if _, err := signal.Build(sc); err != nil {
				activationSignalsValid = false
				break
			}
			activationSigCfgs = append(activationSigCfgs, sc)
		}
	}

	// The bot's own promoted legs pass its whitelist (see botFilterVerdict) — but not under force
	// activation, where standalone hedges also have no hedged_strategy_id and must not be mistaken
	// for mains to hedge.
	ownBotID := botID
	if cfg.HedgeForceActivation {
		ownBotID = ""
	}

	checks := make([]*hedgeActivationCheck, 0)
	for _, bySymbol := range posMap {
		for side, pos := range bySymbol {
			mainDir := hedgeSideToDir(side)
			check := newHedgeActivationCheck(pos.Symbol, mainDir, cfg)
			checks = append(checks, check)
			// Blacklists always block regardless of whitelist logic.
			if !symbolPassesHedgeFilter(pos.Symbol, nil, blacklist, delistSymbols) {
				continue
			}

			if !s.positionPassesBotFilter(ctx, accountID, pos.Symbol, mainDir,
				nil, cfg.HedgeBotBlacklist) {
				continue
			}

			// Whitelist logic: OR when both are non-empty, otherwise normal AND.
			// OR means: hedge activates if position matches EITHER the symbol whitelist
			// OR the bot whitelist (useful to hedge "all positions from bot X" plus
			// "any position in symbol Y regardless of which bot opened it").
			symbolWL := len(whitelist) > 0
			botWL := len(cfg.HedgeBotWhitelist) > 0
			switch {
			case symbolWL && botWL:
				symbolOK := symbolPassesHedgeFilter(pos.Symbol, whitelist, nil, nil)
				botOK := s.positionPassesBotFilterFor(ctx, accountID, pos.Symbol, mainDir, ownBotID, cfg.HedgeBotWhitelist, nil)
				if !symbolOK && !botOK {
					continue
				}
			case symbolWL:
				if !symbolPassesHedgeFilter(pos.Symbol, whitelist, nil, nil) {
					continue
				}
			case botWL:
				if !s.positionPassesBotFilterFor(ctx, accountID, pos.Symbol, mainDir, ownBotID, cfg.HedgeBotWhitelist, nil) {
					continue
				}
			}

			// Direction filter
			switch cfg.Direction {
			case "long":
				if mainDir != "long" {
					continue
				}
			case "short":
				if mainDir != "short" {
					continue
				}
				// "both": accept any direction
			}

			hedgeDir := oppositeHedgeDir(mainDir)

			// ── Find the main strategy record for this position ───────────────
			// Used to populate hedged_strategy_id so only ONE hedge bot can claim
			// a given main strategy (enforced by a DB unique partial index).
			var mainStrategyID string
			s.pool.QueryRow(ctx, //nolint:errcheck
				`SELECT id FROM strategies
				 WHERE account_id=$1 AND symbol=$2 AND direction=$3
				   AND status IN ('active','finishing','stopped')
				 ORDER BY CASE status
				          WHEN 'active'    THEN 0
				          WHEN 'finishing' THEN 1
				          ELSE 2 END,
				          created_at DESC
				 LIMIT 1`,
				accountID, pos.Symbol, mainDir,
			).Scan(&mainStrategyID)

			// ── Cross-bot check: already have an active hedge for this position? ──
			// Primary path: look for any hedge whose hedged_strategy_id matches.
			if mainStrategyID != "" {
				var existingID string
				if err := s.pool.QueryRow(ctx,
					`SELECT id FROM strategies
					 WHERE hedged_strategy_id=$1
					   AND status IN ('active','finishing')
					 LIMIT 1`,
					mainStrategyID).Scan(&existingID); err == nil {
					check.Result = "already_hedged"
					continue
				}
			}
			// Fallback (manual positions with no strategy record): check by account+symbol+dir.
			{
				var existingID string
				if err := s.pool.QueryRow(ctx,
					`SELECT s.id FROM strategies s
					 JOIN bots b ON b.id = s.bot_id
					 WHERE s.account_id=$1 AND s.symbol=$2 AND s.direction=$3
					   AND s.status IN ('active','finishing')
					   AND b.strategy_config->>'bot_kind' = 'hedge'
					 LIMIT 1`,
					accountID, pos.Symbol, hedgeDir).Scan(&existingID); err == nil {
					check.Result = "already_hedged"
					continue
				}
			}

			// ── This bot's own active hedge (quick self-check) ────────────────
			{
				var existingID string
				if err := s.pool.QueryRow(ctx,
					`SELECT id FROM strategies
					 WHERE bot_id=$1 AND symbol=$2 AND direction=$3
					   AND status IN ('active','finishing')
					 LIMIT 1`,
					botID, pos.Symbol, hedgeDir).Scan(&existingID); err == nil {
					check.Result = "already_hedged"
					continue
				}
			}

			// For last_order% (type 0): wait until the last grid level (highest level_idx)
			// is filled, then measure drawdown from its price rather than avg entry.
			// "После последнего ордера" means both: prerequisite (full grid) and reference price.
			evalPos := pos
			if cfg.HedgeActType == 0 && mainStrategyID != "" {
				var cycleID string
				_ = s.pool.QueryRow(ctx,
					`SELECT id FROM strategy_cycles WHERE strategy_id=$1 AND ended_at IS NULL LIMIT 1`,
					mainStrategyID).Scan(&cycleID)

				if cycleID == "" {
					check.Result = "no_cycle"
					continue
				}

				// Require the last grid level (highest level_idx) to be filled before activation.
				// Accounts for grid_active (progressive placement): all levels in strategy_levels
				// are counted, including those not yet placed.
				var lastLevelFilled bool
				_ = s.pool.QueryRow(ctx, `
					SELECT (
						SELECT MAX(level_idx) FROM strategy_levels
						 WHERE cycle_id=$1 AND status='filled'
					) = (
						SELECT MAX(level_idx) FROM strategy_levels WHERE cycle_id=$1
					)`, cycleID).Scan(&lastLevelFilled)
				if !lastLevelFilled {
					s.logBotEvent(ctx, botID, fmt.Sprintf(
						"Хедж: %s — сетка не заполнена до конца, ожидаем последнего ордера",
						pos.Symbol,
					), "info", "system")
					check.Result = "waiting_grid"
					continue
				}

				// Use the last filled level's price as the drawdown reference point.
				var lastFilledPrice float64
				_ = s.pool.QueryRow(ctx,
					`SELECT COALESCE(filled_price, target_price)
					   FROM strategy_levels
					  WHERE cycle_id=$1 AND status='filled'
					  ORDER BY level_idx DESC LIMIT 1`,
					cycleID).Scan(&lastFilledPrice)
				if lastFilledPrice > 0 {
					evalPos.EntryPrice = lastFilledPrice
				}
			}

			// Check activation criteria (skipped when force activation is enabled).
			thresholdMet := cfg.HedgeForceActivation || meetsActivationCriteria(evalPos, cfg)
			check.recordThreshold(evalPos, cfg, thresholdMet)
			if !thresholdMet {
				check.Result = "waiting_threshold"
				s.logBotEvent(ctx, botID, fmt.Sprintf(
					"Хедж: %s %s — критерий не выполнен (evalEntry=%.8f markPrice=%.8f drawdown=%.2f%% порог=%.2f%%)",
					pos.Symbol, mainDir, evalPos.EntryPrice, evalPos.MarkPrice,
					hedgeDrawdown(evalPos), -cfg.HedgeActValue,
				), "info", "system")
				// Cache WS threshold so price callback can trigger an immediate check
				// the moment the price crosses into activation territory.
				// Only for drawdown-based types (0/1) where threshold is a price level.
				if watches != nil && (cfg.HedgeActType == 0 || cfg.HedgeActType == 1) && cfg.HedgeActValue < 0 {
					pct := -cfg.HedgeActValue / 100
					isLong := mainDir == "long"
					var threshold float64
					if isLong {
						threshold = evalPos.EntryPrice * (1 - pct)
					} else {
						threshold = evalPos.EntryPrice * (1 + pct)
					}
					// Keep most aggressive threshold (triggers earliest) when multiple bots watch same symbol.
					if e, ok := watches[pos.Symbol]; !ok {
						watches[pos.Symbol] = hedgeWatchEntry{threshold: threshold, isLong: isLong}
					} else if isLong && threshold > e.threshold {
						watches[pos.Symbol] = hedgeWatchEntry{threshold: threshold, isLong: isLong}
					} else if !isLong && threshold < e.threshold {
						watches[pos.Symbol] = hedgeWatchEntry{threshold: threshold, isLong: isLong}
					}
				}
				continue
			}

			// Optional activation signal filter
			if len(cfg.ActivationSignals) > 0 {
				if !activationSignalsValid {
					check.Result = "invalid_signal"
					continue
				}
				sigCfgs := activationSigCfgs

				interval := "15"
				for _, a := range cfg.ActivationSignals {
					if v, ok := a.Params["tf"].(string); ok && v != "" {
						interval = v
						break
					}
				}

				state := s.accountSignalEngine(ex).ComputeStateForce(pos.Symbol, interval, sigCfgs)
				var want signal.State
				if hedgeDir == "short" {
					want = signal.Sell
				} else {
					want = signal.Buy
				}
				check.SignalState = state
				check.SignalTimeframe = interval
				if state != want {
					check.Result = "waiting_signal"
					s.logBotEvent(ctx, botID,
						fmt.Sprintf("Хедж: %s %s — условие выполнено, сигнал не подтверждён (%v), пропуск",
							pos.Symbol, mainDir, state),
						"info", "hedge")
					continue
				}
			}

			if !s.allowHedgeActivationByInstrument(ctx, botID, accountID, pos.Symbol, cfg, ex) {
				check.Result = "instrument_blocked"
				continue
			}

			// Handle conflicting strategy in the hedge slot.
			// suspendedSlotID is non-empty when HedgeCloseType=2: the strategy was suspended
			// and must be linked to the new hedge for restoration on deactivation.
			suspendedSlotID, ok := s.resolveHedgeSlotConflict(ctx, botID, accountID, pos.Symbol, hedgeDir, cfg, ex, posMap)
			if !ok {
				check.Result = "slot_conflict"
				continue
			}

			// Remove any empty stopped card for this bot+symbol+direction before
			// creating a new one, so duplicate cards don't pile up in the UI.
			s.cleanupStoppedHedgeCards(ctx, botID, pos.Symbol, hedgeDir)

			// Create hedge strategy — passes mainStrategyID so the DB unique index
			// prevents a second bot from creating a duplicate even under a race condition.
			b := botEngineRow{
				id:        botID,
				ownerID:   ownerID,
				accountID: accountID,
				whitelist: whitelist,
				blacklist: blacklist,
			}
			hedgeStrategyID, err := s.createBotStrategy(ctx, b, cfg, pos.Symbol, hedgeDir, 0, mainStrategyID, nil)
			if err != nil {
				check.Result = "creation_failed"
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: ошибка создания %s %s: %v", pos.Symbol, hedgeDir, err),
					"error", "hedge")
			} else {
				check.Result = "not_created"
				if hedgeStrategyID != "" {
					check.Result = "activated"
				}
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: активирован %s %s (тип=%d, порог=%.4g)",
						pos.Symbol, hedgeDir, cfg.HedgeActType, cfg.HedgeActValue),
					"info", "hedge")

				// Link any suspended slot strategy to the new hedge so it gets restored on deactivation.
				if suspendedSlotID != "" && hedgeStrategyID != "" {
					if _, linkErr := s.pool.Exec(ctx,
						`UPDATE strategies SET hedge_stopped_by=$1 WHERE id=$2`,
						hedgeStrategyID, suspendedSlotID); linkErr != nil {
						s.logBotEvent(ctx, botID,
							fmt.Sprintf("Хедж: ошибка привязки приостановленной стратегии %s к хеджу %s: %v",
								suspendedSlotID[:8], hedgeStrategyID[:8], linkErr),
							"warn", "hedge")
					} else {
						s.logBotEvent(ctx, botID,
							fmt.Sprintf("Хедж: стратегия слота %s привязана к хеджу %s — восстановится при деактивации",
								suspendedSlotID[:8], hedgeStrategyID[:8]),
							"info", "hedge")
					}
				}

				if hedgeStrategyID != "" {
					s.applyHedgeMainControls(ctx, botID, mainStrategyID, hedgeStrategyID, cfg)

					// ── Record hedge session ──────────────────────────────────────────────
					var mainEntryAtStart *float64
					if pos.EntryPrice > 0 {
						v := pos.EntryPrice
						mainEntryAtStart = &v
					}
					var mainStratIDPtr *string
					if mainStrategyID != "" {
						mainStratIDPtr = &mainStrategyID
					}
					carriedPnl := s.carryForwardHedgeAccumulatedPnl(ctx, botID, pos.Symbol, hedgeDir)
					if _, sessErr := s.pool.Exec(ctx,
						`INSERT INTO hedge_sessions (bot_id, main_strategy_id, hedge_strategy_id, main_entry_at_start, accumulated_pnl, activation_check)
						 VALUES ($1, $2, $3, $4, $5, $6)
						 ON CONFLICT (hedge_strategy_id) WHERE ended_at IS NULL DO NOTHING`,
						botID, mainStratIDPtr, hedgeStrategyID, mainEntryAtStart, carriedPnl, check,
					); sessErr != nil {
						s.logBotEvent(ctx, botID,
							fmt.Sprintf("Хедж: ошибка записи сессии: %v", sessErr),
							"warn", "hedge")
					}
				}
			}
		}
	}

	// Standalone force-activation: create hedge strategies for whitelisted symbols
	// even when no main position exists on the exchange.
	if cfg.HedgeForceActivation && len(whitelist) > 0 {
		s.checkHedgeForceStandaloneActivation(ctx, botID, ownerID, accountID, whitelist, blacklist, delistSymbols, cfg)
	}
	return checks
}

// checkHedgeForceStandaloneActivation creates hedge strategies for symbols in the whitelist
// without requiring a corresponding main position on the exchange. Used when HedgeForceActivation=true.
// The hedge direction is the opposite of cfg.Direction ("long" cfg → short hedge, "short" cfg → long hedge).
// cfg.Direction="both" is skipped — direction is ambiguous without a main position.
func (s *Server) checkHedgeForceStandaloneActivation(ctx context.Context, botID, ownerID, accountID string, whitelist, blacklist, delistSymbols []string, cfg botCfgJSON) {
	var hedgeDir string
	switch cfg.Direction {
	case "long":
		hedgeDir = "short"
	case "short":
		hedgeDir = "long"
	default:
		return // "both" — ambiguous without a main position to define the hedge side
	}

	for _, symbol := range whitelist {
		if !symbolPassesHedgeFilter(symbol, nil, blacklist, delistSymbols) {
			continue
		}

		// Skip if this bot already has an active hedge for this symbol+direction.
		var existingID string
		if err := s.pool.QueryRow(ctx,
			`SELECT id FROM strategies
			 WHERE bot_id=$1 AND symbol=$2 AND direction=$3
			   AND status IN ('active','finishing')
			 LIMIT 1`,
			botID, symbol, hedgeDir).Scan(&existingID); err == nil {
			continue
		}

		s.cleanupStoppedHedgeCards(ctx, botID, symbol, hedgeDir)

		b := botEngineRow{
			id:        botID,
			ownerID:   ownerID,
			accountID: accountID,
			whitelist: whitelist,
			blacklist: blacklist,
		}
		// Pass empty mainStrategyID — no main to link to (standalone).
		hedgeStrategyID, err := s.createBotStrategy(ctx, b, cfg, symbol, hedgeDir, 0, "", nil)
		if err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: принуд. %s %s: ошибка создания: %v", symbol, hedgeDir, err),
				"error", "hedge")
			continue
		}
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: принуд. активирован %s %s (без мейн позиции)", symbol, hedgeDir),
			"info", "hedge")

		if hedgeStrategyID != "" {
			carriedPnl := s.carryForwardHedgeAccumulatedPnl(ctx, botID, symbol, hedgeDir)
			if _, sessErr := s.pool.Exec(ctx,
				`INSERT INTO hedge_sessions (bot_id, main_strategy_id, hedge_strategy_id, main_entry_at_start, accumulated_pnl)
				 VALUES ($1, NULL, $2, NULL, $3)
				 ON CONFLICT (hedge_strategy_id) WHERE ended_at IS NULL DO NOTHING`,
				botID, hedgeStrategyID, carriedPnl,
			); sessErr != nil {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: ошибка записи сессии принуд. активации: %v", sessErr),
					"warn", "hedge")
			}
		}
	}
}

// applyHedgeMainControls sets suppression flags on the main strategy when a hedge activates.
// If HedgeStopMain: sets status='stopped' + tp/sl suppressed + hedge_stopped_by.
// If HedgeCancelMainTp/Sl (without stop): only sets suppression flags.
// Notifies the strategy engine so the runner reacts immediately.
func (s *Server) applyHedgeMainControls(ctx context.Context, botID, mainStrategyID, hedgeStrategyID string, cfg botCfgJSON) {
	if mainStrategyID == "" {
		return
	}
	// Derive hedgeCancelTp from HedgeTpMainMode when set; fall back to legacy bool.
	hedgeCancelTp := cfg.HedgeCancelMainTp
	switch cfg.HedgeTpMainMode {
	case "flip":
		hedgeCancelTp = false // TP fires normally; flip handler will promote hedge
	case "cancel":
		hedgeCancelTp = true
	}

	if !hedgeCancelTp && !cfg.HedgeCancelMainSl && !cfg.HedgeStopMain {
		return
	}

	tpSuppressed := hedgeCancelTp || cfg.HedgeStopMain
	slSuppressed := cfg.HedgeCancelMainSl || cfg.HedgeStopMain

	var err error
	if cfg.HedgeStopMain {
		// Hard stop: set stopped status, suppress both TP and SL, record which hedge stopped it.
		_, err = s.pool.Exec(ctx,
			`UPDATE strategies
			 SET status='stopped', hedge_tp_suppressed=true, hedge_sl_suppressed=true, hedge_stopped_by=$1
			 WHERE id=$2`,
			hedgeStrategyID, mainStrategyID)
	} else {
		// Only suppress TP and/or SL — do not stop the main strategy.
		_, err = s.pool.Exec(ctx,
			`UPDATE strategies
			 SET hedge_tp_suppressed=$1, hedge_sl_suppressed=$2
			 WHERE id=$3`,
			tpSuppressed, slSuppressed, mainStrategyID)
	}
	if err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: ошибка применения управления Main (%s): %v", mainStrategyID[:8], err),
			"error", "hedge")
		return
	}

	// Log to the main strategy's event log so it appears in Log Visualizer.
	var parts []string
	if tpSuppressed {
		parts = append(parts, "TP подавлен")
	}
	if slSuppressed {
		parts = append(parts, "SL подавлен")
	}
	if cfg.HedgeStopMain {
		parts = append(parts, "бот остановлен")
	}
	stratMsg := "Хедж активирован: " + strings.Join(parts, ", ")
	s.pool.Exec(ctx, //nolint:errcheck
		`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'hedge-engine')`,
		mainStrategyID, stratMsg)

	go s.engine.Notify(context.Background(), mainStrategyID)
	s.logBotEvent(ctx, botID,
		fmt.Sprintf("Хедж: управление Main применено (tp_sup=%v sl_sup=%v stop=%v) → %s",
			tpSuppressed, slSuppressed, cfg.HedgeStopMain, mainStrategyID[:8]),
		"info", "hedge")
}

// restoreHedgeMainControls clears suppression flags on the main strategy when a hedge deactivates.
// If the hedge had stopped the main (hedge_stopped_by = this hedge), also restores status='active'.
// Also restores any slot strategies that were suspended via resolveHedgeSlotConflict case 2
// (they have hedge_stopped_by = hedgeStrategyID but are NOT the hedged_strategy_id strategy).
func (s *Server) restoreHedgeMainControls(ctx context.Context, botID, hedgeStrategyID string) {
	// ── Part 1: Restore main strategy (hedged via hedged_strategy_id) ────────────
	var mainStrategyID string
	_ = s.pool.QueryRow(ctx,
		`SELECT COALESCE(hedged_strategy_id::text,'') FROM strategies WHERE id=$1`,
		hedgeStrategyID).Scan(&mainStrategyID)

	if mainStrategyID != "" {
		var stoppedByID string
		if err := s.pool.QueryRow(ctx,
			`SELECT COALESCE(hedge_stopped_by::text,'') FROM strategies WHERE id=$1`,
			mainStrategyID).Scan(&stoppedByID); err == nil {

			var execErr error
			if stoppedByID == hedgeStrategyID {
				// We stopped the main — restore it to active and clear all suppression.
				_, execErr = s.pool.Exec(ctx,
					`UPDATE strategies
					 SET status='active', hedge_tp_suppressed=false, hedge_sl_suppressed=false, hedge_stopped_by=NULL
					 WHERE id=$1`,
					mainStrategyID)
			} else {
				// We only suppressed TP/SL — just clear those flags.
				_, execErr = s.pool.Exec(ctx,
					`UPDATE strategies
					 SET hedge_tp_suppressed=false, hedge_sl_suppressed=false
					 WHERE id=$1`,
					mainStrategyID)
			}
			if execErr != nil {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: ошибка восстановления Main (%s): %v", mainStrategyID[:8], execErr),
					"error", "hedge")
			} else {
				restoreMsg := "Хедж деактивирован: TP/SL восстановлены"
				if stoppedByID == hedgeStrategyID {
					restoreMsg = "Хедж деактивирован: бот возобновлён, TP/SL восстановлены"
				}
				s.pool.Exec(ctx, //nolint:errcheck
					`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'hedge-engine')`,
					mainStrategyID, restoreMsg)
				go s.engine.Notify(context.Background(), mainStrategyID)
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: управление Main сброшено → %s (restore_stop=%v)",
						mainStrategyID[:8], stoppedByID == hedgeStrategyID),
					"info", "hedge")
			}
		}
	}

	// ── Part 2: Restore suspended slot strategies ─────────────────────────────
	// These are strategies suspended during hedge slot conflict resolution (HedgeCloseType=2).
	// Identified by hedge_stopped_by = hedgeStrategyID; excludes the main strategy already handled above.
	rows, err := s.pool.Query(ctx,
		`SELECT id FROM strategies WHERE hedge_stopped_by = $1`,
		hedgeStrategyID)
	if err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: ошибка поиска приостановленных стратегий слота: %v", err),
			"warn", "hedge")
		return
	}
	var slotIDs []string
	for rows.Next() {
		var slotID string
		if rows.Scan(&slotID) == nil && slotID != mainStrategyID {
			slotIDs = append(slotIDs, slotID)
		}
	}
	rows.Close()

	for _, slotID := range slotIDs {
		if _, err := s.pool.Exec(ctx,
			`UPDATE strategies
			 SET status='active', hedge_stopped_by=NULL,
			     hedge_tp_suppressed=false, hedge_sl_suppressed=false,
			     updated_at=NOW()
			 WHERE id=$1`, slotID); err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: ошибка восстановления стратегии слота %s: %v", slotID[:8], err),
				"error", "hedge")
			continue
		}
		s.pool.Exec(ctx, //nolint:errcheck
			`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'hedge-engine')`,
			slotID, "Хедж деактивирован: стратегия слота возобновлена, новый цикл")
		go s.engine.Notify(context.Background(), slotID)
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: стратегия слота %s восстановлена → новый цикл", slotID[:8]),
			"info", "hedge")
	}
}

// cleanupStoppedHedgeCards deletes stopped hedge strategy cards owned by this bot
// for the given symbol+direction that have no filled levels (i.e. no open position).
// Called before creating a new hedge strategy to prevent empty duplicate cards in the UI.
// ON DELETE CASCADE ensures strategy_cycles, strategy_levels, strategy_events are removed too.
func (s *Server) cleanupStoppedHedgeCards(ctx context.Context, botID, symbol, hedgeDir string) {
	rows, err := s.pool.Query(ctx,
		`SELECT id FROM strategies
		 WHERE bot_id=$1 AND symbol=$2 AND direction=$3
		   AND status='stopped'
		   AND NOT EXISTS (
		     SELECT 1 FROM strategy_cycles sc
		     JOIN strategy_levels sl ON sl.cycle_id=sc.id
		     WHERE sc.strategy_id=strategies.id AND sl.status='filled'
		   )`,
		botID, symbol, hedgeDir)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()

	for _, id := range ids {
		if _, err := s.pool.Exec(ctx, `DELETE FROM strategies WHERE id=$1`, id); err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: не удалось удалить пустую карточку %s %s (%s): %v", symbol, hedgeDir, id[:8], err),
				"warn", "hedge")
		} else {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: удалена пустая остановленная карточка %s %s", symbol, hedgeDir),
				"info", "hedge")
		}
	}
}

// resolveHedgeSlotConflict checks for a strategy already occupying the hedge slot
// (owned by a different bot, detached/manual, or even this same bot).
// Deliberately NOT scoped to "bot_id <> this bot" — matrix's own equivalent check
// (directionHasLiveStrategy, matrix_engine.go) never excludes same-bot rows either, because
// a (symbol,direction) exchange slot can only ever hold one real position regardless of which
// strategy row currently claims it. Excluding same-bot rows here left a live incident-causing
// gap: releaseHedgeToGrid clears a just-TP'd ALS hedge's bot_id to NULL, but the caller
// guards above this function (the "this bot already has a hedge" checks) are ALL scoped to
// bot_id = this bot or bot_kind='hedge' joins — neither sees a bot_id=NULL row — so if a new
// activation for the same slot is evaluated before that release is visible here, it used to
// sail through and open a second position in the exact same (account,symbol,direction) slot
// the old row still occupied, which the position-routing/ghost-detection logic then fought
// over and force-closed (BTRUSDT short, 2026-10-22, net -0.0667 USDT). Treating ANY
// active/finishing row at this slot as a conflict — not just foreign-bot ones — closes that
// gap the same way matrix's unconditional check already does.
// Returns (suspendedStrategyID, ok):
//   - ok=false  → slot is occupied and cannot be freed yet; skip this activation
//   - ok=true   → slot is free or was freed; proceed with hedge creation
//   - suspendedStrategyID non-empty only for HedgeCloseType=2: the strategy that was suspended
//     and must be linked to the new hedge strategy via hedge_stopped_by for later restoration.
func (s *Server) resolveHedgeSlotConflict(ctx context.Context, botID, accountID, symbol, hedgeDir string, cfg botCfgJSON, ex trader.Exchange, posMap map[string]map[string]hedgePosInfo) (string, bool) {
	var conflictID string
	err := s.pool.QueryRow(ctx,
		`SELECT id FROM strategies
		 WHERE account_id=$1 AND symbol=$2 AND direction=$3
		   AND status IN ('active','finishing')
		 LIMIT 1`,
		accountID, symbol, hedgeDir).Scan(&conflictID)
	if err != nil {
		return "", true // no conflict
	}

	switch cfg.HedgeCloseType {
	case 0: // wait for cycle end — leave the conflicting strategy alone
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s %s — слот занят (%s), ожидание завершения цикла", symbol, hedgeDir, conflictID[:8]),
			"info", "hedge")
		return "", false

	case 1: // force-close if the conflicting position's loss exceeds the threshold
		conflictSide := hedgeDirToSide(hedgeDir)
		if bySymbol, ok := posMap[symbol]; ok {
			if p, ok := bySymbol[conflictSide]; ok {
				if p.UnrealisedPnl <= -math.Abs(cfg.HedgeCloseValue) {
					s.pool.Exec(ctx, //nolint:errcheck
						`UPDATE strategies SET status='stopped', updated_at=NOW() WHERE id=$1`, conflictID)
					go s.engine.Notify(context.Background(), conflictID)
					s.logBotEvent(ctx, botID,
						fmt.Sprintf("Хедж: %s — конфликтующий слот принудительно закрыт (PnL %.4g ≤ -%.4g)",
							symbol, p.UnrealisedPnl, cfg.HedgeCloseValue),
						"info", "hedge")
					return "", true
				}
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: %s %s — слот занят, убыток %.4g ниже порога %.4g, ожидание",
						symbol, hedgeDir, p.UnrealisedPnl, cfg.HedgeCloseValue),
					"info", "hedge")
				return "", false
			}
		}
		return "", false

	case 2: // suspend & restore — cancel orders, stop strategy, restore when hedge ends
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s %s — приостанавливаем конфликтующую стратегию %s",
				symbol, hedgeDir, conflictID[:8]),
			"info", "hedge")

		// Get category from the conflicting strategy for order cancellation.
		var category string
		s.pool.QueryRow(ctx, `SELECT category FROM strategies WHERE id=$1`, conflictID).Scan(&category) //nolint:errcheck
		if category == "" {
			category = "linear" // safe fallback
		}

		// Cancel all active orders synchronously — maximum speed before stopping the strategy.
		cancelled, cancelErrors := s.cancelStrategyOrders(ctx, botID, conflictID, symbol, category, ex)

		// Stop the strategy in DB.
		if _, err := s.pool.Exec(ctx,
			`UPDATE strategies SET status='stopped', updated_at=NOW() WHERE id=$1`, conflictID); err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: %s — ошибка остановки конфликтующей стратегии %s: %v",
					symbol, conflictID[:8], err),
				"error", "hedge")
			return "", false
		}
		// Notify engine async so it synchronises internal state (may attempt cancel again — harmless).
		go s.engine.Notify(context.Background(), conflictID)

		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s %s — стратегия %s приостановлена (отменено ордеров: %d, ошибок отмены: %d)",
				symbol, hedgeDir, conflictID[:8], cancelled, cancelErrors),
			"info", "hedge")
		s.pool.Exec(ctx, //nolint:errcheck
			`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'hedge-engine')`,
			conflictID, "Приостановлена хедж-ботом — будет восстановлена после деактивации хеджа")

		return conflictID, true
	}
	return "", true
}

// cancelStrategyOrders cancels all active exchange orders for the given strategy:
// the cycle-level TP and SL orders, all placed grid-level orders, and per-level SL orders.
// Orders are cancelled directly via the exchange API for maximum speed.
// Returns count of successfully cancelled orders and count of errors.
func (s *Server) cancelStrategyOrders(ctx context.Context, botID, stratID, symbol, category string, ex trader.Exchange) (cancelled, errors int) {
	// Get active cycle and its TP/SL order IDs.
	var cycleID, tpOrderID, slOrderID string
	if err := s.pool.QueryRow(ctx,
		`SELECT id, COALESCE(tp_order_id,''), COALESCE(sl_order_id,'')
		 FROM strategy_cycles WHERE strategy_id=$1 AND ended_at IS NULL LIMIT 1`,
		stratID).Scan(&cycleID, &tpOrderID, &slOrderID); err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — нет активного цикла, ордера не отменялись", symbol),
			"info", "hedge")
		return 0, 0
	}

	// Cancel TP order (regular limit/market order).
	if tpOrderID != "" {
		if err := ex.CancelOrderREST(ctx, trader.CancelRequest{
			Symbol: symbol, Category: category, OrderId: tpOrderID,
		}); err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: %s — TP ордер %s не отменён: %v", symbol, tpOrderID[:8], err),
				"warn", "hedge")
			errors++
		} else {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: %s — TP ордер %s отменён", symbol, tpOrderID[:8]),
				"info", "hedge")
			cancelled++
		}
	}

	// Cancel SL order (conditional stop — try StopOrder filter first, then plain).
	if slOrderID != "" {
		err1 := ex.CancelOrderREST(ctx, trader.CancelRequest{
			Symbol: symbol, Category: category, OrderId: slOrderID, OrderFilter: "StopOrder",
		})
		if err1 != nil {
			err2 := ex.CancelOrderREST(ctx, trader.CancelRequest{
				Symbol: symbol, Category: category, OrderId: slOrderID,
			})
			if err2 != nil {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: %s — SL ордер %s не отменён: %v", symbol, slOrderID[:8], err1),
					"warn", "hedge")
				errors++
			} else {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: %s — SL ордер %s отменён", symbol, slOrderID[:8]),
					"info", "hedge")
				cancelled++
			}
		} else {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: %s — SL ордер %s отменён", symbol, slOrderID[:8]),
				"info", "hedge")
			cancelled++
		}
	}

	// Get all placed level orders.
	rows, err := s.pool.Query(ctx,
		`SELECT COALESCE(exchange_order_id,''), COALESCE(sl_order_id,'')
		 FROM strategy_levels
		 WHERE cycle_id=$1 AND status='placed' AND COALESCE(exchange_order_id,'') != ''`,
		cycleID)
	if err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — ошибка запроса ордеров уровней: %v", symbol, err),
			"warn", "hedge")
		return cancelled, errors + 1
	}
	type lvlOrder struct{ orderID, slID string }
	var lvlOrders []lvlOrder
	for rows.Next() {
		var o lvlOrder
		if rows.Scan(&o.orderID, &o.slID) == nil {
			lvlOrders = append(lvlOrders, o)
		}
	}
	rows.Close()

	for _, o := range lvlOrders {
		if err := ex.CancelOrderREST(ctx, trader.CancelRequest{
			Symbol: symbol, Category: category, OrderId: o.orderID,
		}); err != nil {
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: %s — ордер уровня %s не отменён: %v", symbol, o.orderID[:8], err),
				"warn", "hedge")
			errors++
		} else {
			cancelled++
		}
		// Level SL (conditional) — best-effort, not counted in errors.
		if o.slID != "" {
			ex.CancelOrderREST(ctx, trader.CancelRequest{ //nolint:errcheck
				Symbol: symbol, Category: category, OrderId: o.slID, OrderFilter: "StopOrder",
			})
		}
	}

	if len(lvlOrders) > 0 {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — обработано %d ордеров уровней", symbol, len(lvlOrders)),
			"info", "hedge")
	}
	return cancelled, errors
}

// ── Deactivation ──────────────────────────────────────────────────────────────

// hedgeHasOpenFilledLevels returns true if the hedge strategy has at least one
// filled level in an open (not-yet-ended) cycle. Used as a safeguard before
// stopping a hedge due to "no exchange positions" — if the DB says there are
// filled levels, the exchange API likely returned stale/empty data after
// a server reconnect, and we should skip the stop for this tick.
func (s *Server) hedgeHasOpenFilledLevels(ctx context.Context, strategyID string) bool {
	var count int
	err := s.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM strategy_levels sl
		 JOIN strategy_cycles sc ON sl.cycle_id = sc.id
		 WHERE sc.strategy_id = $1 AND sc.ended_at IS NULL AND sl.status = 'filled'`,
		strategyID,
	).Scan(&count)
	return err == nil && count > 0
}

// hedgeHasPendingOrders returns true if the hedge strategy has placed/pending orders
// in an open cycle. Used for standalone force-activated hedges: when no exchange
// position is visible yet, pending orders mean the entry order hasn't filled — wait.
//
// ALS strategies never count: their levels are standing thresholds (virtual 'pending'
// rows, or resting conditional orders in exchange mode), not an entry order about to
// fill. Treating them as such meant an ALS hedge whose main position was gone was never
// stopped — the card sat there forever with no strategy position behind it.
func (s *Server) hedgeHasPendingOrders(ctx context.Context, strategyID string) bool {
	var count int
	s.pool.QueryRow(ctx, //nolint:errcheck
		`SELECT COUNT(*) FROM strategy_levels sl
		 JOIN strategy_cycles sc ON sl.cycle_id = sc.id
		 JOIN strategies st ON st.id = sc.strategy_id
		 WHERE sc.strategy_id = $1 AND sc.ended_at IS NULL
		   AND st.strategy_type <> 'als'
		   AND sl.status IN ('placed','pending')`,
		strategyID,
	).Scan(&count)
	return count > 0
}

// checkHedgeDeactivation inspects all active hedge strategies for this bot and
// stops them when deactivation or paired-close conditions are met.
func (s *Server) checkHedgeDeactivation(ctx context.Context, botID, accountID string, cfg botCfgJSON, ex trader.Exchange, posMap map[string]map[string]hedgePosInfo) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, symbol, direction, COALESCE(hedged_strategy_id::text,'') FROM strategies
		 WHERE bot_id=$1 AND status IN ('active','finishing')
		   -- a hedge leg promoted to main by a flip is bot-owned but is somebody's hedge target, not a
		   -- hedge: treating it as one made it look for a "main" on the opposite side and log a
		   -- warning every tick
		   AND NOT EXISTS (SELECT 1 FROM strategies h WHERE h.hedged_strategy_id = strategies.id)`,
		botID)
	if err != nil {
		return
	}
	type activeHedge struct{ id, symbol, dir, linkedMainID string }
	var hedges []activeHedge
	for rows.Next() {
		var h activeHedge
		if rows.Scan(&h.id, &h.symbol, &h.dir, &h.linkedMainID) == nil {
			hedges = append(hedges, h)
		}
	}
	rows.Close()

	if len(hedges) == 0 {
		return
	}

	for _, h := range hedges {
		mainDir := oppositeHedgeDir(h.dir)
		mainSide := hedgeDirToSide(mainDir)
		hedgeSide := hedgeDirToSide(h.dir)

		// Standalone: force-activated hedge with no linked main strategy.
		// In this mode the hedge runs independently — absence of a main position is expected.
		isStandalone := cfg.HedgeForceActivation && h.linkedMainID == ""

		bySymbol, hasSymbol := posMap[h.symbol]
		if !hasSymbol {
			// No positions for this symbol at all.
			// Guard against false positives right after server reconnect: if the hedge
			// strategy still has filled levels in an open cycle, the API likely returned
			// stale/empty data. Skip this tick — the next tick will re-fetch.
			if s.hedgeHasOpenFilledLevels(ctx, h.id) {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: позиции %s не найдены, но в БД есть заполненные уровни — пропускаем тик (возможно временный ответ API)", h.symbol),
					"warn", "hedge")
				continue
			}
			if s.hedgeHasPendingOrders(ctx, h.id) {
				// Entry order placed but not filled yet — exchange position will appear soon.
				// Applies to both standalone and regular hedges: stop only once entry fills.
				continue
			}
			if isStandalone {
				s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "position_gone", "хедж-позиция закрыта")
			} else {
				s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "position_gone", "нет позиций на бирже")
			}
			continue
		}

		mainPos, hasMain := bySymbol[mainSide]
		if !hasMain {
			if isStandalone {
				// Main position is not required for standalone hedges — fall through to
				// deact/paired-close checks below (which are gated on hasMain).
			} else {
				// Main position gone. Same guard: if the hedge still has an open cycle with
				// filled levels, be conservative and skip rather than risk a false stop.
				if s.hedgeHasOpenFilledLevels(ctx, h.id) {
					// In flip mode: if the main strategy is definitively stopped and its last
					// cycle closed via TP, the flip trigger was missed (restart or prior bug).
					// Promote the hedge to become the new main in place (bot-managed, config
					// unchanged) now as a recovery path.
					if cfg.HedgeTpMainMode == "flip" && h.linkedMainID != "" {
						var mainStatus, lastResult string
						s.pool.QueryRow(ctx,
							`SELECT status FROM strategies WHERE id=$1`, h.linkedMainID,
						).Scan(&mainStatus) //nolint:errcheck
						if mainStatus == "stopped" {
							s.pool.QueryRow(ctx,
								`SELECT COALESCE(result,'') FROM strategy_cycles
								 WHERE strategy_id=$1 AND ended_at IS NOT NULL
								 ORDER BY ended_at DESC LIMIT 1`,
								h.linkedMainID,
							).Scan(&lastResult) //nolint:errcheck
							if lastResult == "tp" {
								hedgeSidePos, hasHedgeSidePos := bySymbol[hedgeSide]
								if hasHedgeSidePos {
									s.logBotEvent(ctx, botID,
										fmt.Sprintf("Хедж: мейн %s закрылся по TP — восстанавливаем переворот хеджа", h.symbol),
										"info", "hedge")
									s.promoteHedgeToMain(ctx, botID, h.id, h.symbol, hedgeSidePos,
										"переворот (восстановление): мейн закрылся по TP")
									continue
								}
							}
						}
					}
					s.logBotEvent(ctx, botID,
						fmt.Sprintf("Хедж: основная позиция %s не найдена, но хедж имеет заполненные уровни — пропускаем тик", h.symbol),
						"warn", "hedge")
					continue
				}
				// Main position gone — no reason to keep hedge.
				s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "main_closed", "основная позиция закрыта")
				continue
			}
		}

		hedgePos, hasHedge := bySymbol[hedgeSide]

		// Fill hedge_entry_at_start once the hedge position is visible on the exchange.
		// gap_at_start = |main_entry - hedge_entry| — immutable once set.
		if hasHedge && hedgePos.EntryPrice > 0 {
			s.pool.Exec(ctx, //nolint:errcheck
				`UPDATE hedge_sessions
				 SET hedge_entry_at_start = $1,
				     gap_at_start = CASE
				         WHEN main_entry_at_start IS NOT NULL
				         THEN ABS(main_entry_at_start - $1)
				         ELSE NULL
				     END
				 WHERE hedge_strategy_id = $2
				   AND ended_at IS NULL
				   AND hedge_entry_at_start IS NULL`,
				hedgePos.EntryPrice, h.id)
		}

		// Deactivation: main position recovered (only checked when main position exists).
		if hasMain && cfg.HedgeDeactType != 4 && meetsDeactivationCriteria(mainPos, cfg) {
			deactReason := fmt.Sprintf("деактивация: основная позиция восстановилась (тип=%d, порог=%.4g)",
				cfg.HedgeDeactType, cfg.HedgeDeactValue)
			if hasHedge && hedgePos.Size > 0 {
				// Hedge still has an open exchange position — hand it off to a
				// simple grid (1 level, TP=0.5%, no SL) rather than stopping cold.
				s.releaseHedgeToGrid(ctx, botID, h.id, h.symbol, hedgePos, deactReason)
			} else {
				s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "deactivation", deactReason)
			}
			continue
		}

		// Paired close: combined P&L condition (requires both positions).
		// This is the ONLY genuine paired-close trigger — the cumulative PnL
		// counter (GetHedgeSession) resets here and nowhere else.
		var accumulatedPnl float64
		if hasMain && hasHedge {
			if err := s.pool.QueryRow(ctx,
				`SELECT accumulated_pnl FROM hedge_sessions
				 WHERE hedge_strategy_id=$1 AND ended_at IS NULL`, h.id).Scan(&accumulatedPnl); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				s.logBotEvent(ctx, botID, fmt.Sprintf("meetsPairedCloseCriteria: accumulated_pnl fetch for %s: %v — falling back to live-only PnL for this tick", h.id, err), "warn", "hedge")
			}
		}
		if hasMain && hasHedge && meetsPairedCloseCriteria(mainPos, hedgePos, cfg, accumulatedPnl) {
			combined := mainPos.UnrealisedPnl + hedgePos.UnrealisedPnl

			// Close both legs at market NOW — the combined PnL that satisfied the condition
			// was measured at this instant, so waiting on a later TP/SL (which may not even
			// exist, e.g. ALS) would lock in a different, unverified number instead.
			s.closeHedgePositionAtMarket(ctx, botID, ex, h.symbol, cfg.Category, cfg.HedgeMode, hedgePos)
			s.closeHedgePositionAtMarket(ctx, botID, ex, h.symbol, cfg.Category, cfg.HedgeMode, mainPos)

			s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "paired_close",
				fmt.Sprintf("парное закрытие: суммарный PnL %.4g (тип=%d, порог=%.4g)",
					combined, cfg.HedgeDeactCloseType, cfg.HedgeDeactCloseValue))

			// Also stop the main strategy if one exists (managed by another bot or manual).
			var mainStratID string
			if qerr := s.pool.QueryRow(ctx,
				`SELECT id FROM strategies
				 WHERE account_id=$1 AND symbol=$2 AND direction=$3
				   AND status IN ('active','finishing')
				   AND (bot_id IS NULL OR bot_id <> $4)
				 LIMIT 1`,
				accountID, h.symbol, mainDir, botID).Scan(&mainStratID); qerr == nil {
				s.pool.Exec(ctx, //nolint:errcheck
					`UPDATE strategies SET status='stopped', updated_at=NOW() WHERE id=$1`, mainStratID)
				go s.engine.Notify(context.Background(), mainStratID)
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: %s — основная стратегия %s остановлена (парное закрытие)", h.symbol, mainStratID),
					"info", "hedge")
			}
			continue
		}

		// Trailing profit: if hedge position in profit ≥ step%, take profit now.
		if cfg.HedgeProfitLazy && hasHedge {
			hROI := hedgeROI(hedgePos)
			if hROI >= cfg.HedgeProfitLazyPct {
				s.stopHedgeStrategy(ctx, botID, h.id, h.symbol, "trailing_profit",
					fmt.Sprintf("трейлинг профит: ROI хеджа %.4g%% ≥ шаг %.4g%%", hROI, cfg.HedgeProfitLazyPct))
				continue
			}
		}
	}
}

// releaseHedgeToGrid detaches a hedge strategy from the bot and converts it to a
// simple single-level grid (TP 0.5%, no SL). The current exchange position is
// recorded via adopt_position_data so the new cycle treats it as the filled L0
// and only needs to place the exit TP — no new entry order is placed.
func (s *Server) releaseHedgeToGrid(ctx context.Context, botID, strategyID, symbol string, hedgePos hedgePosInfo, reason string) {
	sizeUsdt := hedgePos.Size * hedgePos.EntryPrice

	// Remember the old main ID before clearing the link — we'll delete it below.
	var oldMainID string
	s.pool.QueryRow(ctx, //nolint:errcheck
		`SELECT COALESCE(hedged_strategy_id::text,'') FROM strategies WHERE id=$1`, strategyID,
	).Scan(&oldMainID)

	// Convert the hedge strategy to a standalone single-level grid with TP=0.5% and no SL.
	// hedged_strategy_id is cleared so the old stopped main is fully detached.
	// We do NOT end the active cycle here — the engine's restartGridCycle handler will:
	//   1. Cancel placed matrix entry orders on the exchange.
	//   2. Trim excess unfilled levels (only 1 step configured).
	//   3. Re-place TP at 0.5% on the still-active cycle.
	//   4. Skip new DCA orders (grid_active=0).
	// This keeps the TP associated with a live (ended_at IS NULL) cycle so the
	// reconcile loop can maintain it if the order is ever cancelled externally.
	if _, err := s.pool.Exec(ctx, `
		UPDATE strategies SET
		    bot_id               = NULL,
		    hedged_strategy_id   = NULL,
		    strategy_type        = 'grid',
		    tp_pct               = 0.5,
		    tp_mode              = 'total',
		    sl_pct               = 0,
		    sl_type              = 'conditional',
		    grid_levels          = 1,
		    grid_active          = 0,
		    grid_step_pct        = 0,
		    grid_size_usdt       = $2,
		    steps                = '[{"price_move_pct":0,"size_pct":100}]'::jsonb,
		    matrix_levels        = NULL,
		    matrix_entry_level   = NULL,
		    signal_filter        = false,
		    signal_configs       = '[]'::jsonb,
		    adopt_position_data  = NULL,
		    updated_at           = NOW()
		WHERE id = $1`,
		strategyID, sizeUsdt,
	); err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — ошибка передачи в грид: %v", symbol, err),
			"error", "hedge")
		return
	}

	go s.engine.Notify(context.Background(), strategyID)

	s.pool.Exec(ctx, //nolint:errcheck
		`UPDATE hedge_sessions SET ended_at=NOW(), end_reason='deactivation' WHERE hedge_strategy_id=$1 AND ended_at IS NULL`,
		strategyID)
	s.restoreHedgeMainControls(ctx, botID, strategyID)

	s.logBotEvent(ctx, botID,
		fmt.Sprintf("Хедж: %s — позиция передана в грид (TP=0.5%%, без СЛ): %s", symbol, reason),
		"info", "hedge")

	// Delete the old stopped main (it has zero exchange position — TP already fired).
	// ON DELETE CASCADE removes its cycles, levels and events automatically.
	if oldMainID != "" {
		var acctID string
		if err := s.pool.QueryRow(ctx,
			`DELETE FROM strategies WHERE id=$1 AND status='stopped' RETURNING account_id`,
			oldMainID,
		).Scan(&acctID); err == nil {
			go s.engine.ForceRemoveStrategy(context.Background(), oldMainID, acctID)
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: старый мейн %s удалён после переворота", oldMainID[:8]),
				"info", "hedge")
		}
	}

	// Immediately create a new matrix hedge for the promoted standalone position.
	// Direction is the opposite of the promoted strategy's side.
	newHedgeDir := "short"
	if hedgePos.Side == "Sell" {
		newHedgeDir = "long"
	}
	var ownerID, acctID string
	var wl, bl []string
	var cfgRaw []byte
	if err := s.pool.QueryRow(ctx,
		`SELECT owner_id, account_id, symbol_whitelist, symbol_blacklist, strategy_config
		 FROM bots WHERE id=$1`, botID,
	).Scan(&ownerID, &acctID, &wl, &bl, &cfgRaw); err == nil {
		var cfg botCfgJSON
		if json.Unmarshal(cfgRaw, &cfg) == nil {
			b := botEngineRow{id: botID, ownerID: ownerID, accountID: acctID, whitelist: wl, blacklist: bl}
			s.cleanupStoppedHedgeCards(ctx, botID, symbol, newHedgeDir)
			if newID, err := s.createBotStrategy(ctx, b, cfg, symbol, newHedgeDir, 0, strategyID, nil); err != nil {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: ошибка создания нового хеджа %s после переворота: %v", symbol, err),
					"error", "hedge")
			} else {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: новый %s хедж создан после переворота %s → %s", newHedgeDir, symbol, newID[:8]),
					"info", "hedge")
			}
		}
	}
}

// promoteHedgeToMain is releaseHedgeToGrid's counterpart for a genuine flip
// (hedge_tp_main_mode="flip"): instead of detaching the hedge and resetting its trading
// config to a bare grid with no SL, the hedge keeps its bot_id, strategy_type, and SL/TP
// config exactly as they were — it simply becomes the new main in place. The only field
// this touches on the promoted strategy is its own hedged_strategy_id (it was pointing at
// the now-closed old main; cleared since this strategy is no longer anyone's hedge). A
// new hedge is then opened against it immediately — same tail as releaseHedgeToGrid's own
// immediate re-hedge, just without resetting the promoted leg's config first.
func (s *Server) promoteHedgeToMain(ctx context.Context, botID, strategyID, symbol string, hedgePos hedgePosInfo, reason string) {
	// Remember the old main ID before clearing the link — we'll delete it below.
	var oldMainID string
	s.pool.QueryRow(ctx, //nolint:errcheck
		`SELECT COALESCE(hedged_strategy_id::text,'') FROM strategies WHERE id=$1`, strategyID,
	).Scan(&oldMainID)

	if _, err := s.pool.Exec(ctx,
		`UPDATE strategies SET hedged_strategy_id = NULL, updated_at = NOW() WHERE id = $1`,
		strategyID,
	); err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — ошибка переворота (promote): %v", symbol, err),
			"error", "hedge")
		return
	}

	go s.engine.Notify(context.Background(), strategyID)

	s.pool.Exec(ctx, //nolint:errcheck
		`UPDATE hedge_sessions SET ended_at=NOW(), end_reason='deactivation' WHERE hedge_strategy_id=$1 AND ended_at IS NULL`,
		strategyID)
	s.restoreHedgeMainControls(ctx, botID, strategyID)

	s.logBotEvent(ctx, botID,
		fmt.Sprintf("Хедж: %s — нога стала новым мейном (под ботом, без сброса SL/TP): %s", symbol, reason),
		"info", "hedge")

	// Delete the old stopped main (it has zero exchange position — TP already fired).
	// ON DELETE CASCADE removes its cycles, levels and events automatically.
	if oldMainID != "" {
		var acctID string
		if err := s.pool.QueryRow(ctx,
			`DELETE FROM strategies WHERE id=$1 AND status='stopped' RETURNING account_id`,
			oldMainID,
		).Scan(&acctID); err == nil {
			go s.engine.ForceRemoveStrategy(context.Background(), oldMainID, acctID)
			s.logBotEvent(ctx, botID,
				fmt.Sprintf("Хедж: старый мейн %s удалён после переворота", oldMainID[:8]),
				"info", "hedge")
		}
	}

	// Immediately create a new hedge for the promoted (still bot-managed) position.
	// Direction is the opposite of the promoted strategy's side.
	newHedgeDir := "short"
	if hedgePos.Side == "Sell" {
		newHedgeDir = "long"
	}
	var ownerID, acctID string
	var wl, bl []string
	var cfgRaw []byte
	if err := s.pool.QueryRow(ctx,
		`SELECT owner_id, account_id, symbol_whitelist, symbol_blacklist, strategy_config
		 FROM bots WHERE id=$1`, botID,
	).Scan(&ownerID, &acctID, &wl, &bl, &cfgRaw); err == nil {
		var cfg botCfgJSON
		if json.Unmarshal(cfgRaw, &cfg) == nil {
			b := botEngineRow{id: botID, ownerID: ownerID, accountID: acctID, whitelist: wl, blacklist: bl}
			s.cleanupStoppedHedgeCards(ctx, botID, symbol, newHedgeDir)
			if newID, err := s.createBotStrategy(ctx, b, cfg, symbol, newHedgeDir, 0, strategyID, nil); err != nil {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: ошибка создания нового хеджа %s после переворота: %v", symbol, err),
					"error", "hedge")
			} else {
				s.logBotEvent(ctx, botID,
					fmt.Sprintf("Хедж: новый %s хедж создан после переворота %s → %s", newHedgeDir, symbol, newID[:8]),
					"info", "hedge")
			}
		}
	}
}

// handleMainTpFlip is called when a main strategy closes at TP.
// If the associated hedge bot is configured with hedge_tp_main_mode="flip" and
// the hedge has an open filled position, the hedge is promoted to the new main
// in place via promoteHedgeToMain — it stays bot-managed, keeping its existing
// bot_id, strategy_type, and SL/TP config unchanged (no detach, no config reset).
func (s *Server) handleMainTpFlip(ctx context.Context, mainStrategyID string) {
	defer recoverEngine("handleMainTpFlip")
	// Find the active hedge strategy linked to this main.
	var hedgeID, botID, symbol, direction string
	err := s.pool.QueryRow(ctx, `
		SELECT s.id, s.bot_id, s.symbol, s.direction
		FROM strategies s
		WHERE s.hedged_strategy_id = $1
		  AND s.status IN ('active', 'finishing')
		LIMIT 1`,
		mainStrategyID,
	).Scan(&hedgeID, &botID, &symbol, &direction)
	if err != nil {
		return // no active hedge for this main — nothing to flip
	}

	// Load the bot's strategy config to check the mode.
	var cfgRaw []byte
	if err := s.pool.QueryRow(ctx,
		`SELECT strategy_config FROM bots WHERE id = $1`, botID,
	).Scan(&cfgRaw); err != nil {
		return
	}
	var cfg botCfgJSON
	if err := json.Unmarshal(cfgRaw, &cfg); err != nil {
		return
	}
	if cfg.HedgeTpMainMode != "flip" {
		return
	}

	// Require at least one filled level on the hedge.
	if !s.hedgeHasOpenFilledLevels(ctx, hedgeID) {
		return
	}

	// Compute total filled size and weighted-average entry from DB.
	var hedgeSize, hedgeEntry float64
	s.pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(sl.qty::numeric), 0),
		       COALESCE(SUM(sl.qty::numeric * sl.filled_price) / NULLIF(SUM(sl.qty::numeric), 0), 0)
		FROM strategy_levels sl
		JOIN strategy_cycles sc ON sl.cycle_id = sc.id
		WHERE sc.strategy_id = $1
		  AND sc.ended_at IS NULL
		  AND sl.status = 'filled'`,
		hedgeID,
	).Scan(&hedgeSize, &hedgeEntry) //nolint:errcheck

	if hedgeSize <= 0 {
		return
	}

	side := "Sell"
	if direction == "long" {
		side = "Buy"
	}

	s.promoteHedgeToMain(ctx, botID, hedgeID, symbol, hedgePosInfo{
		Symbol:     symbol,
		Side:       side,
		Size:       hedgeSize,
		EntryPrice: hedgeEntry,
	}, "переворот: мейн закрылся по TP")
}

// carryForwardHedgeAccumulatedPnl returns the accumulated_pnl a brand-new hedge_sessions
// row should start from, so a manual/intermediate hedge close doesn't silently lose PnL
// that was already accumulated.
//
// stopHedgeStrategy already takes care to only end a session on a genuine "paired_close"
// (see its own doc comment) — every other stop (manual close via "Закрыть Хедж", ordinary
// drawdown deactivation, main closing, etc.) leaves the OLD session open specifically so
// reactivation keeps summing into it. But hedge reactivation always calls
// createBotStrategy, which creates a BRAND NEW strategy row (a new hedge_strategy_id) —
// never reuses the old stopped one — so the new hedge_sessions INSERT's
// `ON CONFLICT (hedge_strategy_id) WHERE ended_at IS NULL` can never actually match the
// old (still-open) session, since it's keyed to a different, now-orphaned hedge_strategy_id.
// The old session's accumulated_pnl became invisible to GetHedgeSession (which only looks
// at the CURRENT strategy's own id) the moment the new row was created — defeating
// stopHedgeStrategy's whole "leave it open" protection in practice. Found live 2026-09-23:
// clicking "Закрыть Хедж" (a manual close, endReason ends up "position_gone" — never
// "paired_close") still showed "Накоплено хеджем" reset to 0 on the next activation.
//
// This looks up the most recent NOT-genuinely-closed (end_reason IS NULL or != 'paired_close')
// session for the same bot+symbol+direction, by symbol/direction rather than strategy id
// (which just changed), and returns its accumulated_pnl to seed the new session with —
// continuing the same running total instead of resetting to 0. Returns 0 if none found
// (first-ever activation for this bot+symbol+direction, or the last one was a genuine
// paired close).
func (s *Server) carryForwardHedgeAccumulatedPnl(ctx context.Context, botID, symbol, direction string) float64 {
	var pnl float64
	if err := s.pool.QueryRow(ctx,
		`SELECT hs.accumulated_pnl FROM hedge_sessions hs
		 JOIN strategies st ON st.id = hs.hedge_strategy_id
		 WHERE hs.bot_id = $1 AND st.symbol = $2 AND st.direction = $3
		   AND (hs.end_reason IS NULL OR hs.end_reason != 'paired_close')
		 ORDER BY hs.started_at DESC LIMIT 1`,
		botID, symbol, direction,
	).Scan(&pnl); err != nil {
		return 0
	}
	return pnl
}

// hedgePositionIdxForSide returns the Bybit positionIdx for a given order side under the
// account's hedge-mode setting (1=Buy, 2=Sell in hedge mode; 0 for one-way mode).
func hedgePositionIdxForSide(hedgeMode bool, side string) int {
	if !hedgeMode {
		return 0
	}
	if side == "Sell" {
		return 2
	}
	return 1
}

// closeHedgePositionAtMarket places an immediate reduce-only market order closing a live
// position. Used by paired close, which measures combined PnL at one instant and must lock
// it in right then — a graceful stop (cancel pending orders, let the existing TP/SL fire
// later, see stopHedgeStrategy/handleStopRequest) works for grid/matrix, which always have a
// whole-position TP that's usually close by. ALS hedges have no such TP (only per-level
// protective stops), so a graceful stop left the position open indefinitely: the paired-close
// condition kept re-evaluating true on every tick, re-logging "стратегия остановлена" every
// ~30s without the position ever actually closing (BTRUSDT, 2026-10-22/23 — PnL drifted down
// from 10.24 to 7.735 over ~9.5 minutes of repeats before it happened to close on its own).
func (s *Server) closeHedgePositionAtMarket(ctx context.Context, botID string, ex trader.Exchange, symbol, category string, hedgeMode bool, pos hedgePosInfo) {
	if ex == nil || pos.Size <= 0 {
		return
	}
	closeSide := "Sell"
	if pos.Side == "Sell" {
		closeSide = "Buy"
	}
	qty := pos.SizeStr
	if qty == "" {
		qty = strconv.FormatFloat(pos.Size, 'f', -1, 64)
	}
	if _, err := ex.PlaceOrderREST(ctx, trader.OrderRequest{
		Category:    category,
		Symbol:      symbol,
		Side:        closeSide,
		OrderType:   "Market",
		Qty:         qty,
		ReduceOnly:  true,
		PositionIdx: hedgePositionIdxForSide(hedgeMode, pos.Side),
		OrderLinkId: fmt.Sprintf("SIS_PC-%s-%d", symbol, time.Now().UnixMilli()),
	}); err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — ошибка рыночного закрытия при парном закрытии: %v", symbol, err),
			"error", "hedge")
	}
}

// stopHedgeStrategy sets a hedge strategy to 'stopped' and notifies the engine.
// stopHedgeStrategy stops a hedge strategy and closes its current session row.
// endReason records WHY the session ended — only "paired_close" represents the
// genuine configured paired-close target; all other reasons (position_gone,
// main_closed, deactivation, trailing_profit) are intermediate stops after
// which the pair is expected to reactivate, so the cumulative PnL counter
// (see GetHedgeSession) keeps summing across the session chain until it hits
// a session whose end_reason is "paired_close".
func (s *Server) stopHedgeStrategy(ctx context.Context, botID, strategyID, symbol, endReason, reason string) {
	if _, err := s.pool.Exec(ctx,
		`UPDATE strategies SET status='stopped', updated_at=NOW() WHERE id=$1`,
		strategyID); err != nil {
		s.logBotEvent(ctx, botID,
			fmt.Sprintf("Хедж: %s — ошибка остановки стратегии: %v", symbol, err),
			"error", "hedge")
		return
	}
	go s.engine.Notify(context.Background(), strategyID)
	// Close the hedge session — but ONLY on a genuine paired close. Every other
	// endReason is an intermediate stop the pair is expected to reactivate from
	// (createBotStrategy reuses this same stopped strategy row, and its
	// ON CONFLICT(hedge_strategy_id) WHERE ended_at IS NULL insert then finds this
	// still-open session and keeps accumulating into it instead of starting fresh
	// at 0). Was previously unconditional, so accumulated_pnl reset on every
	// ordinary drawdown-activate/deactivate cycle — found live (2026-08-13):
	// a hedge bot's "Накоплено хеджем" never grew past a single cycle's PnL.
	if endReason == "paired_close" {
		s.pool.Exec(ctx, //nolint:errcheck
			`UPDATE hedge_sessions SET ended_at = NOW(), end_reason = $2
			 WHERE hedge_strategy_id = $1 AND ended_at IS NULL`,
			strategyID, endReason)
	}
	// Restore main strategy controls when this hedge deactivates.
	s.restoreHedgeMainControls(ctx, botID, strategyID)
	s.logBotEvent(ctx, botID,
		fmt.Sprintf("Хедж: %s — стратегия остановлена (%s)", symbol, reason),
		"info", "hedge")
}

// ── WS price watcher ─────────────────────────────────────────────────────────

// applyHedgeWatches replaces the current set of TickerHub subscriptions with
// newWatches, subscribing to symbols that weren't watched before and unsubscribing
// those that are no longer needed.
func (s *Server) applyHedgeWatches(newWatches map[string]hedgeWatchEntry) {
	s.hedgeWatchMu.Lock()
	old := s.hedgeUnsubs
	s.hedgeUnsubs = nil
	s.hedgeWatches = newWatches
	s.hedgeWatchMu.Unlock()

	for _, u := range old {
		u()
	}

	hub := s.signalEngine.PriceHub()
	for sym := range newWatches {
		sym := sym
		// TODO(plan #4): "bybit" is hardcoded until this reads the account's real
		// exchange — see the identical note in pkg/strategy/cycle.go.
		u := hub.Subscribe("bybit", sym, func(mp float64) {
			s.hedgePriceCallback(sym, mp)
		})
		s.hedgeWatchMu.Lock()
		s.hedgeUnsubs = append(s.hedgeUnsubs, u)
		s.hedgeWatchMu.Unlock()
	}

	if len(newWatches) > 0 {
		syms := make([]string, 0, len(newWatches))
		for sym := range newWatches {
			syms = append(syms, sym)
		}
		log.Printf("hedge engine: WS наблюдение за %d символами: %v", len(syms), syms)
	}
}

// hedgePriceCallback is called by TickerHub on each markPrice update.
// If the price crosses the activation threshold, it sends a non-blocking trigger
// to run an immediate hedge engine tick.
func (s *Server) hedgePriceCallback(symbol string, markPrice float64) {
	s.hedgeWatchMu.RLock()
	entry, ok := s.hedgeWatches[symbol]
	s.hedgeWatchMu.RUnlock()
	if !ok || entry.threshold <= 0 {
		return
	}
	crossed := (entry.isLong && markPrice <= entry.threshold) ||
		(!entry.isLong && markPrice >= entry.threshold)
	if crossed {
		select {
		case s.hedgeTriggerCh <- struct{}{}:
		default: // already pending, skip
		}
	}
}
