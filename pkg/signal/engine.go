package signal

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
)

// ── ComputeUnit ───────────────────────────────────────────────────────────

// computeUnit represents one unique (symbol, interval, []Config) combination.
// Multiple strategy subscriptions sharing identical configs reuse the same unit.
type computeUnit struct {
	hash     string
	symbol   string
	interval string
	configs  []Config
	signals  []Signal // built once at construction
	sigLabel string   // human-readable, e.g. "RSI Oversold + MACD Crossover"

	mu             sync.Mutex
	lastState      State
	lastComputedAt time.Time
	lastCandleTime int64
	subs           map[string]func(State) // subscriptionID → callback

	emitFn func(symbol, interval, hash string, state State) // set by Engine; may be nil
}

func newComputeUnit(hash, symbol, interval string, configs []Config) (*computeUnit, error) {
	sigs := make([]Signal, 0, len(configs))
	labels := make([]string, 0, len(configs))
	for _, cfg := range configs {
		sig, err := Build(cfg)
		if err != nil {
			return nil, err
		}
		sigs = append(sigs, sig)
		labels = append(labels, labelFor(cfg))
	}
	return &computeUnit{
		hash:      hash,
		symbol:    symbol,
		interval:  interval,
		configs:   configs,
		signals:   sigs,
		sigLabel:  strings.Join(labels, " + "),
		lastState: Neutral, // Safe default — overwritten on first kline close
		subs:      make(map[string]func(State)),
	}, nil
}

// computeSignalState evaluates one signal against candles, dispatching to
// ComputeWithSymbol when sig implements SymbolComputer (whaleSignal, leverageFilterSignal —
// signals whose real logic lives outside the candle data and would otherwise always read as
// Neutral via the bare Compute(candles) fallback, which symbol-unaware callers can't help).
// The single source of truth for this dispatch — every caller that evaluates a Signal
// (computeUnit's own continuous loop, ComputeStateForce's cold-cache fallback,
// ComputeMultiTFState's one-shot scan) must go through this, not reimplement the check,
// or a symbol-based signal silently reads as permanently Neutral there. Found live
// (2026-08-19): ComputeMultiTFState — the "Проверка в моменте" bot-form preview — never
// checked SymbolComputer at all, so Leverage Filter (and, it turns out, Whale Tracker all
// along) always showed zero matches in that preview regardless of real data.
func computeSignalState(sig Signal, symbol string, candles []Candle) State {
	if sc, ok := sig.(SymbolComputer); ok {
		return sc.ComputeWithSymbol(symbol, candles)
	}
	return sig.Compute(candles)
}

// compute evaluates all signals (AND logic) and fires callbacks on state change.
func (u *computeUnit) compute(candles []Candle, m *Metrics) {
	start := time.Now()

	if len(u.signals) == 0 {
		return
	}
	combined := computeSignalState(u.signals[0], u.symbol, candles)
	for _, sig := range u.signals[1:] {
		if combined == Neutral {
			break
		}
		s := computeSignalState(sig, u.symbol, candles)
		if s != combined {
			combined = Neutral
		}
	}

	elapsed := time.Since(start)
	m.recordCompute(u.hash, elapsed)

	u.mu.Lock()
	changed := combined != u.lastState
	u.lastState = combined
	u.lastComputedAt = time.Now()
	if len(candles) > 0 {
		u.lastCandleTime = candles[len(candles)-1].Time
	}
	cbs := make([]func(State), 0, len(u.subs))
	for _, cb := range u.subs {
		cbs = append(cbs, cb)
	}
	emitFn := u.emitFn
	u.mu.Unlock()

	if changed {
		for _, cb := range cbs {
			if cb != nil {
				go cb(combined)
			}
		}
		if emitFn != nil {
			go emitFn(u.symbol, u.interval, u.hash, combined)
		}
	}
}

func labelFor(cfg Config) string {
	names := map[string]string{
		"rsi-os":    "RSI Oversold",
		"macd-x":    "MACD Crossover",
		"gc":        "Golden Cross",
		"bb-sq":     "BB Squeeze",
		"stoch-x":   "Stochastic Cross",
		"vol-spike": "Volume Spike",
		"breakout":  "Range Breakout",
		"ema-x":     "EMA Crossover",
		"div":       "RSI Divergence",
		"st-flip":   "SuperTrend Flip",
	}
	if n, ok := names[cfg.Name]; ok {
		return n
	}
	return cfg.Name
}

// ── Engine ────────────────────────────────────────────────────────────────

// Engine manages signal subscriptions, deduplicates compute units,
// and dispatches results to subscribers.
type Engine struct {
	binance   *Engine
	hub       *KlineHub
	tickerHub *TickerHub
	metrics   *Metrics

	mu    sync.RWMutex
	units map[string]*computeUnit // hash → unit
	subs  map[string]string       // subscriptionID → hash

	globalCbsMu sync.RWMutex
	globalCbs   []func(symbol, interval, hash string, state State)
}

// NewEngine creates a SignalEngine. Pass a non-nil exec to persist metrics to DB.
func NewEngine(ctx context.Context, exec ExecFn) *Engine {
	hub := NewKlineHub(ctx)
	tickerHub := NewTickerHub(ctx)
	m := newMetrics(ctx, exec)
	bybit := newEngine(hub, tickerHub, m)
	binanceHub := NewKlineHub(ctx)
	binanceHub.binance = true
	bybit.binance = newEngine(binanceHub, tickerHub, newMetrics(ctx, nil))
	bybit.binance.binance = bybit.binance
	return bybit
}

// ForExchange returns the engine for the account's candle source.
// Accountless callers and existing callers default to Bybit.
func (e *Engine) ForExchange(exchange string) *Engine {
	if e != nil && exchange == "binance" && e.binance != nil {
		return e.binance
	}
	return e
}

func newEngine(hub *KlineHub, tickerHub *TickerHub, m *Metrics) *Engine {
	return &Engine{
		hub:       hub,
		tickerHub: tickerHub,
		metrics:   m,
		units:     make(map[string]*computeUnit),
		subs:      make(map[string]string),
	}
}

// OnStateChange registers a global callback that fires whenever any compute unit
// changes state. The callback is invoked in its own goroutine.
func (e *Engine) OnStateChange(cb func(symbol, interval, hash string, state State)) {
	e.globalCbsMu.Lock()
	e.globalCbs = append(e.globalCbs, cb)
	e.globalCbsMu.Unlock()
}

// emitGlobal calls all registered global callbacks in separate goroutines.
func (e *Engine) emitGlobal(symbol, interval, hash string, state State) {
	e.globalCbsMu.RLock()
	cbs := make([]func(string, string, string, State), len(e.globalCbs))
	copy(cbs, e.globalCbs)
	e.globalCbsMu.RUnlock()
	for _, cb := range cbs {
		go cb(symbol, interval, hash, state)
	}
}

// Subscribe registers a callback for (symbol, interval, configs).
// Returns a subscriptionID that can be passed to Unsubscribe.
// Configs with identical content share one compute unit (deduplication).
// cb is called asynchronously whenever the combined signal state changes.
func (e *Engine) Subscribe(
	subID, symbol, interval string,
	configs []Config,
	cb func(State),
) error {
	if len(configs) == 0 {
		return fmt.Errorf("signal engine: no configs")
	}

	hash := HashConfigs(symbol, interval, configs)

	e.mu.Lock()
	unit, exists := e.units[hash]
	isNew := false
	if !exists {
		var err error
		unit, err = newComputeUnit(hash, symbol, interval, configs)
		if err != nil {
			e.mu.Unlock()
			return err
		}
		e.units[hash] = unit
		e.metrics.unitAdded()
		isNew = true
	}
	e.subs[subID] = hash
	e.mu.Unlock()

	unit.mu.Lock()
	unit.subs[subID] = cb
	unit.emitFn = e.emitGlobal
	unit.mu.Unlock()

	e.metrics.subAdded()

	// Register hub listener only when the unit is newly created to avoid duplicates.
	if isNew {
		e.hub.Subscribe(symbol, interval, func(candles []Candle) {
			unit.compute(candles, e.metrics)
		})
	}

	return nil
}

// Unsubscribe removes a subscription. The compute unit is kept alive as long
// as at least one other subscriber references it.
func (e *Engine) Unsubscribe(subID string) {
	e.mu.Lock()
	hash, ok := e.subs[subID]
	if !ok {
		e.mu.Unlock()
		return
	}
	delete(e.subs, subID)
	unit := e.units[hash]
	e.mu.Unlock()

	if unit == nil {
		return
	}

	unit.mu.Lock()
	delete(unit.subs, subID)
	remaining := len(unit.subs)
	unit.mu.Unlock()

	e.metrics.subRemoved()

	if remaining == 0 {
		e.mu.Lock()
		delete(e.units, hash)
		e.mu.Unlock()
		e.metrics.unitRemoved()
	}
}

// ForceRecompute immediately re-evaluates all compute units that contain a signal
// with the given name. Used to propagate test overrides without waiting for the
// next kline close event.
func (e *Engine) ForceRecompute(signalName string) {
	e.mu.RLock()
	var targets []*computeUnit
	for _, u := range e.units {
		for _, cfg := range u.configs {
			if cfg.Name == signalName {
				targets = append(targets, u)
				break
			}
		}
	}
	e.mu.RUnlock()

	for _, u := range targets {
		snap := e.hub.SnapshotOrFetch(u.symbol, u.interval)
		if len(snap) >= 2 {
			go u.compute(snap, e.metrics)
		}
	}
}

// ComputeMultiTFState evaluates configs with AND logic where each signal uses
// the snapshot for its own "tf" param instead of a shared interval.
// This allows mixing signals from different timeframes (e.g. ST 5m + ADX 1h).
// All signals must agree (all Buy or all Sell) — otherwise returns Neutral.
func (e *Engine) ComputeMultiTFState(symbol string, configs []Config) State {
	if len(configs) == 0 {
		return Neutral
	}
	var combined State
	first := true
	for _, cfg := range configs {
		var snap []Candle
		if cfg.Name == StructureBreakShortName {
			snap = e.hub.ClosedSnapshotOrFetch(symbol, StructureBreakTimeframe(cfg))
		} else {
			snap = e.hub.SnapshotOrFetch(symbol, cfg.Str("tf", "15"))
		}
		sig, err := Build(cfg)
		if err != nil {
			return Neutral
		}
		st := computeSignalState(sig, symbol, snap)
		if st == Neutral {
			return Neutral
		}
		if first {
			combined = st
			first = false
		} else if st != combined {
			return Neutral // timeframes disagree on direction
		}
	}
	if first {
		return Neutral
	}
	return combined
}

// ComputeStateForce evaluates the combined signal state without the usual
// "need at least 2 candles" guard. Override-aware signals (e.g. rsiTest) work
// with an empty snapshot; other signals return Neutral when data is absent.
func (e *Engine) ComputeStateForce(symbol, interval string, configs []Config) State {
	// Fast path: return cached state only if the unit has been computed at least once.
	// A freshly subscribed unit has lastComputedAt.IsZero() — fall through to fresh
	// computation so callers never see the uninitialised Neutral placeholder.
	hash := HashConfigs(symbol, interval, configs)
	e.mu.RLock()
	unit, exists := e.units[hash]
	e.mu.RUnlock()
	if exists && e.canUseCachedState(unit, symbol, interval) {
		unit.mu.Lock()
		state := unit.lastState
		computed := !unit.lastComputedAt.IsZero()
		unit.mu.Unlock()
		if computed {
			return state
		}
	}
	// Get whatever snapshot is available (may be nil)
	snap := e.hub.SnapshotOrFetch(symbol, interval)
	if len(configs) == 0 {
		return Neutral
	}
	first, err := Build(configs[0])
	if err != nil {
		return Neutral
	}
	combined := computeSignalState(first, symbol, snap)
	for _, cfg := range configs[1:] {
		if combined == Neutral {
			break
		}
		sig, err := Build(cfg)
		if err != nil {
			break
		}
		if computeSignalState(sig, symbol, snap) != combined {
			combined = Neutral
		}
	}
	return combined
}

// QueryTTLRemaining returns the minimum TTL remaining in seconds across all TTLAware
// signals in the compute unit for the given (symbol, interval, configs) key.
// Returns -1 if no TTL is configured or the signal hasn't fired yet.
func (e *Engine) QueryTTLRemaining(symbol, interval string, configs []Config) float64 {
	hash := HashConfigs(symbol, interval, configs)
	e.mu.RLock()
	unit, exists := e.units[hash]
	e.mu.RUnlock()

	if exists && e.canUseCachedState(unit, symbol, interval) {
		unit.mu.Lock()
		computed := !unit.lastComputedAt.IsZero()
		unit.mu.Unlock()
		if computed {
			min := -1.0
			for _, sig := range unit.signals {
				ta, ok := sig.(TTLAware)
				if !ok {
					continue
				}
				rem := ta.TTLRemainingSec()
				if rem >= 0 && (min < 0 || rem < min) {
					min = rem
				}
			}
			return min
		}
	}

	// Unit not yet computed by the live engine — build temporary instances,
	// run Compute (triggers historical lookback for firedAt), then read TTL.
	snap := e.hub.SnapshotOrFetch(symbol, interval)
	if len(snap) == 0 || len(configs) == 0 {
		return -1
	}
	min := -1.0
	for _, cfg := range configs {
		sig, err := Build(cfg)
		if err != nil {
			continue
		}
		sig.Compute(snap)
		ta, ok := sig.(TTLAware)
		if !ok {
			continue
		}
		rem := ta.TTLRemainingSec()
		if rem >= 0 && (min < 0 || rem < min) {
			min = rem
		}
	}
	return min
}

func (e *Engine) canUseCachedState(unit *computeUnit, symbol, interval string) bool {
	if !e.hub.binance {
		return true
	}
	snapshot := e.hub.Snapshot(symbol, interval)
	if !e.hub.canUseSnapshot(snapshot, interval) {
		return false
	}
	unit.mu.Lock()
	defer unit.mu.Unlock()
	return !unit.lastComputedAt.IsZero() && unit.lastCandleTime == snapshot[len(snapshot)-1].Time
}

// Hub returns the underlying KlineHub (for conn count metrics).
func (e *Engine) Hub() *KlineHub { return e.hub }

// PriceHub returns the TickerHub for real-time mark price subscriptions.
func (e *Engine) PriceHub() *TickerHub { return e.tickerHub }

// Metrics returns the live metrics snapshot.
func (e *Engine) Metrics() MetricsSnapshot {
	e.mu.RLock()
	units := make([]*computeUnit, 0, len(e.units))
	for _, u := range e.units {
		units = append(units, u)
	}
	e.mu.RUnlock()
	return e.metrics.snapshot(units, e.hub.ConnCount())
}

// QueryValues returns the current numeric value for each signal that implements
// SignalValuer (e.g. RSI = 49.5). Computes directly from the candle snapshot
// without holding any compute-unit locks to avoid lock-order inversions.
func (e *Engine) QueryValues(symbol, interval string, configs []Config) map[string]float64 {
	return signalValues(e.hub.SnapshotOrFetch(symbol, interval), configs)
}

// CachedValues evaluates indicators only when the existing candle buffer is usable.
func (e *Engine) CachedValues(symbol, interval string, configs []Config) map[string]float64 {
	snap := e.hub.Snapshot(symbol, interval)
	if !e.hub.canUseSnapshot(snap, interval) {
		return nil
	}
	return signalValues(snap, configs)
}

func signalValues(snap []Candle, configs []Config) map[string]float64 {
	if len(snap) < 2 {
		return nil
	}
	result := make(map[string]float64)
	for _, cfg := range configs {
		sig, err := Build(cfg)
		if err != nil {
			continue
		}
		if sv, ok := sig.(SignalValuer); ok {
			result[cfg.Name] = sv.Value(snap)
		}
	}
	if len(result) == 0 {
		return nil
	}
	return result
}

// QueryState returns the current signal state without creating a subscription.
// If a compute unit already exists for this key, returns its cached lastState.
// Otherwise tries to compute from the hub's candle buffer.
// Returns (Neutral, false) when there is insufficient candle data.
func (e *Engine) QueryState(symbol, interval string, configs []Config) (State, bool) {
	hash := HashConfigs(symbol, interval, configs)
	e.mu.RLock()
	unit, exists := e.units[hash]
	e.mu.RUnlock()
	if exists && e.canUseCachedState(unit, symbol, interval) {
		unit.mu.Lock()
		state := unit.lastState
		unit.mu.Unlock()
		return state, true
	}
	snap := e.hub.SnapshotOrFetch(symbol, interval)
	if len(snap) < 2 {
		return Neutral, false
	}
	if len(configs) == 0 {
		return Neutral, false
	}
	first, err := Build(configs[0])
	if err != nil {
		return Neutral, false
	}
	combined := computeSignalState(first, symbol, snap)
	for _, cfg := range configs[1:] {
		if combined == Neutral {
			break
		}
		sig, err := Build(cfg)
		if err != nil {
			return Neutral, false
		}
		if computeSignalState(sig, symbol, snap) != combined {
			combined = Neutral
		}
	}
	return combined, true
}
