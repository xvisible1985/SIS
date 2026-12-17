package strategy

import (
	"context"
	"fmt"
	"log"
	"math"
	"sort"
	"strconv"
	"time"

	"sis/pkg/trader"
)

func slotStr(s *int) string {
	if s == nil {
		return "nil"
	}
	return strconv.Itoa(*s)
}

func slotLabel(s *int) string {
	if s == nil {
		return "L(?)"
	}
	return fmt.Sprintf("L(%d)", *s)
}

// matrixStepMul returns the direction-aware sign multiplier applied to a configured
// PriceStepPct when computing matrix slot prices. For short direction it inverts the
// configured step so positive ("above"-configured) steps land below entry and negative
// ("below"-configured) steps land above entry — in-direction DCA is downward for both
// long and short (see matrixIsVirtual for the underlying above/below-per-direction
// convention). Shared by calculateMatrixPrices (static cycle setup) and the
// relative-slots engine (matrix_relative.go) so both apply the same sign rule.
func matrixStepMul(dir Direction) float64 {
	if dir == DirectionShort {
		return -1.0
	}
	return 1.0
}

// calculateMatrixPrices returns a map from slot index to target price.
// Slot 0 = start price (market entry), negative slots = below, positive slots = above.
func calculateMatrixPrices(startPrice float64, above, below []MatrixLevel, dir Direction) map[int]float64 {
	stepMul := matrixStepMul(dir)
	prices := map[int]float64{0: startPrice}
	prev := startPrice
	for i, lvl := range below {
		prev = prev * (1 + stepMul*lvl.PriceStepPct/100)
		prices[-(i + 1)] = prev
	}
	prev = startPrice
	for i, lvl := range above {
		prev = prev * (1 + stepMul*lvl.PriceStepPct/100)
		prices[i+1] = prev
	}
	return prices
}

// filterMatrixLevels returns only the levels with the given direction ("above" or "below").
func filterMatrixLevels(levels []MatrixLevel, dir string) []MatrixLevel {
	var out []MatrixLevel
	for _, l := range levels {
		if l.Direction == dir {
			out = append(out, l)
		}
	}
	return out
}

// matrixLevelConfig looks up TP/SL config pointers for a given slot.
// Returns nil pointers when the slot is out of range or config is absent.
func (sr *StrategyRunner) matrixLevelConfig(slot int) (tpPct, stopPct, stopCondPct, stopReplacePct *float64) {
	if slot == 0 {
		e := sr.strategy.MatrixEntryLevel
		if e == nil {
			return
		}
		return e.TPPct, e.StopPct, e.StopCondPct, e.StopReplacePct
	}
	if slot > 0 {
		above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
		if idx := slot - 1; idx < len(above) {
			l := above[idx]
			return l.TPPct, l.StopPct, l.StopCondPct, l.StopReplacePct
		}
		return
	}
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	if idx := -slot - 1; idx < len(below) {
		l := below[idx]
		return l.TPPct, l.StopPct, l.StopCondPct, l.StopReplacePct
	}
	return
}

// matrixLevelSafeZonePct resolves the optional per-slot re-entry band. Only positive
// Matrix slots map to the legacy favorable-side levels used by this migration.
func (sr *StrategyRunner) matrixLevelSafeZonePct(slot int) *float64 {
	if slot <= 0 {
		return nil
	}
	levels := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	idx := slot - 1
	if idx < 0 || idx >= len(levels) {
		return nil
	}
	return levels[idx].SafeZonePct
}

// matrixSafeZoneBlocksReentry reports whether the current quote remains inside a
// configured symmetric percentage band around the slot's most recent stopped fill.
// Missing/zero configuration and invalid prices preserve the historical behavior.
func matrixSafeZoneBlocksReentry(level MatrixLevel, previousFill, currentPrice float64) bool {
	if level.SafeZonePct == nil || *level.SafeZonePct <= 0 || previousFill <= 0 || currentPrice <= 0 {
		return false
	}
	return math.Abs(currentPrice-previousFill)/previousFill*100 < *level.SafeZonePct
}

func (sr *StrategyRunner) matrixLevelSafeZoneBlocksReentry(slot int, currentPrice float64) bool {
	pct := sr.matrixLevelSafeZonePct(slot)
	if pct == nil || *pct <= 0 {
		return false
	}
	level := MatrixLevel{SafeZonePct: pct}
	var previousFill float64
	for i := len(sr.levels) - 1; i >= 0; i-- {
		candidate := &sr.levels[i]
		if candidate.Status != LevelSLClosed || candidate.Slot == nil || *candidate.Slot != slot || candidate.FilledPrice <= 0 {
			continue
		}
		previousFill = candidate.FilledPrice
		break // re-entered slot rows append to the runner slice, so the latest matching close wins
	}
	return matrixSafeZoneBlocksReentry(level, previousFill, currentPrice)
}

// matrixActiveQty returns the sum of qty for all LevelFilled matrix levels.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixActiveQty() float64 {
	total := 0.0
	for _, l := range sr.levels {
		if l.Status == LevelFilled {
			qty, _ := strconv.ParseFloat(l.Qty, 64)
			total += qty
		}
	}
	return total
}

// matrixLatestActiveFill returns the "most extreme" DCA level among all LevelFilled entries.
// For SHORT it is the level with the HIGHEST fill price (furthest against the short position).
// For LONG  it is the level with the LOWEST  fill price (furthest against the long position).
//
// This is the level whose TP% and fill price govern the global TP placement.
//
// Why not slice order (old implementation):
//
//	matrixReplaceSlots appends re-inserted levels to the END of sr.levels.  When a slot
//	re-fills after a SafeZone cycle it becomes the last element of the slice, making the
//	old LIFO scan return it as "latest" — even though another slot (e.g. L(-1)) is still
//	filled at a more extreme price and has the TP% configured.  If the re-inserted slot
//	has no TP% the old code silently cancels the standing TP.
//
// L(0) is excluded from this comparison whenever a real DCA level has also filled — same
// rule, same reason as matrixMostFavorableFill below. A position whose DCA levels only
// ever filled in ITS OWN favor (pyramiding, not genuine adverse averaging) has no fill
// priced worse than L(0): L(0) then wins "most extreme against" by construction even
// though every real level is a below-entry pyramid add. Since matrix_entry_level carries
// no tp_pct by design, this starved the position of any TP for as long as price sat on
// the adverse side of ТВХ — found live (2026-08-31, 1000NEIROCTOUSDT): "tp_pct не
// настроен для слота L(0)" logged every ~20s for over a day despite two below-entry
// levels being filled with valid tp_pct configs. L(0) is only returned as a last resort,
// when it is literally the only fill there is.
//
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixLatestActiveFill() (*GridLevel, bool) {
	var best *GridLevel
	var zeroFill *GridLevel
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelFilled || l.FilledPrice <= 0 {
			continue
		}
		if l.Slot != nil && *l.Slot == 0 {
			zeroFill = l
			continue
		}
		if best == nil {
			best = l
			continue
		}
		if sr.strategy.Direction == DirectionShort {
			if l.FilledPrice > best.FilledPrice {
				best = l // higher price = more against a short = more extreme DCA
			}
		} else {
			if l.FilledPrice < best.FilledPrice {
				best = l // lower price = more against a long = more extreme DCA
			}
		}
	}
	if best != nil {
		return best, true
	}
	return zeroFill, zeroFill != nil
}

// matrixMostFavorableFill is the mirror of matrixLatestActiveFill: it returns the filled
// DCA level furthest IN FAVOR of the position instead of furthest against it. For LONG
// that is the HIGHEST fill price (furthest pyramided above entry); for SHORT the LOWEST.
//
// Used by matrixUpdateTP once mark price has recovered past ТВХ (avg entry): at that
// point the level furthest against the position (matrixLatestActiveFill) is no longer
// the right one to govern the exit order — its %, still measured from ТВХ, would place a
// plain take-profit LIMIT order behind current price, which fills instantly instead of
// waiting. The favorable-side level's % is placed as a stop instead (see matrixUpdateTP),
// which is direction-safe regardless of how far price has already run.
//
// L(0), the seed entry, is deliberately excluded from this comparison whenever a real DCA
// level has also filled: matrix_entry_level carries no tp_pct/stop_pct by design (that's
// expected — see matrixUpdateTP's tp_pct-missing branch), but for a position that DCA'd
// AGAINST itself (long buying dips, short selling rallies) L(0)'s fill price is always the
// most extreme "in favor" price of the whole set — it would win this comparison on every
// single call once price recovers even slightly, permanently starving the real DCA levels'
// tp_pct from ever governing the exit. Found live (2026-08-21): MatrixNova strategies with
// 3-5 levels filled sat with zero TP for hours because L(0) kept "winning" here. L(0) is
// only returned as a last resort, when it is literally the only fill there is — matching
// matrixUpdateTP's "position has ONE fill (L0), OK to be briefly unprotected" scenario.
//
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixMostFavorableFill() (*GridLevel, bool) {
	var best *GridLevel
	var zeroFill *GridLevel
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelFilled || l.FilledPrice <= 0 {
			continue
		}
		if l.Slot != nil && *l.Slot == 0 {
			zeroFill = l
			continue
		}
		if best == nil {
			best = l
			continue
		}
		if sr.strategy.Direction == DirectionShort {
			if l.FilledPrice < best.FilledPrice {
				best = l // lower price = more in favor of a short
			}
		} else {
			if l.FilledPrice > best.FilledPrice {
				best = l // higher price = more in favor of a long
			}
		}
	}
	if best != nil {
		return best, true
	}
	return zeroFill, zeroFill != nil
}

// matrixLevelSide returns "Buy" for long direction, "Sell" for short.
func matrixLevelSide(dir Direction) string {
	if dir == DirectionShort {
		return "Sell"
	}
	return "Buy"
}

// matrixIsVirtual returns true if the given level uses a virtual order type.
// ForceVirtual is set at runtime when the exchange rejects placement (e.g. 110007).
func (sr *StrategyRunner) matrixIsVirtual(l *GridLevel) bool {
	if l.ForceVirtual {
		return true
	}
	if l.Slot == nil {
		return false
	}
	slot := *l.Slot
	if slot == 0 {
		e := sr.strategy.MatrixEntryLevel
		return e != nil && (e.OrderType == "virtual" || e.UseSignal)
	}
	if sr.strategy.Direction == DirectionShort {
		if slot > 0 {
			// Short: positive slots are in-direction (below entry) — respect order_type config.
			above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
			idx := slot - 1
			return idx < len(above) && (above[idx].OrderType == "virtual" || above[idx].UseSignal)
		}
		// Short: negative slots land above entry (against direction) — always virtual.
		return true
	}
	if slot > 0 {
		return true // long: above levels always virtual — triggered by price monitor when price rises
	}
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	idx := -slot - 1
	return idx < len(below) && (below[idx].OrderType == "virtual" || below[idx].UseSignal)
}

// matrixLevelUseSignal reports whether the matrix level at the given slot is configured to
// gate its order on signal (MatrixLevel.UseSignal for slot!=0, MatrixEntryLevel.UseSignal
// for slot==0). Only meaningful for the slots that map to a real config-array entry — the
// same branches matrixIsVirtual checks OrderType=="virtual" against — the
// counter-direction slots that are unconditionally virtual regardless of config (see
// matrixIsVirtual) have no config entry of their own to carry a UseSignal flag. Looked up
// live from config rather than cached on the runtime GridLevel, matching how
// matrixLevelConfig already resolves tp/stop settings by slot rather than storing them
// per-level. Must be called with sr.mu held.
func (sr *StrategyRunner) matrixLevelUseSignal(slot int) bool {
	if slot == 0 {
		e := sr.strategy.MatrixEntryLevel
		return e != nil && e.UseSignal
	}
	if sr.strategy.Direction == DirectionShort && slot > 0 {
		above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
		idx := slot - 1
		return idx < len(above) && above[idx].UseSignal
	}
	if sr.strategy.Direction == DirectionLong && slot < 0 {
		below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
		idx := -slot - 1
		return idx < len(below) && below[idx].UseSignal
	}
	return false
}

// matrixEntryOrderType decides the order type and trigger direction based on
// the relationship between targetPrice and currentPrice for the given direction.
func matrixEntryOrderType(direction string, targetPrice, currentPrice float64) (orderType string, triggerDirection int) {
	if targetPrice == 0 || targetPrice == currentPrice {
		return "Market", 0
	}
	isLong := direction == "long" || direction == string(DirectionLong)
	if isLong {
		if targetPrice < currentPrice {
			return "Limit", 0
		}
		return "StopMarket", 1 // price needs to rise to target
	}
	// Short
	if targetPrice > currentPrice {
		return "Limit", 0
	}
	return "StopMarket", 2 // price needs to fall to target
}

// startMatrixCycle creates a new matrix cycle: fetches price, builds levels, inserts into DB, places orders.
// Must NOT be called with sr.mu held.
func (sr *StrategyRunner) startMatrixCycle(ctx context.Context) error {
	// Guard: if there are already pending/placed levels for an open cycle, reload instead.
	var existingLevels int
	_ = sr.runner.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM strategy_levels sl
		 JOIN strategy_cycles sc ON sl.cycle_id = sc.id
		 WHERE sc.strategy_id = $1 AND sc.ended_at IS NULL
		   AND sl.status IN ('pending','placed')`,
		sr.strategy.ID,
	).Scan(&existingLevels)
	if existingLevels > 0 {
		log.Printf("strategy %s: startMatrixCycle skipped — %d active levels already in DB", sr.strategy.ID, existingLevels)
		if err := sr.loadMatrixCycle(ctx); err != nil {
			return fmt.Errorf("startMatrixCycle guard: reload failed: %w", err)
		}
		return nil
	}

	// Close any sub-minQty dust left from a previous cycle before starting fresh.
	sr.closeDustPosition(ctx)

	// Cancel any lingering orders from previous cycles before creating a new one.
	sr.cancelAllStrategyOrders(ctx)

	// Close any orphaned open cycles in DB.
	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_cycles SET ended_at=NOW(), result='orphan'
		 WHERE strategy_id=$1 AND ended_at IS NULL`, sr.strategy.ID)

	// Apply configured leverage. If the exchange rejects the value (max exceeded),
	// query the instrument's max and retry with the capped value.
	if lev, cappedLev, wasCapped := sr.applyConfiguredLeverage(ctx); wasCapped {
		sr.info(ctx, fmt.Sprintf("Матрикс: плечо ограничено биржей: запрошено %dx, установлено %dx", lev, cappedLev))
	}

	// Ensure position mode BEFORE taking the lock.
	if !sr.ensurePositionMode(ctx) {
		sr.mu.Lock()
		sr.stopWithMessage(ctx, "Не удалось переключить position mode — стратегия остановлена")
		sr.mu.Unlock()
		return fmt.Errorf("position mode mismatch, matrix cycle not started")
	}

	// Fetch mark price before taking lock.
	price, err := sr.runner.Exchange().GetMarkPrice(ctx, sr.strategy.Category, sr.strategy.Symbol)
	if err != nil {
		return fmt.Errorf("fetch price: %w", err)
	}

	sr.mu.Lock()
	defer sr.mu.Unlock()

	if sr.strategy.Status == StatusStopped {
		return nil
	}

	sr.matrixWaitingSlots = make(map[int]float64) // defensive reset for fresh cycle

	var maxCycle int
	sr.runner.pool.QueryRow(ctx,
		`SELECT COALESCE(MAX(cycle_num),0) FROM strategy_cycles WHERE strategy_id=$1`,
		sr.strategy.ID,
	).Scan(&maxCycle) //nolint:errcheck

	var cycleID string
	if err := sr.runner.pool.QueryRow(ctx,
		`INSERT INTO strategy_cycles (strategy_id, cycle_num, start_price) VALUES ($1,$2,$3) RETURNING id`,
		sr.strategy.ID, maxCycle+1, price,
	).Scan(&cycleID); err != nil {
		return fmt.Errorf("insert cycle: %w", err)
	}
	sr.cycle = &Cycle{
		ID:         cycleID,
		StrategyID: sr.strategy.ID,
		CycleNum:   maxCycle + 1,
		StartPrice: price,
		StartedAt:  time.Now(),
	}
	sr.levels = nil
	sr.logPositionSource(ctx, cycleID, maxCycle+1, price)

	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	prices := calculateMatrixPrices(price, above, below, sr.strategy.Direction)

	side := matrixLevelSide(sr.strategy.Direction)
	levelIdx := 1

	// Helper: get SizePct for a given slot.
	sizePctForSlot := func(slot int) float64 {
		if slot == 0 {
			if sr.strategy.MatrixEntryLevel != nil {
				return sr.strategy.MatrixEntryLevel.SizePct
			}
			return 0
		}
		if slot > 0 {
			idx := slot - 1
			if idx < len(above) {
				return above[idx].SizePct
			}
			return 0
		}
		idx := -slot - 1
		if idx < len(below) {
			return below[idx].SizePct
		}
		return 0
	}

	// Build slot list: entry (0), below (-1, -2, ...), above (+1, +2, ...)
	// Relative-slots mode: pre-place ONLY the L(0) entry. Accumulation slots
	// (L(-1), L(-2)… / L(+1)…) are placed progressively by matrixRelativeExpand as
	// price reaches each relative level — pre-placing them here would make the
	// expander's "already pending/placed" guard always true and kill progression.
	var slots []int
	slots = append(slots, 0)
	if !sr.strategy.RelativeSlots {
		for i := range below {
			slots = append(slots, -(i + 1))
		}
		for i := range above {
			slots = append(slots, i+1)
		}
	}

	for _, slot := range slots {
		targetPrice, ok := prices[slot]
		if !ok {
			continue
		}
		sizeUSDT := sizePctForSlot(slot) / 100 * sr.effectiveDeposit(price)
		// Guard: skip slots with zero quantity (prevents zero-qty orders to exchange)
		if sizeUSDT == 0 {
			levelIdx++
			continue
		}
		priceForQty := targetPrice
		if priceForQty == 0 {
			priceForQty = price // market entry: use current price for qty calc
		}
		rawQty := trader.FormatQty(sizeUSDT/priceForQty, sr.instr.QtyStep, sr.instr.MinQty)
		// Bump up if needed so qty*price meets exchange minimum notional value.
		if sr.instr.MinNotionalValue > 0 {
			if qf, _ := strconv.ParseFloat(rawQty, 64); qf > 0 {
				bumped := trader.EnsureMinNotional(qf, sr.instr.QtyStep, priceForQty, sr.instr.MinNotionalValue)
				if bumped != qf {
					rawQty = trader.FormatQty(bumped, sr.instr.QtyStep, sr.instr.MinQty)
				}
			}
		}
		qty := rawQty

		slotCopy := slot
		var levelID string
		if err := sr.runner.pool.QueryRow(ctx,
			`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
			sr.strategy.ID, cycleID, levelIdx, side, targetPrice, sizeUSDT, qty, slotCopy,
		).Scan(&levelID); err != nil {
			log.Printf("strategy %s: insert matrix level slot=%d: %v", sr.strategy.ID, slot, err)
			levelIdx++
			continue
		}
		sr.levels = append(sr.levels, GridLevel{
			ID:          levelID,
			LevelIdx:    levelIdx,
			Side:        side,
			TargetPrice: targetPrice,
			SizeUSDT:    sizeUSDT,
			Qty:         qty,
			Status:      LevelPending,
			Slot:        &slotCopy,
		})
		levelIdx++
	}

	for _, l := range sr.levels {
		virt := ""
		if sr.matrixIsVirtual(&l) {
			virt = " [virtual]"
		}
		sr.info(ctx, fmt.Sprintf("  %s %.4f qty=%s size=%.2f USDT%s",
			slotLabel(l.Slot), l.TargetPrice, l.Qty, l.SizeUSDT, virt))
	}
	sr.info(ctx, fmt.Sprintf("Matrix цикл %d запущен @ %.4f, уровней: %d (gridSize=%.2f USDT)",
		sr.cycle.CycleNum, price, len(sr.levels), sr.strategy.GridSizeUSDT))
	sr.clearManualAlert(ctx)

	// Place slot 0 (market entry) first. If virtual, trigger immediately — L0 is always
	// at the current price, so the "wait for price cross" condition is already met.
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot == nil {
			continue
		}
		slot := *l.Slot
		if slot == 0 {
			// If entry is signal-gated and the signal doesn't match yet, leave it Pending —
			// the ongoing matrixPriceTick loop re-evaluates it on every subsequent tick
			// (L0's TargetPrice==0 makes its price condition trivially always "crossed"). Skip
			// entirely rather than falling into the non-virtual placement branches below.
			// Never gates AdoptPositionData: that path absorbs a position that already exists
			// on the exchange — withholding it on a signal mismatch would leave a real
			// position untracked (no TP/SL), the exact class of bug UseSignal must not cause.
			if sr.strategy.AdoptPositionData == nil && sr.matrixLevelUseSignal(0) && !sr.currentSignalMatchesDirection() {
				continue
			}
			if sr.matrixIsVirtual(l) {
				sr.matrixTriggerVirtualLevel(ctx, l)
			} else if sr.strategy.AdoptPositionData != nil {
				// Adopt mode: an existing exchange position is absorbed — no market order placed.
				adopt := sr.strategy.AdoptPositionData
				fillPrice, _ := strconv.ParseFloat(adopt.EntryPrice, 64)
				if fillPrice <= 0 {
					fillPrice = price // fallback to current mark price
				}
				// Clear adopt flag in DB before calling handleMatrixLevelFill (prevents re-use on reload).
				if _, err := sr.runner.pool.Exec(ctx,
					`UPDATE strategies SET adopt_position_data=NULL, updated_at=NOW() WHERE id=$1`,
					sr.strategy.ID); err != nil {
					sr.errlog(ctx, fmt.Sprintf("Matrix L(0) adopt: не удалось сбросить adopt_position_data: %v", err))
				}
				sr.strategy.AdoptPositionData = nil
				sr.info(ctx, fmt.Sprintf("Matrix L(0): поглощение существующей позиции @ %.4f (qty=%s, adopt mode)",
					fillPrice, adopt.Size))
				sr.handleMatrixLevelFill(ctx, l.ID, fillPrice)
			} else {
				if err := sr.placeMatrixLevel(ctx, l, price); err != nil {
					sr.errlog(ctx, fmt.Sprintf("Ошибка выставления matrix entry %s: %v", slotLabel(l.Slot), err))
				}
			}
		}
	}
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot == nil {
			continue
		}
		slot := *l.Slot
		if slot == 0 {
			continue // already placed above
		}
		if sr.matrixIsVirtual(l) {
			continue // virtual levels are fired by the price monitor
		}
		if err := sr.placeMatrixLevel(ctx, l, price); err != nil {
			sr.errlog(ctx, fmt.Sprintf("Ошибка выставления matrix L(%d): %v", slot, err))
		}
	}

	// Seed lastMatrixPrice so handleMatrixLevelFill → matrixPriceTick fires
	// virtual levels immediately instead of waiting for the first price tick.
	sr.lastMatrixPrice = price

	go sr.launchMatrixPriceMonitor()
	return nil
}

// placeMatrixLevel places a single pending matrix level on the exchange.
// currentPrice is the mark price at the time of placement, used to decide order type.
// Must be called with sr.mu held.
func (sr *StrategyRunner) placeMatrixLevel(ctx context.Context, l *GridLevel, currentPrice float64) error {
	if sr.strategy.Status == StatusStopped || sr.runner.matrixEntriesPaused() {
		return nil
	}

	// Guard: only place if level is pending (prevent duplicate orders)
	if l.Status != LevelPending {
		return nil
	}

	// Virtual levels are handled by the price monitor.
	if sr.matrixIsVirtual(l) {
		return nil
	}

	// Risk gate — account-wide margin pause and per-symbol notional cap (see risk.go).
	// Only guards entry-ADDING orders (this function); TP/SL/reduce-only closes go
	// through matrixUpdateTP/matrixPlacePerLevelSL instead and are never blocked here.
	{
		priceForNotional := l.TargetPrice
		if priceForNotional == 0 {
			priceForNotional = currentPrice
		}
		var qtyFloat float64
		fmt.Sscanf(l.Qty, "%f", &qtyFloat)
		gatePositionIdx := positionIdxForOpen(sr.strategy.HedgeMode, l.Side)
		if allowed, reason := sr.runner.riskGate(sr.strategy.Symbol, gatePositionIdx, qtyFloat*priceForNotional); !allowed {
			if sr.riskBlockReason != reason {
				sr.warn(ctx, fmt.Sprintf("Matrix %s: вход заблокирован (%s)", slotLabel(l.Slot), reason))
			}
			sr.riskBlockReason = reason
			return nil
		} else if sr.riskBlockReason != "" {
			sr.info(ctx, fmt.Sprintf("Matrix %s: блокировка входа снята (%s)", slotLabel(l.Slot), sr.riskBlockReason))
			sr.riskBlockReason = ""
		}
	}

	linkID := fmt.Sprintf("SIS_STR-%s-%d-%d-%d", sr.strategy.ID[:8], sr.cycle.CycleNum, l.LevelIdx, sr.repriceGen)
	ref := orderRef{strategyID: sr.strategy.ID, levelID: l.ID, refType: "level"}

	orderTypeName, trigDir := matrixEntryOrderType(string(sr.strategy.Direction), l.TargetPrice, currentPrice)

	var req trader.OrderRequest
	switch orderTypeName {
	case "Market":
		req = trader.OrderRequest{
			Symbol:      sr.strategy.Symbol,
			Category:    sr.strategy.Category,
			Side:        l.Side,
			OrderType:   "Market",
			Qty:         l.Qty,
			PositionIdx: positionIdxForOpen(sr.strategy.HedgeMode, l.Side),
			OrderLinkId: linkID,
		}
	case "Limit":
		formattedPrice := trader.FormatPrice(l.TargetPrice, sr.instr.TickSize)
		req = trader.OrderRequest{
			Symbol:      sr.strategy.Symbol,
			Category:    sr.strategy.Category,
			Side:        l.Side,
			OrderType:   "Limit",
			Qty:         l.Qty,
			Price:       formattedPrice,
			TimeInForce: "GTC",
			PositionIdx: positionIdxForOpen(sr.strategy.HedgeMode, l.Side),
			OrderLinkId: linkID,
		}
	default: // StopMarket
		formattedPrice := trader.FormatPrice(l.TargetPrice, sr.instr.TickSize)
		req = trader.OrderRequest{
			Symbol:           sr.strategy.Symbol,
			Category:         sr.strategy.Category,
			Side:             l.Side,
			OrderType:        "Market",
			Qty:              l.Qty,
			TriggerPrice:     formattedPrice,
			TriggerDirection: trigDir,
			TriggerBy:        "LastPrice",
			OrderFilter:      "StopOrder",
			PositionIdx:      positionIdxForOpen(sr.strategy.HedgeMode, l.Side),
			OrderLinkId:      linkID,
		}
	}

	// Pre-register by linkID before placing so market order fills that arrive
	// before RegisterOrder(orderId) is called are not dropped.
	sr.runner.RegisterOrder(linkID, ref)

	entryPrice := l.TargetPrice
	if orderTypeName == "Market" || entryPrice <= 0 {
		entryPrice = currentPrice
	}
	result, err := sr.placeOrder(ctx, req)
	if err != nil {
		sr.runner.UnregisterOrder(linkID)
		if isDuplicateLinkId(err) {
			// Find index of this level in sr.levels for recoverDuplicateLevel.
			for idx := range sr.levels {
				if sr.levels[idx].ID == l.ID {
					sr.recoverDuplicateLevel(ctx, idx, linkID)
					break
				}
			}
			return nil
		}
		if sr.pauseMatrixEntriesOnBalanceError(ctx, err, req, entryPrice) {
			return nil
		}
		if isMinOrderValue(err) {
			// Stored qty is below exchange minimum notional (e.g. < 5 USDT) — likely due to
			// rounding at cycle creation before MinNotionalValue was checked.
			// Try bumping qty by one step and retrying once; if still too small, go virtual.
			priceForBump := l.TargetPrice
			if priceForBump <= 0 {
				priceForBump, _ = sr.runner.Exchange().GetMarkPrice(ctx, sr.strategy.Category, sr.strategy.Symbol)
			}
			qtyF, _ := strconv.ParseFloat(l.Qty, 64)
			bumped := trader.EnsureMinNotional(qtyF, sr.instr.QtyStep, priceForBump, sr.instr.MinNotionalValue)
			if bumped > qtyF && sr.instr.QtyStep > 0 {
				newQtyStr := trader.FormatQty(bumped, sr.instr.QtyStep, sr.instr.MinQty)
				sr.warn(ctx, fmt.Sprintf("Matrix %s: qty %s → %s (ниже минимального объёма, корректируем)", slotLabel(l.Slot), l.Qty, newQtyStr))
				l.Qty = newQtyStr
				req.Qty = newQtyStr
				sr.runner.pool.Exec(ctx, //nolint:errcheck
					`UPDATE strategy_levels SET qty=$1 WHERE id=$2`, newQtyStr, l.ID)
				sr.runner.RegisterOrder(linkID, ref)
				result, err = sr.placeOrder(ctx, req)
				if err == nil {
					// Retry succeeded — fall through to the success path below.
					goto placed
				}
				sr.runner.UnregisterOrder(linkID)
				if sr.pauseMatrixEntriesOnBalanceError(ctx, err, req, entryPrice) {
					return nil
				}
			}
			// Still failing or bump not possible — mark virtual.
			l.ForceVirtual = true
			sr.runner.pool.Exec(ctx, //nolint:errcheck
				`UPDATE strategy_levels SET force_virtual=true WHERE id=$1`, l.ID)
			sr.warn(ctx, fmt.Sprintf("Matrix %s: размер ордера ниже минимума биржи — переведён в виртуальный режим", slotLabel(l.Slot)))
			return nil
		}
		return err
	}
placed:

	roundedPrice := l.TargetPrice
	if l.TargetPrice > 0 {
		roundedPrice, _ = strconv.ParseFloat(trader.FormatPrice(l.TargetPrice, sr.instr.TickSize), 64)
		l.TargetPrice = roundedPrice
	}
	if _, err := sr.runner.pool.Exec(ctx,
		`UPDATE strategy_levels SET status='placed', exchange_order_id=$1, exchange_link_id=$2, placed_at=NOW(),
		 target_price=CASE WHEN $4::numeric > 0 THEN $4::numeric ELSE target_price END WHERE id=$3`,
		result.OrderId, linkID, l.ID, roundedPrice,
	); err != nil {
		sr.runner.UnregisterOrder(linkID)
		return err
	}
	l.Status = LevelPlaced
	l.ExchangeOrderID = result.OrderId
	l.ExchangeLinkID = linkID
	l.PlacedAt = time.Now()
	sr.runner.RegisterOrder(result.OrderId, ref)
	if l.TargetPrice == 0 {
		sr.info(ctx, fmt.Sprintf("Matrix %s %s MARKET (%.0f USDT)", slotLabel(l.Slot), l.Side, l.SizeUSDT))
	} else {
		qty, _ := strconv.ParseFloat(l.Qty, 64)
		sr.info(ctx, fmt.Sprintf("Matrix %s %s @ %.4f (%.0f USDT)", slotLabel(l.Slot), l.Side, l.TargetPrice, qty*l.TargetPrice))
	}
	return nil
}

// loadMatrixCycle loads an existing cycle when startMatrixCycle detects
// active levels already in DB (the guard path). It calls loadActiveCycle
// to read levels, restores waiting-slot state, applies retroactive stop-cond SLs,
// and re-launches the price monitor.
// Primary service-restart path goes through loadOrStart → resumeMatrixCycle (cycle.go).
// Must NOT be called with sr.mu held.
func (sr *StrategyRunner) loadMatrixCycle(ctx context.Context) error {
	if err := sr.loadActiveCycle(ctx); err != nil {
		return err
	}
	// Fetch mark price before taking lock — used for retroactive stop-cond check below.
	price, err := sr.runner.Exchange().GetMarkPrice(ctx, sr.strategy.Category, sr.strategy.Symbol)
	if err != nil {
		log.Printf("strategy %s: loadMatrixCycle: fetch price for stop-cond check: %v", sr.strategy.ID, err)
	}
	sr.mu.Lock()
	sr.restoreMatrixWaitingSlots()
	if price > 0 {
		sr.matrixApplyStopCondSLs(ctx, price)
	}
	sr.mu.Unlock()
	// Trigger virtual L0 immediately if it's still pending — the price-cross condition
	// is already satisfied for the entry slot, and the price monitor won't fire it
	// because currentPrice >= TargetPrice only holds at the moment of cycle start.
	sr.mu.Lock()
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot != nil && *l.Slot == 0 && l.Status == LevelPending && sr.matrixIsVirtual(l) {
			if sr.matrixLevelUseSignal(0) && !sr.currentSignalMatchesDirection() {
				break // leave Pending — matrixPriceTick's ongoing loop re-evaluates every tick
			}
			sr.matrixTriggerVirtualLevel(ctx, l)
			break
		}
	}
	sr.mu.Unlock()
	sr.launchMatrixPriceMonitor()
	return nil
}

// matrixStopCondThreshold computes the price level that must be crossed to
// trigger a stop-condition SL replacement. condPct is always positive (absolute value).
func matrixStopCondThreshold(dir Direction, fillPrice, condPct float64) float64 {
	if dir == DirectionLong {
		return fillPrice * (1 + condPct/100)
	}
	return fillPrice * (1 - condPct/100)
}

// matrixStopReplaceTrigger computes the new SL trigger price after stop-condition fires.
func matrixStopReplaceTrigger(dir Direction, fillPrice, replacePct float64) float64 {
	if dir == DirectionLong {
		return fillPrice * (1 + replacePct/100)
	}
	return fillPrice * (1 - replacePct/100)
}

// launchMatrixPriceMonitor starts a goroutine that feeds real-time mark prices
// from TickerHub into matrixPriceTick. Falls back to 5-second REST polling if
// the signal engine is unavailable. Must be called WITHOUT sr.mu held.
func (sr *StrategyRunner) launchMatrixPriceMonitor() {
	sr.mu.Lock()
	if sr.matrixMonitorStop != nil {
		sr.matrixMonitorStop()
	}
	sr.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	sr.mu.Lock()
	sr.matrixMonitorStop = cancel
	stratID := sr.strategy.ID
	symbol := sr.strategy.Symbol
	se := sr.runner.signalEngine
	sr.mu.Unlock()

	if se == nil {
		go sr.runMatrixPriceMonitorPolling(ctx, cancel, stratID, symbol)
		return
	}

	// Buffered channel holds the latest price; old values are overwritten.
	priceCh := make(chan float64, 1)

	go func() {
		// TODO(plan #4): "bybit" is hardcoded until AccountRunner threads the
		// account's real exchange through — see the identical note in cycle.go.
		unsub := se.PriceHub().Subscribe("bybit", symbol, func(markPrice float64) {
			// Non-blocking: drain stale price, insert latest.
			select {
			case <-priceCh:
			default:
			}
			select {
			case priceCh <- markPrice:
			default:
			}
		})
		defer cancel()
		defer unsub()
		for {
			select {
			case <-ctx.Done():
				return
			case price := <-priceCh:
				sr.mu.Lock()
				hasCycle := sr.cycle != nil
				sr.mu.Unlock()
				if !hasCycle {
					return
				}
				sr.submit(func(taskCtx context.Context) {
					sr.mu.Lock()
					defer sr.mu.Unlock()
					sr.matrixPriceTick(taskCtx, price)
				})
			}
		}
	}()
}

// runMatrixPriceMonitorPolling is the REST fallback when signalEngine is nil.
func (sr *StrategyRunner) runMatrixPriceMonitorPolling(ctx context.Context, cancel context.CancelFunc, stratID, symbol string) {
	defer cancel()
	sr.mu.Lock()
	ex := sr.runner.Exchange()
	category := sr.strategy.Category
	sr.mu.Unlock()

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sr.mu.Lock()
			hasCycle := sr.cycle != nil
			sr.mu.Unlock()
			if !hasCycle {
				return
			}
			price, err := ex.GetMarkPrice(ctx, category, symbol)
			if err != nil {
				log.Printf("strategy %s: matrix price monitor: %v", stratID, err)
				continue
			}
			sr.submit(func(taskCtx context.Context) {
				sr.mu.Lock()
				defer sr.mu.Unlock()
				sr.matrixPriceTick(taskCtx, price)
			})
		}
	}
}

// matrixApplyStopCondSLs checks all filled levels and places a replacement SL for any
// level whose stop_cond threshold has been crossed at currentPrice.
// Mirrors section 3 of matrixPriceTick and is also called once at startup in loadMatrixCycle
// to handle levels whose threshold was crossed while the server was down.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixApplyStopCondSLs(ctx context.Context, currentPrice float64) {
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelFilled || l.SLReplaced || l.Slot == nil {
			continue
		}
		_, _, stopCondPct, stopReplacePct := sr.matrixLevelConfig(*l.Slot)
		if stopCondPct == nil || stopReplacePct == nil {
			continue
		}
		condPct := math.Abs(*stopCondPct)
		threshold := matrixStopCondThreshold(sr.strategy.Direction, l.FilledPrice, condPct)
		var condMet bool
		if sr.strategy.Direction == DirectionLong {
			condMet = currentPrice >= threshold
		} else {
			condMet = currentPrice <= threshold
		}
		if !condMet {
			continue
		}
		// Replace SL
		newTrigger := matrixStopReplaceTrigger(sr.strategy.Direction, l.FilledPrice, *stopReplacePct)
		if l.SLOrderID != "" {
			old := l.SLOrderID
			sr.runner.UnregisterOrder(old)
			l.SLOrderID = ""
			sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{ //nolint:errcheck
				Symbol:      sr.strategy.Symbol,
				Category:    sr.strategy.Category,
				OrderId:     old,
				OrderFilter: "StopOrder",
			})
		}

		var slSide string
		if sr.strategy.Direction == DirectionLong {
			slSide = "Sell"
		} else {
			slSide = "Buy"
		}
		// Unlike matrixPlacePerLevelSL's fixed-direction protective stop (placed right at
		// fill, always on the adverse side of a price that hasn't moved yet), newTrigger
		// here trails BEHIND price on the FAVORABLE side — that's the whole point of a
		// stop-cond replace: it only fires once price has already moved stopCondPct in our
		// favor, and stopReplacePct is normally smaller than stopCondPct, so newTrigger
		// ends up on the side price is retreating FROM, not the side it's heading TO. A
		// direction fixed by strategy.Direction alone (as if this were a plain protective
		// stop) gets this backwards and Bybit rejects it outright. Found live (2026-09-16,
		// ICXUSDT): every stop-cond SL replace for a short failed with
		// retCode=110092 "expect Rising, but trigger_price <= current" — trigDir=1 was sent
		// for a newTrigger that had already fallen below currentPrice.
		trigDir := 2 // Falling: price must drop to reach newTrigger
		if newTrigger > currentPrice {
			trigDir = 1 // Rising: price must climb to reach newTrigger
		}
		sr.matrixSLSeq++
		linkID := fmt.Sprintf("SIS_STR-%s-msl-%s-%d",
			sr.strategy.ID[:8], matrixSlotLinkStr(l), sr.matrixSLSeq)
		qty, _ := strconv.ParseFloat(l.Qty, 64)
		fmtQty := trader.FormatQty(qty, sr.instr.QtyStep, sr.instr.MinQty)
		if fmtQty == "0" || fmtQty == "" {
			sr.warn(ctx, fmt.Sprintf("matrixApplyStopCondSLs: stop-cond SL replace L%d: qty rounds to zero, skipping", l.LevelIdx))
			continue
		}
		ref := orderRef{strategyID: sr.strategy.ID, levelID: l.ID, refType: "matrix_sl"}
		sr.runner.RegisterOrder(linkID, ref)

		result, err := sr.placeOrder(ctx, trader.OrderRequest{
			Symbol:           sr.strategy.Symbol,
			Category:         sr.strategy.Category,
			Side:             slSide,
			OrderType:        "Market",
			Qty:              fmtQty,
			TriggerPrice:     trader.FormatPrice(newTrigger, sr.instr.TickSize),
			TriggerBy:        "LastPrice",
			TriggerDirection: trigDir,
			OrderFilter:      "StopOrder",
			ReduceOnly:       !sr.strategy.HedgeMode,
			PositionIdx:      positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction),
			OrderLinkId:      linkID,
		})
		if err != nil {
			sr.runner.UnregisterOrder(linkID)
			sr.errlog(ctx, fmt.Sprintf("Matrix stop-cond SL replace %s: %v", slotLabel(l.Slot), err))
			continue
		}
		l.SLOrderID = result.OrderId
		l.SLLinkID = linkID
		l.SLPrice = newTrigger
		l.SLReplaced = true
		sr.runner.RegisterOrder(result.OrderId, ref)
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET sl_order_id=$1, sl_link_id=$2, sl_price=$3, sl_replaced=true WHERE id=$4`,
			result.OrderId, linkID, newTrigger, l.ID,
		)
		sr.info(ctx, fmt.Sprintf("Matrix SL %s переставлен → %.4f (stop cond сработал)", slotLabel(l.Slot), newTrigger))
	}
}

// matrixCancelSignalLostLevels cancels the resting order of any signal-gated matrix level
// (MatrixLevel.UseSignal / MatrixEntryLevel.UseSignal) whose signal no longer matches the
// strategy's direction, reverting it to Pending (order id cleared) so it silently re-places
// automatically once the signal returns and the price condition still holds — the matrix
// counterpart of gridCancelSignalLostLevels (see its doc comment for the full rationale).
// Filled levels are never touched — only Placed-but-unfilled ones. Runs for both relative
// and absolute matrix modes (called unconditionally at the top of matrixPriceTick), same as
// the existing stop-cond/missing-SL passes below it. Must be called with sr.mu held.
func (sr *StrategyRunner) matrixCancelSignalLostLevels(ctx context.Context) {
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelPlaced || l.ExchangeOrderID == "" || l.Slot == nil {
			continue
		}
		if !sr.matrixLevelUseSignal(*l.Slot) {
			continue
		}
		if sr.currentSignalMatchesDirection() {
			continue
		}
		orderID := l.ExchangeOrderID
		if err := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
			Symbol: sr.strategy.Symbol, Category: sr.strategy.Category, OrderId: orderID,
		}); err != nil && !isOrderGone(err) {
			sr.warn(ctx, fmt.Sprintf("matrixCancelSignalLostLevels: отмена %s: %v", slotLabel(l.Slot), err))
			continue
		}
		sr.runner.UnregisterOrder(orderID)
		l.Status = LevelPending
		l.ExchangeOrderID = ""
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET status='pending', exchange_order_id=NULL WHERE id=$1`, l.ID)
		sr.info(ctx, fmt.Sprintf("%s: сигнал больше не совпадает — ордер отменён, уровень снова ожидает", slotLabel(l.Slot)))
	}
}

// matrixPriceTick is called on each mark price update from TickerHub or the REST fallback poll.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixPriceTick(ctx context.Context, currentPrice float64) {
	if sr.cycle == nil {
		return
	}
	sr.lastMatrixPrice = currentPrice
	sr.matrixCancelSignalLostLevels(ctx)

	// Relative-slots mode: progressive expansion replaces the absolute waiting/virtual
	// logic in steps 1-2 below. See matrixRelativeExpand and the design doc. Expand both
	// sides: the direction's accumulation side (exchange orders by default, or virtual
	// per level config) and the opposite/counter side (always virtual — see
	// matrixIsVirtual — since a resting exchange order can't represent "add more
	// against-direction exposure" in a placeable way).
	//
	// Steps 3-4 (stop-cond SL replace, missing-SL retry) are NOT specific to absolute
	// mode and must still run here — they used to be skipped entirely for relative-slots
	// strategies via an early return, so a level's stop-cond SL was only ever evaluated
	// once, at cycle load (loadMatrixCycle), and never again for the lifetime of the
	// running process. Any level that filled after that point (the normal case for
	// relative-slots, since expansion happens live) could go permanently unprotected.
	// Regression for the MAGMAUSDT live incident (2026-07-15): L2 filled but never got
	// its stop-cond SL because the process wasn't restarted after the fill.
	if sr.strategy.RelativeSlots {
		accumSide := matrixAccumSide(sr.strategy.Direction)
		counterSide := "below"
		if accumSide == "below" {
			counterSide = "above"
		}
		sr.matrixRelativeExpand(ctx, accumSide, currentPrice)
		sr.matrixRelativeExpand(ctx, counterSide, currentPrice)
	} else {
		// 1. Check waiting slots for re-entry
		if len(sr.matrixWaitingSlots) > 0 {
			sr.matrixCheckWaitingReentry(ctx, currentPrice)
		}

		// 2. Trigger virtual levels whose target price has been crossed.
		// Crossing condition is slot-based:
		//   slot < 0 (below levels): fire when price drops to/past target
		//   slot >= 0 (entry or above): fire when price rises to/past target
		// For entry (slot=0, targetPrice=0) the condition is always true.
		for i := range sr.levels {
			l := &sr.levels[i]
			if l.Status != LevelPending || l.ExchangeOrderID != "" {
				continue
			}
			if !sr.matrixIsVirtual(l) {
				continue
			}
			var crossed bool
			if l.TargetPrice == 0 {
				crossed = true
			} else if sr.strategy.Direction == DirectionShort {
				// Short: positive slots land below entry (price must drop), negative above (price must rise).
				if l.Slot != nil && *l.Slot > 0 {
					crossed = currentPrice <= l.TargetPrice
				} else {
					crossed = currentPrice >= l.TargetPrice
				}
			} else if l.Slot != nil && *l.Slot < 0 {
				crossed = currentPrice <= l.TargetPrice
			} else {
				crossed = currentPrice >= l.TargetPrice
			}
			if crossed {
				// ProtectedBuild: don't trigger next virtual level until previous slot has stop confirmed
				if sr.strategy.ProtectedBuild && l.Slot != nil && *l.Slot > 0 {
					prevSlot := *l.Slot - 1
					if prevSlot > 0 && !sr.matrixSlotCovered(prevSlot) {
						continue // previous slot not yet covered by a stop
					}
				}
				if l.Slot != nil && sr.matrixLevelUseSignal(*l.Slot) && !sr.currentSignalMatchesDirection() {
					continue
				}
				sr.matrixTriggerVirtualLevel(ctx, l)
			}
		}
	}

	// 3. Check stop conditions for filled levels
	sr.matrixApplyStopCondSLs(ctx, currentPrice)

	// 4. Retry placing per-level SL for filled levels where SL is missing.
	// Handles cases where SL placement failed at fill time: zero fill price (race with
	// position creation) or Bybit rejection. Retries only when price is at or past the
	// fill level and the trigger would not fire immediately.
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelFilled || l.SLOrderID != "" || l.Slot == nil {
			continue
		}
		if *l.Slot < 0 {
			continue // negative slots don't use per-level SL
		}
		_, stopPct, _, _ := sr.matrixLevelConfig(*l.Slot)
		if stopPct == nil {
			continue
		}
		// Use fill price if available; fall back to current price (e.g. L0 market fill with AvgPrice=0).
		priceRef := l.FilledPrice
		if priceRef <= 0 {
			priceRef = currentPrice
		}
		trigger := matrixSLTrigger(sr.strategy.Direction, priceRef, *stopPct)
		// Skip if current price would immediately fire the stop.
		if sr.strategy.Direction == DirectionShort && currentPrice >= trigger {
			continue
		}
		if sr.strategy.Direction == DirectionLong && currentPrice <= trigger {
			continue
		}
		// For levels with a known fill price: only retry once price returns to the fill level.
		if l.FilledPrice > 0 {
			if sr.strategy.Direction == DirectionShort && currentPrice < l.FilledPrice {
				continue
			}
			if sr.strategy.Direction == DirectionLong && currentPrice > l.FilledPrice {
				continue
			}
		}
		sr.warn(ctx, fmt.Sprintf("Matrix L%d: SL не выставлен — повторная попытка (ref=%.4f)", l.LevelIdx, priceRef))
		sr.matrixPlacePerLevelSL(ctx, l, priceRef, *stopPct)
	}
}

// matrixTriggerVirtualLevel fires a virtual level by placing a market order.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixTriggerVirtualLevel(ctx context.Context, l *GridLevel) {
	if sr.runner.matrixEntriesPaused() {
		return
	}
	linkID := fmt.Sprintf("SIS_STR-%s-%d-%d-v%d",
		sr.strategy.ID[:8], sr.cycle.CycleNum, l.LevelIdx, sr.repriceGen)
	ref := orderRef{strategyID: sr.strategy.ID, levelID: l.ID, refType: "level"}
	sr.runner.RegisterOrder(linkID, ref)

	req := trader.OrderRequest{
		Symbol:      sr.strategy.Symbol,
		Category:    sr.strategy.Category,
		Side:        l.Side,
		OrderType:   "Market",
		Qty:         l.Qty,
		PositionIdx: positionIdxForOpen(sr.strategy.HedgeMode, l.Side),
		OrderLinkId: linkID,
	}
	result, err := sr.placeOrder(ctx, req)
	if err != nil {
		sr.runner.UnregisterOrder(linkID)
		price := sr.lastMatrixPrice
		if price <= 0 {
			price = l.TargetPrice
		}
		if price <= 0 {
			price = sr.cycle.StartPrice
		}
		if sr.pauseMatrixEntriesOnBalanceError(ctx, err, req, price) {
			return
		}
		if isMinOrderValue(err) {
			sr.warn(ctx, fmt.Sprintf("Matrix virtual %s: объём ордера слишком мал (qty=%s) — слот пропущен", slotLabel(l.Slot), l.Qty))
			l.Status = LevelCancelled
		} else {
			sr.errlog(ctx, fmt.Sprintf("Matrix virtual %s: %v", slotLabel(l.Slot), err))
		}
		return
	}
	sr.markLevelPlaced(ctx, l, result.OrderId, linkID)
	sr.runner.RegisterOrder(result.OrderId, ref)
	sr.info(ctx, fmt.Sprintf("Matrix virtual %s запущен @ market", slotLabel(l.Slot)))
}

// markLevelPlaced records that a level's order was successfully placed on the exchange —
// both in the in-memory GridLevel (read immediately within the same tick) and in
// strategy_levels (placed_at is used for order-timing/interference-detection diagnostics,
// see cycle.go's "ИНТЕРФЕРЕНЦИЯ" check). Shared by the two market-order virtual-placement
// paths (matrixTriggerVirtualLevel here and matrixPlaceRelativeVirtualOrder in
// matrix_relative_engine.go) — both used to update only the in-memory struct and never
// wrote placed_at to the DB, unlike placeMatrixLevel's resting-limit-order path, leaving
// placed_at permanently NULL for every virtual (market-triggered) matrix level.
// Must be called with sr.mu held (same requirement as its callers).
func (sr *StrategyRunner) markLevelPlaced(ctx context.Context, l *GridLevel, orderID, linkID string) {
	l.Status = LevelPlaced
	l.ExchangeOrderID = orderID
	l.ExchangeLinkID = linkID
	l.PlacedAt = time.Now()
	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_levels SET status='placed', exchange_order_id=$1, exchange_link_id=$2, placed_at=NOW() WHERE id=$3`,
		orderID, linkID, l.ID)
}

// matrixReplaceSlots re-places levels for any slot that has no active (pending/placed/filled) row.
// Called after safe zone clears. Must be called with sr.mu held.
func (sr *StrategyRunner) matrixReplaceSlots(ctx context.Context, currentPrice float64) {
	defer sr.setOp("matrix-replace-slots")()
	sr.info(ctx, fmt.Sprintf("[SZ RE-ENTRY] matrixReplaceSlots: price=%.4f startPrice=%.4f — пересоздаём все слоты",
		currentPrice, sr.cycle.StartPrice))

	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	prices := calculateMatrixPrices(sr.cycle.StartPrice, above, below, sr.strategy.Direction)

	// Collect all slots in the config
	slots := []int{0}
	for i := range above {
		slots = append(slots, i+1)
	}
	for i := range below {
		slots = append(slots, -(i + 1))
	}

	// Find which slots have no active level
	activeSlots := map[int]bool{}
	for _, l := range sr.levels {
		if l.Slot == nil {
			continue
		}
		switch l.Status {
		case LevelPending, LevelPlaced, LevelFilled:
			activeSlots[*l.Slot] = true
		}
	}

	side := matrixLevelSide(sr.strategy.Direction)

	// Use a monotonically increasing counter starting from max(existing levelIdx)+1.
	// Do NOT recompute from len(sr.levels) inside the loop — each delete+insert keeps
	// len stable, so naive recompute gives the same index for every replaced slot,
	// causing "110072: OrderLinkedID duplicate" errors on the exchange.
	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}
	nextLevelIdx++ // first free index

	for _, slot := range slots {
		if activeSlots[slot] {
			continue
		}
		targetPrice, ok := prices[slot]
		if !ok {
			continue
		}
		var sizeUSDT float64
		if slot == 0 {
			if sr.strategy.MatrixEntryLevel == nil {
				continue
			}
			sizeUSDT = sr.strategy.MatrixEntryLevel.SizePct / 100 * sr.effectiveDeposit(currentPrice)
		} else if slot > 0 {
			idx := slot - 1
			if idx >= len(above) {
				continue
			}
			sizeUSDT = above[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
		} else {
			idx := -slot - 1
			if idx >= len(below) {
				continue
			}
			sizeUSDT = below[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
		}
		priceForQty := targetPrice
		if priceForQty == 0 {
			priceForQty = currentPrice
		}
		rawQty := trader.FormatQty(sizeUSDT/priceForQty, sr.instr.QtyStep, sr.instr.MinQty)
		// Bump up if needed so qty*price meets exchange minimum notional value.
		if sr.instr.MinNotionalValue > 0 {
			if qf, _ := strconv.ParseFloat(rawQty, 64); qf > 0 {
				bumped := trader.EnsureMinNotional(qf, sr.instr.QtyStep, priceForQty, sr.instr.MinNotionalValue)
				if bumped != qf {
					rawQty = trader.FormatQty(bumped, sr.instr.QtyStep, sr.instr.MinQty)
				}
			}
		}
		qty := rawQty

		// Leave any sl_closed rows for this slot in place — they serve as a historical
		// record and are needed by the frontend to resolve level_idx → slot for old fills.
		// The activeSlots check above already skips sl_closed rows, so a new pending row
		// will be inserted alongside the old sl_closed one without conflict.

		levelIdx := nextLevelIdx
		s := slot
		var levelID string
		if err := sr.runner.pool.QueryRow(ctx,
			`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
			sr.strategy.ID, sr.cycle.ID, levelIdx, side, targetPrice, sizeUSDT, qty, slot,
		).Scan(&levelID); err != nil {
			log.Printf("strategy %s: matrix re-entry slot %d insert: %v", sr.strategy.ID, slot, err)
			continue
		}
		newLevel := GridLevel{
			ID: levelID, LevelIdx: levelIdx, Side: side,
			TargetPrice: targetPrice, SizeUSDT: sizeUSDT, Qty: qty,
			Status: LevelPending, Slot: &s,
		}
		sr.levels = append(sr.levels, newLevel)
		placed := &sr.levels[len(sr.levels)-1]
		if slot == 0 && sr.matrixIsVirtual(placed) {
			// L0 virtual re-entry: trigger immediately (already at or near start price)
			sr.matrixTriggerVirtualLevel(ctx, placed)
		} else if err := sr.placeMatrixLevel(ctx, placed, currentPrice); err != nil {
			sr.errlog(ctx, fmt.Sprintf("Matrix re-entry slot %d: %v", slot, err))
		} else {
			orderType := "limit"
			if placed.ExchangeOrderID == "" {
				orderType = "virtual"
			}
			sr.info(ctx, fmt.Sprintf("[SZ RE-ENTRY] L%d: %s %s qty=%s @ %.4f (цена_рынка=%.4f)",
				slot, side, orderType, qty, targetPrice, currentPrice))
		}
		nextLevelIdx++
	}
}

// resumeMatrixAfterSignal re-places all pending/cancelled matrix levels after the signal
// resumes (mirror of resumeGridAfterSignal for DCA strategies).
// Must be called with startMu held and WITHOUT sr.mu held.
func (sr *StrategyRunner) resumeMatrixAfterSignal(ctx context.Context) {
	sr.resetCancelledLevels(ctx)

	price, err := sr.runner.Exchange().GetMarkPrice(ctx, sr.strategy.Category, sr.strategy.Symbol)
	if err != nil {
		log.Printf("strategy %s: resumeMatrixAfterSignal: fetch price: %v", sr.strategy.ID, err)
		return
	}

	sr.mu.Lock()
	defer sr.mu.Unlock()
	for i := range sr.levels {
		if sr.levels[i].Status == LevelPending {
			if err := sr.placeMatrixLevel(ctx, &sr.levels[i], price); err != nil {
				sr.errlog(ctx, fmt.Sprintf("resumeMatrixAfterSignal L%d: %v", sr.levels[i].LevelIdx, err))
			}
		}
	}
}

// matrixSLTrigger computes the per-level SL trigger price.
// stopPct is expected negative (e.g. -2.0 means 2% adverse from fill).
// matrixSlotLinkStr encodes a slot number for use inside a linkId segment.
// Negative slots use "n{abs}" to avoid a bare "-" that would split the linkId.
// Positive slots (including 0) are formatted as plain digits.
func matrixSlotLinkStr(l *GridLevel) string {
	if l.Slot == nil {
		return fmt.Sprintf("%d", l.LevelIdx) // fallback: should not happen
	}
	s := *l.Slot
	if s < 0 {
		return fmt.Sprintf("n%d", -s)
	}
	return fmt.Sprintf("%d", s)
}

func matrixSLTrigger(dir Direction, fillPrice, stopPct float64) float64 {
	if dir == DirectionLong {
		return fillPrice * (1 + stopPct/100) // stopPct < 0 → trigger below fill
	}
	return fillPrice * (1 - stopPct/100) // stopPct < 0 → trigger above fill
}

// matrixTPIsAdverse reports whether markPrice is still on the adverse side of ТВХ
// (avgEntryPrice) for the given direction: long → price below ТВХ; short → price above.
//
// matrixUpdateTP uses this to decide both which extreme fill governs the single exit
// order (matrixLatestActiveFill when adverse, matrixMostFavorableFill when not) and how
// that order is placed: adverse → plain take-profit LIMIT order, since price hasn't
// reached the target yet and can only fill by genuinely trading to it. Not adverse (price
// already ran past ТВХ in the position's favor, e.g. after pyramiding into L(1)-L(4)) →
// reduce-only STOP order instead — a limit order at ТВХ±% can end up behind current
// price at this point and a reduce-only limit behind market fills instantly, while a stop
// with the matching trigger direction only fires if price actually falls/rises back to
// it, so it's safe regardless of how far price already ran.
func matrixTPIsAdverse(dir Direction, markPrice, avgEntryPrice float64) bool {
	if dir == DirectionShort {
		return markPrice > avgEntryPrice
	}
	return markPrice < avgEntryPrice
}

// matrixTPCrossed reports whether the market has already reached/passed tpPrice itself —
// used by matrixUpdateTP to decide LIMIT vs reduce-only STOP. This is deliberately NOT the
// same check as matrixTPIsAdverse (which only compares against ТВХ/avgEntryPrice): price can
// sit in the gap between ТВХ and tpPrice — already past entry into profit, but short of the
// TP target — where a LIMIT order is still safe and correct. Using matrixTPIsAdverse there
// instead would force the STOP branch with a trigger price on the wrong side of current
// price, which Bybit rejects every tick (110092: "expect Rising/Falling, but
// trigger_price <=/>= current") until price happens to cross one boundary or the other —
// this left a matrix short cycle with zero working TP/SL for 2.5 days in production.
func matrixTPCrossed(dir Direction, markPrice, tpPrice float64) bool {
	if dir == DirectionLong {
		return markPrice >= tpPrice
	}
	return markPrice <= tpPrice
}

// handleMatrixLevelFill is the matrix-specific handler called when a level fill event arrives
// for a strategy_type="matrix" strategy.
// Must be called with sr.mu held.
func (sr *StrategyRunner) handleMatrixLevelFill(ctx context.Context, levelID string, filledPrice float64) {
	// Idempotency guard
	for _, l := range sr.levels {
		if l.ID == levelID && l.Status == LevelFilled {
			return
		}
	}

	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_levels SET status='filled', filled_price=$1, filled_at=NOW() WHERE id=$2`,
		filledPrice, levelID,
	)
	var filled *GridLevel
	for i := range sr.levels {
		if sr.levels[i].ID == levelID {
			sr.runner.UnregisterOrder(sr.levels[i].ExchangeOrderID)
			sr.levels[i].Status = LevelFilled
			sr.levels[i].FilledPrice = filledPrice
			filled = &sr.levels[i]
			sr.info(ctx, fmt.Sprintf("Matrix %s %s @ %.4f исполнен",
				slotLabel(sr.levels[i].Slot), sr.levels[i].Side, filledPrice))
			break
		}
	}
	if filled == nil {
		return
	}

	// Record fill time/qty for stale-position-snapshot detection in handlePartialPositionChange.
	// When a level fills and ADDS to the position (all matrix entries do this), Bybit may fire
	// a position WS snapshot that still reflects the pre-fill size — causing false "partial close" alerts.
	if qty, _ := strconv.ParseFloat(filled.Qty, 64); qty > 0 {
		sr.lastLevelFillTime = time.Now()
		sr.lastLevelFillQty = qty
	}

	// Place per-level SL if configured for this slot
	if filled.Slot != nil {
		_, stopPct, _, _ := sr.matrixLevelConfig(*filled.Slot)
		if stopPct != nil {
			sr.matrixPlacePerLevelSL(ctx, filled, filledPrice, *stopPct)
		}
	}

	// Update global TP based on latest active fill
	sr.matrixUpdateTP(ctx)

	// Re-run price check so that any pending virtual levels whose target was already
	// crossed (but whose tick was dropped during fill processing) are triggered now.
	if sr.lastMatrixPrice > 0 {
		sr.matrixPriceTick(ctx, sr.lastMatrixPrice)
	}
}

// matrixPlacePerLevelSL places a reduce-only stop-market SL for one filled level.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixPlacePerLevelSL(ctx context.Context, l *GridLevel, fillPrice, stopPct float64) {
	// Negative slots (L-1, L-2…) are averaging positions for managed hedge — no per-level SL.
	if l.Slot != nil && *l.Slot < 0 {
		return
	}
	// SL suppressed by active hedge — do not place/re-place per-level SL.
	if sr.strategy.HedgeSlSuppressed {
		return
	}
	if sr.strategy.MaxStopActive > 0 {
		active := 0
		for _, lv := range sr.levels {
			if lv.SLOrderID != "" {
				active++
			}
		}
		if active >= sr.strategy.MaxStopActive {
			sr.warn(ctx, fmt.Sprintf("Matrix per-level SL для L%d: лимит %d условных стопов на бирже достигнут — отложено",
				l.LevelIdx, sr.strategy.MaxStopActive))
			return
		}
	}
	trigger := matrixSLTrigger(sr.strategy.Direction, fillPrice, stopPct)

	var slSide string
	var trigDir int
	if sr.strategy.Direction == DirectionLong {
		slSide, trigDir = "Sell", 2 // fires when price falls to/below trigger
	} else {
		slSide, trigDir = "Buy", 1 // fires when price rises to/above trigger
	}

	sr.matrixSLSeq++
	linkID := fmt.Sprintf("SIS_STR-%s-msl-%s-%d",
		sr.strategy.ID[:8], matrixSlotLinkStr(l), sr.matrixSLSeq)

	qty, _ := strconv.ParseFloat(l.Qty, 64)
	fmtQty := trader.FormatQty(qty, sr.instr.QtyStep, sr.instr.MinQty)
	if fmtQty == "0" || fmtQty == "" {
		sr.warn(ctx, fmt.Sprintf("matrixPlacePerLevelSL: qty rounds to zero for L%d", l.LevelIdx))
		return
	}

	ref := orderRef{strategyID: sr.strategy.ID, levelID: l.ID, refType: "matrix_sl"}
	sr.runner.RegisterOrder(linkID, ref)

	result, err := sr.placeOrder(ctx, trader.OrderRequest{
		Symbol:           sr.strategy.Symbol,
		Category:         sr.strategy.Category,
		Side:             slSide,
		OrderType:        "Market",
		Qty:              fmtQty,
		TriggerPrice:     trader.FormatPrice(trigger, sr.instr.TickSize),
		TriggerBy:        "LastPrice",
		TriggerDirection: trigDir,
		OrderFilter:      "StopOrder",
		ReduceOnly:       !sr.strategy.HedgeMode,
		PositionIdx:      positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction),
		OrderLinkId:      linkID,
	})
	if err != nil {
		sr.runner.UnregisterOrder(linkID)
		sr.errlog(ctx, fmt.Sprintf("Matrix per-level SL для %s: trigger=%.4f fillRef=%.4f qty=%s err=%v",
			slotLabel(l.Slot), trigger, fillPrice, fmtQty, err))
		return
	}

	l.SLOrderID = result.OrderId
	l.SLLinkID = linkID
	l.SLPrice = trigger
	sr.runner.RegisterOrder(result.OrderId, ref)
	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_levels SET sl_order_id=$1, sl_link_id=$2, sl_price=$3 WHERE id=$4`,
		result.OrderId, linkID, trigger, l.ID,
	)
	sr.info(ctx, fmt.Sprintf("Matrix SL для %s @ %.4f выставлен", slotLabel(l.Slot), trigger))
}

// matrixNeedsTPRestore reports whether a matrix cycle should have matrixUpdateTP
// invoked to (re)place a missing TP: there is an open position (a filled level, or —
// from reconcile.go's caller — a positive exchange qty) but no tp_order_id tracked,
// and no active hedge is intentionally suppressing TP for this leg.
// Shared by resumeMatrixCycle (process restart/reconnect) and reconcile.go's block 7b
// (periodic self-heal) — the two places that must catch a TP placement that silently
// no-op'd or was lost, since matrix (unlike grid) has no built-in retry on the next tick.
func matrixNeedsTPRestore(tpOrderID string, hasPosition bool, hedgeTpSuppressed bool) bool {
	return tpOrderID == "" && hasPosition && !hedgeTpSuppressed
}

// matrixUpdateTP cancels the existing global TP and places a new one based on the
// latest active filled level's fill_price and that level's tp_pct config.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixUpdateTP(ctx context.Context) {
	defer sr.setOp("matrix-update-tp")()
	if sr.instr.QtyStep == 0 {
		// A brand-new runner (e.g. just created by the matrix repair path) may not have
		// its instrument cache populated yet when the first level fill arrives — try to
		// load it now instead of silently giving up, same as grid's updateTP already does.
		if instr, err := sr.runner.exchange.GetInstrumentInfo(ctx, sr.strategy.Category, sr.strategy.Symbol); err == nil {
			sr.instr = instr
			sr.instrFetchedAt = time.Now()
		}
	}
	if sr.instr.QtyStep == 0 {
		sr.warn(ctx, "matrixUpdateTP: инструмент не загружен (QtyStep=0) — TP не выставлен, повтор при следующем событии")
		return
	}
	// TP suppressed by active hedge — do not place/re-place TP.
	if sr.strategy.HedgeTpSuppressed {
		sr.info(ctx, "matrixUpdateTP: TP подавлен хеджем (HedgeTpSuppressed=true) — не выставляю")
		return
	}
	// TP/SL считается от средневзвешенной цены входа (ТВХ), чтобы гарантировать
	// закрытие в плюс вне зависимости от глубины DCA.
	// Используем ТВХ с биржи (pos.EntryPrice), а не расчётный avgEntry(),
	// чтобы корректно учесть проскальзывание маркет-ордеров.
	avgEntryPrice, computedQty := sr.avgEntry()
	if avgEntryPrice == 0 {
		sr.warn(ctx, "matrixUpdateTP: расчётная ТВХ = 0 (нет заполненных уровней с FilledPrice) — TP не выставлен, повтор при следующем событии")
		return
	}
	// Anchor to the exchange's real average entry (source of truth). Prefers the WS
	// cache, else fetches from the exchange; the computed VWAP is only the last resort —
	// trusting it while cold once closed a MIRAUSDT short at a loss.
	{
		wantIdx := positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction)
		avgEntryPrice = sr.resolveExchangeAvgEntry(ctx, wantIdx, avgEntryPrice, computedQty)
	}

	// Which side of ТВХ mark price currently sits on decides which extreme fill governs
	// the exit order, and how it's placed on the exchange:
	//   - price still on the adverse side of ТВХ (long: below; short: above) → same as
	//     before, governed by the level furthest AGAINST the position, placed as a plain
	//     take-profit LIMIT order (price hasn't reached the target yet, so it can only
	//     fill by genuinely trading up/down to it).
	//   - price has crossed to the favorable side of ТВХ → governed by the level furthest
	//     IN FAVOR of the position (matrixMostFavorableFill) instead, placed as a
	//     reduce-only STOP (conditional) order rather than a limit order. A limit TP at
	//     ТВХ±% can end up behind current price once the position has pyramided this far
	//     favorably, and a reduce-only limit behind market fills instantly; a stop with
	//     the matching trigger direction only fires when price actually falls/rises back
	//     to it, so it's safe regardless of how far price already ran.
	adverse := matrixTPIsAdverse(sr.strategy.Direction, sr.lastMatrixPrice, avgEntryPrice)

	var governing *GridLevel
	var ok bool
	if adverse {
		governing, ok = sr.matrixLatestActiveFill()
	} else {
		governing, ok = sr.matrixMostFavorableFill()
	}
	if !ok {
		// No active fills — cancel TP if it exists
		if sr.tpOrderID != "" {
			old := sr.tpOrderID
			sr.runner.UnregisterOrder(old)
			sr.tpOrderID = ""
			sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{ //nolint:errcheck
				Symbol:   sr.strategy.Symbol,
				Category: sr.strategy.Category,
				OrderId:  old,
			})
			sr.runner.pool.Exec(ctx, //nolint:errcheck
				`UPDATE strategy_cycles SET tp_order_id=NULL WHERE id=$1`, sr.cycle.ID)
		} else {
			sr.warn(ctx, fmt.Sprintf("matrixUpdateTP: нет активного заполненного уровня (adverse=%v) — TP не выставлен, повтор при следующем событии", adverse))
		}
		return
	}

	var tpPctVal *float64
	if governing.Slot != nil {
		tpPctVal, _, _, _ = sr.matrixLevelConfig(*governing.Slot)
	}
	if tpPctVal == nil {
		// TP percentage removed from config — cancel any standing TP order.
		if sr.tpOrderID != "" {
			old := sr.tpOrderID
			sr.runner.UnregisterOrder(old)
			sr.tpOrderID = ""
			if err := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
				Symbol:   sr.strategy.Symbol,
				Category: sr.strategy.Category,
				OrderId:  old,
			}); err != nil && !isOrderGone(err) {
				sr.warn(ctx, fmt.Sprintf("matrixUpdateTP: cancel TP (config removed): %v", err))
			}
			sr.runner.pool.Exec(ctx, //nolint:errcheck
				`UPDATE strategy_cycles SET tp_order_id=NULL WHERE id=$1`, sr.cycle.ID)
		} else {
			sr.warn(ctx, fmt.Sprintf("matrixUpdateTP: tp_pct не настроен для слота %s — TP не выставлен", slotLabel(governing.Slot)))
		}
		return
	}

	var tpPrice float64
	var tpSide string
	if sr.strategy.Direction == DirectionLong {
		tpSide = "Sell"
		tpPrice = avgEntryPrice * (1 + *tpPctVal/100)
	} else {
		tpSide = "Buy"
		tpPrice = avgEntryPrice * (1 - *tpPctVal/100)
	}

	activeQty := sr.matrixActiveQty()
	if activeQty == 0 {
		sr.warn(ctx, "matrixUpdateTP: активный объём (matrixActiveQty) = 0 — TP не выставлен, повтор при следующем событии")
		return
	}
	// Clamp to actual exchange position size — prevents a too-large TP qty from
	// creating a reverse position when the exchange has fewer coins than our internal
	// accounting (e.g. after partial liquidation or rounding differences).
	{
		wantIdx := positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction)
		if wsQty := sr.runner.GetPositionSizeCoins(sr.strategy.Symbol, wantIdx); wsQty > 0 && wsQty < activeQty {
			activeQty = wsQty
		}
	}
	if sr.partialCloseQty > 0 && sr.partialCloseQty < activeQty {
		activeQty = sr.partialCloseQty
	}
	tpQty := trader.FormatQty(activeQty, sr.instr.QtyStep, sr.instr.MinQty)
	if tpQty == "0" || tpQty == "" {
		sr.warn(ctx, fmt.Sprintf("matrixUpdateTP: округлённый объём TP = %q (activeQty=%.6f, QtyStep=%v, MinQty=%v) — TP не выставлен", tpQty, activeQty, sr.instr.QtyStep, sr.instr.MinQty))
		return
	}

	// Cancel existing TP
	if sr.tpOrderID != "" {
		old := sr.tpOrderID
		sr.runner.UnregisterOrder(old)
		sr.tpOrderID = ""
		if err := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
			Symbol:   sr.strategy.Symbol,
			Category: sr.strategy.Category,
			OrderId:  old,
		}); err != nil && !isOrderGone(err) {
			sr.warn(ctx, fmt.Sprintf("matrixUpdateTP: cancel old TP: %v", err))
		}
	}

	sr.tpPlaceSeq++
	// Plain "-tp-" linkId, matching hedge/grid's format exactly — deliberately NOT
	// embedding the governing slot anymore (that used to produce "-tpl{N}-", which
	// ClosedPnlSyncer's linkid.go classifies as LinkIDMatrixTP: "cycle never ends").
	// Since the matrix-cycle-lifecycle redesign, a matrix TP fill DOES end the cycle
	// exactly like hedge/grid's does, so it must classify as LinkIDGridTP instead — the
	// frontend's "TP L(N)" execution-marker label is lost for matrix TP orders, a minor
	// display detail traded for correct close attribution.
	linkID := fmt.Sprintf("SIS_STR-%s-tp-%d-%d", sr.strategy.ID[:8], sr.cycle.CycleNum, sr.tpPlaceSeq)

	tpAlreadyCrossed := matrixTPCrossed(sr.strategy.Direction, sr.lastMatrixPrice, tpPrice)

	var result trader.OrderResult
	var err error
	kindLabel := "TP"
	if !tpAlreadyCrossed {
		result, err = sr.placeOrder(ctx, trader.OrderRequest{
			Symbol:      sr.strategy.Symbol,
			Category:    sr.strategy.Category,
			Side:        tpSide,
			OrderType:   "Limit",
			Qty:         tpQty,
			Price:       trader.FormatPrice(tpPrice, sr.instr.TickSize),
			TimeInForce: "GTC",
			ReduceOnly:  !sr.strategy.HedgeMode,
			PositionIdx: positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction),
			OrderLinkId: linkID,
		})
	} else {
		kindLabel = "SL"
		// Long: fires on fall to/below trigger (2). Short: fires on rise to/above (1).
		// Same trigger-direction convention as matrixPlacePerLevelSL.
		trigDir := 2
		if sr.strategy.Direction == DirectionShort {
			trigDir = 1
		}
		result, err = sr.placeOrder(ctx, trader.OrderRequest{
			Symbol:           sr.strategy.Symbol,
			Category:         sr.strategy.Category,
			Side:             tpSide,
			OrderType:        "Market",
			Qty:              tpQty,
			TriggerPrice:     trader.FormatPrice(tpPrice, sr.instr.TickSize),
			TriggerBy:        "LastPrice",
			TriggerDirection: trigDir,
			OrderFilter:      "StopOrder",
			ReduceOnly:       !sr.strategy.HedgeMode,
			PositionIdx:      positionIdxForClose(sr.strategy.HedgeMode, sr.strategy.Direction),
			OrderLinkId:      linkID,
		})
	}
	if err != nil {
		sr.errlog(ctx, fmt.Sprintf("matrixUpdateTP: place %s: %v", kindLabel, err))
		return
	}
	sr.tpOrderID = result.OrderId
	sr.runner.RegisterOrder(result.OrderId, orderRef{strategyID: sr.strategy.ID, refType: "tp"})
	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_cycles SET tp_order_id=$1 WHERE id=$2`, result.OrderId, sr.cycle.ID)
	sign := ""
	if *tpPctVal >= 0 {
		sign = "+"
	}
	sr.info(ctx, fmt.Sprintf("Matrix %s @ %.4f qty=%s выставлен (ТВХ=%.4f, %s%.2f%%)", kindLabel, tpPrice, tpQty, avgEntryPrice, sign, *tpPctVal))
}

// applyNewMatrixPrices recalculates target_price, size_usdt and qty for every pending
// matrix level in sr.levels using the current strategy settings.
// basePrice is the reference price for step calculations (use cycle.StartPrice when a
// position is open, or the live mark price when no position exists).
// currentPrice is the live mark price, used as qty reference when targetPrice == 0 (market entry).
// Must be called with sr.mu held.
func (sr *StrategyRunner) applyNewMatrixPrices(ctx context.Context, basePrice, currentPrice float64) {
	defer sr.setOp("matrix-reprice")()
	if basePrice <= 0 {
		basePrice = currentPrice
	}
	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	newPrices := calculateMatrixPrices(basePrice, above, below, sr.strategy.Direction)

	sizePctForSlot := func(slot int) float64 {
		if slot == 0 {
			if sr.strategy.MatrixEntryLevel != nil {
				return sr.strategy.MatrixEntryLevel.SizePct
			}
			return 0
		}
		if slot > 0 {
			idx := slot - 1
			if idx < len(above) {
				return above[idx].SizePct
			}
			return 0
		}
		idx := -slot - 1
		if idx < len(below) {
			return below[idx].SizePct
		}
		return 0
	}

	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelPending || l.Slot == nil {
			continue
		}
		slot := *l.Slot
		newTarget, ok := newPrices[slot]
		if !ok {
			// Slot was removed from config — cancel any outstanding exchange order
			// and mark the level cancelled so it won't be re-placed.
			if l.ExchangeOrderID != "" {
				sr.runner.UnregisterOrder(l.ExchangeOrderID)
				sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{ //nolint:errcheck
					Symbol:   sr.strategy.Symbol,
					Category: sr.strategy.Category,
					OrderId:  l.ExchangeOrderID,
				})
				l.ExchangeOrderID = ""
			}
			l.Status = LevelCancelled
			sr.runner.pool.Exec(ctx, //nolint:errcheck
				`UPDATE strategy_levels SET status='cancelled', exchange_order_id=NULL WHERE id=$1`, l.ID)
			continue
		}
		sizeUSDT := sizePctForSlot(slot) / 100 * sr.effectiveDeposit(currentPrice)
		if sizeUSDT == 0 {
			continue
		}
		priceForQty := newTarget
		if priceForQty == 0 {
			priceForQty = currentPrice
		}
		newQty := trader.FormatQty(sizeUSDT/priceForQty, sr.instr.QtyStep, sr.instr.MinQty)

		l.TargetPrice = newTarget
		l.SizeUSDT = sizeUSDT
		l.Qty = newQty
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET target_price=$1, size_usdt=$2, qty=$3 WHERE id=$4`,
			newTarget, sizeUSDT, newQty, l.ID)
	}
}

// handleMatrixSLFill is called when a per-level SL fires (refType="matrix_sl").
// Must NOT be called with sr.mu held (submitted to worker via sr.submit).
func (sr *StrategyRunner) handleMatrixSLFill(ctx context.Context, levelID string, filledPrice float64) {
	sr.mu.Lock()
	defer sr.mu.Unlock()

	if sr.cycle == nil {
		return
	}

	// Find and mark the level sl_closed
	var closed *GridLevel
	for i := range sr.levels {
		if sr.levels[i].ID == levelID {
			closed = &sr.levels[i]
			break
		}
	}
	if closed == nil {
		return
	}

	slTrigger := closed.SLPrice
	if slTrigger == 0 {
		slTrigger = filledPrice
	}

	var levelPnl, levelQty float64
	hasFill := closed.FilledPrice > 0 && closed.SizeUSDT > 0
	if hasFill {
		levelQty = closed.SizeUSDT / closed.FilledPrice
		if sr.strategy.Direction == DirectionShort {
			levelPnl = (closed.FilledPrice - slTrigger) * levelQty
		} else {
			levelPnl = (slTrigger - closed.FilledPrice) * levelQty
		}
	}
	sr.runner.pool.Exec(ctx, //nolint:errcheck
		`UPDATE strategy_levels SET status='sl_closed', realized_pnl=$1, sl_closed_at=NOW() WHERE id=$2`, levelPnl, levelID,
	)
	closed.Status = LevelSLClosed
	slOrderID := closed.SLOrderID
	closed.SLOrderID = ""
	go AccumulateMatrixLevelSLPnl(sr.runner.pool, MatrixLevelSLAccumulateInput{
		StrategyID: sr.strategy.ID, AccountID: sr.strategy.AccountID, OrderID: slOrderID, GrossPnl: levelPnl,
	})
	if hasFill {
		// Attribute this partial close to the owning strategy/bot from the start — see
		// RecordMatrixLevelSLTrade's doc comment for why this can no longer rely on
		// ClosedPnlSyncer reconstructing attribution after the fact.
		go RecordMatrixLevelSLTrade(sr.runner.pool, MatrixLevelSLRecordInput{
			Strategy:   sr.strategy,
			CycleNum:   sr.cycle.CycleNum,
			OrderID:    slOrderID,
			EntryPrice: closed.FilledPrice,
			ExitPrice:  slTrigger,
			Qty:        levelQty,
			VolumeUSDT: closed.SizeUSDT,
			OpenedAt:   closed.PlacedAt,
			GrossPnl:   levelPnl,
		})
	}
	sr.warn(ctx, fmt.Sprintf("Matrix SL сработал %s @ %.4f",
		slotLabel(closed.Slot), slTrigger))

	sr.matrixAfterSLClose(ctx, closed, slTrigger)
}

// matrixAfterSLClose runs the decision logic that follows a per-level SL close, once the
// level itself has already been marked sl_closed (both in DB and in sr.levels) by the
// caller (handleMatrixSLFill). Extracted from handleMatrixSLFill's tail — mirroring
// matrixHandleSLFlattenOrContinue's own extraction (see its doc comment) — for the same
// reason: the caller's own unconditional pool.Exec/sr.warn calls before this point would
// otherwise force any test through a panic that masks which branch actually runs here.
//
// Must be called with sr.mu held (same as handleMatrixSLFill).
func (sr *StrategyRunner) matrixAfterSLClose(ctx context.Context, closed *GridLevel, slTrigger float64) {
	// Relative-slots mode: the slot is closed for good. Skip the absolute re-entry /
	// rebuild paths below (matrixWaitingSlots, matrixRebuildFromSZLow, RebuildFromEntry) —
	// the drop in open-slot count makes the next relative slot recompute on the next
	// price tick (see matrixRelativeExpand). Other slots' SLs are untouched.
	//
	// The flatten-check runs FIRST, before matrixUpdateTP — found live (2026-09-21, 3
	// FUSDT hedge accounts): when the closed level was the ONLY fill, the position had
	// fully flattened, but the old code recomputed TP and returned here WITHOUT ever
	// reaching matrixHandleSLFlattenOrContinue below — the cycle stayed open forever
	// (status 'active', ended_at NULL) with no new entry ever attempted, on all 3 accounts
	// simultaneously (deterministic, not a race). If other slots are still filled,
	// matrixHandleSLFlattenOrContinue is a no-op and TP still gets recomputed exactly as
	// before; if the position is now fully flat, the cycle closes/restarts and recomputing
	// TP for it afterward would be meaningless (matrixUpdateTP would immediately bail out
	// on avgEntryPrice==0 anyway), so it's skipped once sr.cycle is nil.
	if sr.strategy.RelativeSlots {
		// Renumber BEFORE the flatten-check/TP recompute below — mirrors novabot-backend's
		// own ordering (always re-rank first, then make decisions from the fresh numbering).
		// Flatten-check itself doesn't depend on slot numbers (matrixActiveQty sums qty
		// regardless of slot), so this reordering doesn't change its own behavior.
		sr.matrixRenumberRelativeSlots(ctx, closed)
		sr.matrixHandleSLFlattenOrContinue(ctx)
		if sr.cycle == nil {
			return // cycle just closed — nothing left to recompute TP for
		}
		sr.matrixUpdateTP(ctx) // recompute global TP from the new average entry
		return
	}

	// Mark slot as waiting for re-entry.
	// RebuildFromEntry: L(0) SL also triggers waiting — it re-enters at market after SZ clears.
	if closed.Slot != nil {
		slot := *closed.Slot
		if slot == 0 && sr.strategy.RebuildFromEntry {
			// L(0) SL fired — anchor point lost. Cancel all pending/placed positive slots
			// (DCA levels); they will be rebuilt anchored to the new L(0) fill price once
			// price exits the Safe Zone and L(0) re-enters at market.
			sr.matrixLastSLSlot = 0
			for i := range sr.levels {
				l := &sr.levels[i]
				if l.Slot == nil || *l.Slot <= 0 {
					continue
				}
				if l.Status != LevelPending && l.Status != LevelPlaced {
					continue
				}
				if l.ExchangeOrderID != "" {
					cancelErr := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
						Symbol:   sr.strategy.Symbol,
						Category: sr.strategy.Category,
						OrderId:  l.ExchangeOrderID,
					})
					if cancelErr != nil && isOrderGone(cancelErr) {
						// Regular cancel found nothing — retry as conditional (StopMarket) order.
						sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{ //nolint:errcheck
							Symbol:      sr.strategy.Symbol,
							Category:    sr.strategy.Category,
							OrderId:     l.ExchangeOrderID,
							OrderFilter: "StopOrder",
						})
					}
					sr.runner.UnregisterOrder(l.ExchangeOrderID)
				}
				l.Status = LevelCancelled
				l.ExchangeOrderID = ""
				l.ExchangeLinkID = ""
				sr.runner.pool.Exec(ctx, //nolint:errcheck
					`UPDATE strategy_levels SET status='cancelled', exchange_order_id=NULL, exchange_link_id=NULL WHERE id=$1`, l.ID)
			}
			if sr.matrixWaitingSlots == nil {
				sr.matrixWaitingSlots = make(map[int]float64)
			}
			sr.matrixWaitingSlots[0] = slTrigger
			sr.info(ctx, fmt.Sprintf("Matrix L(0) SL @ %.4f — ожидаем SZ для перезахода в точку входа", slTrigger))
		} else if slot > 0 {
			sr.matrixLastSLSlot = slot // track most-recently-stopped slot for SZ display
			if sr.strategy.RebuildOnSL {
				// New behaviour: immediately rebuild the grid from the SZ lower boundary.
				sr.matrixRebuildFromSZLow(ctx, slot, slTrigger)
			} else {
				// Legacy behaviour: add to waiting map, re-enter when price exits SZ.
				if sr.matrixWaitingSlots == nil {
					sr.matrixWaitingSlots = make(map[int]float64)
				}
				sr.matrixWaitingSlots[slot] = slTrigger
				sr.info(ctx, fmt.Sprintf("Matrix L%d ожидает перезахода (SL @ %.4f)", slot, slTrigger))
			}
		}
	}

	sr.matrixHandleSLFlattenOrContinue(ctx)
}

// matrixRenumberRelativeSlots re-ranks every currently-filled level on the same side as the
// just-closed one, by distance from the entry price, and reassigns slot numbers to match —
// mirroring novabot-backend's SafeModeLine (Kotlin): on every check it re-sorts the
// currently-open orders on a side by distance from the entry fill and rewrites each one's
// line number to its rank (closest=1, next=2, ...), so a level's line config (stop/TP/step)
// always reflects "which position in the currently-open chain is this", not "which position
// was it when first opened". Without this, SIS kept a level's slot fixed forever: if L1
// closed by SL while L2 stayed open, L2 stayed "L2" (still using line2's settings) instead of
// becoming the new L1 — and the next newly-opened slot would independently recompute down to
// the same freed-up number via nextConfigIndex's count-based rule, colliding with L2's
// still-current number instead of L2 having already moved into it.
//
// Scoped to "only right after an SL fires" (not every price tick, unlike novabot-backend) —
// per 2026-10-11 design discussion, the closed slot's own removal is the only event that can
// shift the remaining same-side levels' ranks, so there is nothing to recompute on a tick
// that didn't just close a level.
//
// Does NOT touch the renumbered level's existing SL order (sl_order_id/sl_price/sl_replaced)
// — same as novabot-backend, which only rewrites the order's line NUMBER and leaves its
// already-placed stop order alone; the new line's stop/TP config takes effect the next time
// that level's own conditions are evaluated (matrixApplyStopCondSLs, matrixUpdateTP), exactly
// like reassigning lineOrders.stepN in SafeModeLine without cancelling the existing order.
//
// Must be called with sr.mu held (same as matrixAfterSLClose, its only caller).
func (sr *StrategyRunner) matrixRenumberRelativeSlots(ctx context.Context, closed *GridLevel) {
	if closed.Slot == nil || *closed.Slot == 0 {
		return // L0 isn't ranked within either side's array — nothing to renumber
	}
	side := "above"
	if *closed.Slot < 0 {
		side = "below"
	}
	sr.matrixRenumberRelativeSlotSide(ctx, side)
}

// matrixRenumberRelativeSlotSide is matrixRenumberRelativeSlots' shared core: re-ranks every
// currently-filled level on the given side ("above"/"below") by distance from entry and
// reassigns slot numbers to match. Split out so the exact same ranking logic also powers
// reconcile.go's catch-up pass (matrixCatchUpRelativeSlotNumbering), which re-derives both
// sides unconditionally rather than reacting to a specific closed level — needed because this
// feature's reactive half only fixes numbering going forward from the SL close that triggers
// it; any strategy whose numbering had already drifted stale BEFORE this feature existed (or
// drifted for any other reason) stays stale forever without a periodic independent recheck.
// Found live (2026-10-11, FUSDT/pol, GONCHAR 2.0): L1 had closed days before this feature
// shipped, so L2 never got promoted to L1 — and the next relative-slot preview, computed by
// the same count-based rule independently, also landed on "L2", showing two separate L(2)
// lines on the chart at once (the stale real one and the fresh preview).
//
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixRenumberRelativeSlotSide(ctx context.Context, side string) {
	entry := sr.matrixEntryPrice()

	type ranked struct {
		i    int
		dist float64
	}
	var open []ranked
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Status != LevelFilled || l.Slot == nil || *l.Slot == 0 || l.FilledPrice <= 0 {
			continue
		}
		if side == "above" && *l.Slot < 0 {
			continue
		}
		if side == "below" && *l.Slot > 0 {
			continue
		}
		d := l.FilledPrice - entry
		if d < 0 {
			d = -d
		}
		open = append(open, ranked{i, d})
	}
	sort.Slice(open, func(a, b int) bool { return open[a].dist < open[b].dist })

	for rank, o := range open {
		newSlot := rank + 1
		if side == "below" {
			newSlot = -newSlot
		}
		l := &sr.levels[o.i]
		if l.Slot != nil && *l.Slot == newSlot {
			continue // already correctly numbered
		}
		oldSlot := *l.Slot
		s := newSlot
		l.Slot = &s
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET slot=$1 WHERE id=$2`, newSlot, l.ID)
		sr.info(ctx, fmt.Sprintf("Matrix: уровень L%d перенумерован L(%d) → L(%d)",
			l.LevelIdx, oldSlot, newSlot))
	}
}

// matrixCatchUpRelativeSlotNumbering runs matrixRenumberRelativeSlotSide for both sides
// unconditionally — the periodic self-heal counterpart to the reactive per-close renumbering
// in matrixAfterSLClose. See matrixRenumberRelativeSlotSide's doc comment for why this exists
// as a separate entry point. Idempotent and cheap when nothing is stale: each side's loop is
// a pure in-memory comparison, touching the DB only for a level whose slot actually changes.
// Self-locking (unlike the reactive half) since its caller, reconcile.go, does not already
// hold sr.mu.
func (sr *StrategyRunner) matrixCatchUpRelativeSlotNumbering(ctx context.Context) {
	sr.mu.Lock()
	defer sr.mu.Unlock()
	if sr.cycle == nil || !sr.strategy.RelativeSlots {
		return
	}
	sr.matrixRenumberRelativeSlotSide(ctx, "above")
	sr.matrixRenumberRelativeSlotSide(ctx, "below")
}

// matrixHandleSLFlattenOrContinue decides what happens after a per-level SL close: if no
// other level is still filled, the position has fully flattened — this was the last leg
// standing, so the cycle ends here via the same shared path hedge/grid TP/SL fills use,
// instead of leaving it open for handlePositionClose to (previously) do nothing useful
// with. See matrix-cycle-lifecycle-redesign design doc Section 1.
// накопление for THIS level's PnL was already fired earlier in handleMatrixSLFill (Task 5
// Part A, already merged) — nothing more to accumulate here, this only decides whether the
// cycle also ends.
//
// Extracted from handleMatrixSLFill's tail (rather than inlined) specifically so it can be
// exercised directly in tests: handleMatrixSLFill's own body contains an unconditional,
// pre-existing sr.runner.pool.Exec DB write (persisting the just-closed level's status)
// that runs before this logic and panics on a nil-runner test fixture — a real blocker for
// the nil-runner-panic proof technique used throughout this test file. Calling this method
// directly sidesteps that earlier, unrelated call entirely.
func (sr *StrategyRunner) matrixHandleSLFlattenOrContinue(ctx context.Context) {
	if sr.matrixActiveQty() == 0 {
		sr.closedBySelf = true
		sr.closedByReason = "SL"
		sr.cancelPlacedLevels(ctx)
		sr.closeCycle(ctx, "sl")
		sr.maybeRestart(ctx)
		return
	}
	// Recalculate global TP (will cancel it if no filled levels remain)
	sr.matrixUpdateTP(ctx)
	// Per-level SL closes only part of the position — the cycle continues, and this
	// level enters the waiting-reentry queue via the code above (in handleMatrixSLFill).
}

// handleMatrixSLCancelled re-places the per-level SL when it is externally cancelled.
// Must NOT be called with sr.mu held.
func (sr *StrategyRunner) handleMatrixSLCancelled(ctx context.Context, levelID string) {
	sr.mu.Lock()
	defer sr.mu.Unlock()

	for i := range sr.levels {
		l := &sr.levels[i]
		if l.ID == levelID && l.Status == LevelFilled && l.FilledPrice > 0 {
			if l.Slot == nil {
				return
			}
			_, stopPct, _, _ := sr.matrixLevelConfig(*l.Slot)
			if stopPct == nil {
				return
			}
			l.SLOrderID = ""
			sr.warn(ctx, fmt.Sprintf("Matrix SL для L%d отменён биржей — переставляю", l.LevelIdx))
			sr.matrixPlacePerLevelSL(ctx, l, l.FilledPrice, *stopPct)
			return
		}
	}
}

// matrixCancelPerLevelSLs cancels all active per-level SL orders.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixCancelPerLevelSLs(ctx context.Context) {
	defer sr.setOp("matrix-cancel-sls")()
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.SLOrderID == "" {
			continue
		}
		orderID := l.SLOrderID
		sr.runner.UnregisterOrder(orderID)
		l.SLOrderID = ""
		l.SLPrice = 0
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET sl_order_id=NULL, sl_price=NULL WHERE id=$1`, l.ID)
		if err := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
			Symbol:      sr.strategy.Symbol,
			Category:    sr.strategy.Category,
			OrderId:     orderID,
			OrderFilter: "StopOrder",
		}); err != nil && !isOrderGone(err) {
			sr.warn(ctx, fmt.Sprintf("matrixCancelPerLevelSLs: %s: %v", orderID, err))
		}
	}
}

// matrixSlotCovered returns true if the filled level for the given slot has an active stop order.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixSlotCovered(slot int) bool {
	for _, l := range sr.levels {
		if l.Slot != nil && *l.Slot == slot && l.Status == LevelFilled {
			return l.SLOrderID != ""
		}
	}
	return false
}

// matrixFindDeepestActiveRef finds the active (filled/placed/pending) level with the
// NEAREST slot number greater than waitingSlot. Using the nearest neighbour (not the
// highest) ensures that each waiting slot chains to the level directly above it, so
// two waiting slots with the same stepPct don't both land on the same target price.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixFindDeepestActiveRef(waitingSlot int) *GridLevel {
	var best *GridLevel
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot == nil || *l.Slot <= waitingSlot {
			continue
		}
		switch l.Status {
		case LevelFilled, LevelPlaced, LevelPending:
		default:
			continue
		}
		if best == nil || *l.Slot < *best.Slot { // nearest (minimum) slot > waitingSlot
			best = l
		}
	}
	return best
}

// matrixReentryConditionMet returns true when current price has crossed past ref's fill price
// in the favorable direction (price < ref.FilledPrice for SHORT, > for LONG).
func (sr *StrategyRunner) matrixReentryConditionMet(ref *GridLevel, currentPrice float64) bool {
	if ref.FilledPrice <= 0 {
		return false
	}
	if sr.strategy.Direction == DirectionShort {
		return currentPrice < ref.FilledPrice
	}
	return currentPrice > ref.FilledPrice
}

// matrixCheckWaitingReentry iterates all waiting slots and re-enters those whose
// re-entry condition is now met. Called from matrixPriceTick.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixCheckWaitingReentry(ctx context.Context, currentPrice float64) {
	if sr.runner.matrixEntriesPaused() {
		return
	}
	// Build slot list. For RebuildFromEntry, process slot 0 first (ascending) so L(0)
	// re-enters before positive slots try to anchor to its fill price.
	// For the default path keep the historical descending order (deepest first).
	slots := make([]int, 0, len(sr.matrixWaitingSlots))
	for s := range sr.matrixWaitingSlots {
		slots = append(slots, s)
	}
	if sr.strategy.RebuildFromEntry {
		sort.Ints(slots) // ascending: slot 0 first, then 1, 2, …
	} else {
		sort.Sort(sort.Reverse(sort.IntSlice(slots))) // descending: deepest first
	}

	for _, slot := range slots {
		// Optional legacy-compatible per-level gate: apply only to the same positive
		// slot using its latest SL-closed fill. Existing strategies omit this JSON field.
		if sr.matrixLevelSafeZoneBlocksReentry(slot, currentPrice) {
			continue
		}
		// SafeZone: block re-entry until current price has recovered safe_zone_pct
		// above (LONG) or below (SHORT) the SL trigger that closed this slot.
		// This prevents immediate re-entry and repeated SL hits in volatile conditions.
		if sr.strategy.SafeZonePct > 0 {
			if slTrigger := sr.matrixWaitingSlots[slot]; slTrigger > 0 {
				var safePrice float64
				if sr.strategy.Direction == DirectionLong {
					safePrice = slTrigger * (1 + sr.strategy.SafeZonePct/100)
					if currentPrice < safePrice {
						continue
					}
				} else {
					safePrice = slTrigger * (1 - sr.strategy.SafeZonePct/100)
					if currentPrice > safePrice {
						continue
					}
				}
			}
		}

		// RebuildFromEntry: slot 0 re-enters at market; positive slots anchor to L(0).
		if sr.strategy.RebuildFromEntry {
			if slot == 0 {
				sr.matrixReenterL0AtMarket(ctx, currentPrice)
				continue
			}
			// Positive slot: wait for L(0) to fill first, then re-enter at L(0) anchor.
			l0 := sr.matrixFindFilledL0()
			if l0 == nil {
				continue // L(0) not yet filled — will retry on next price tick after L(0) fills
			}
			sr.matrixReenterFromL0(ctx, slot, l0.FilledPrice, currentPrice)
			continue
		}

		// Default path (RebuildFromEntry=false)
		ref := sr.matrixFindDeepestActiveRef(slot)

		if ref == nil {
			// No deeper active level — re-enter at configured price (rebuild from scratch)
			sr.matrixReenterAtConfigPrice(ctx, slot, currentPrice)
			continue
		}

		// Wait for price to pass below (SHORT) or above (LONG) the reference's fill price
		if !sr.matrixReentryConditionMet(ref, currentPrice) {
			continue
		}

		// ProtectedBuild: reference must have a stop confirmed
		if sr.strategy.ProtectedBuild && !sr.matrixSlotCovered(*ref.Slot) {
			continue
		}

		sr.matrixReenterRelativeToRef(ctx, slot, ref, currentPrice)
	}
}

// matrixReenterRelativeToRef places a new pending level for waitingSlot at a price
// one step below (SHORT) or above (LONG) the reference level's fill price.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixReenterRelativeToRef(ctx context.Context, waitingSlot int, ref *GridLevel, currentPrice float64) {
	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")

	var stepPct, sizeUSDT float64
	if waitingSlot > 0 {
		idx := waitingSlot - 1
		if idx >= len(above) {
			return
		}
		stepPct = above[idx].PriceStepPct
		sizeUSDT = above[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	} else {
		idx := -waitingSlot - 1
		if idx >= len(below) {
			return
		}
		stepPct = below[idx].PriceStepPct
		sizeUSDT = below[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	}

	if stepPct == 0 || sizeUSDT == 0 {
		return
	}

	// stepMul inverts direction for SHORT (positive slots land below entry for SHORT)
	stepMul := 1.0
	if sr.strategy.Direction == DirectionShort {
		stepMul = -1.0
	}
	newTargetPrice := ref.FilledPrice * (1 + stepMul*math.Abs(stepPct)/100)
	if newTargetPrice <= 0 {
		return
	}

	qty := trader.FormatQty(sizeUSDT/newTargetPrice, sr.instr.QtyStep, sr.instr.MinQty)
	side := matrixLevelSide(sr.strategy.Direction)

	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}
	nextLevelIdx++

	slotCopy := waitingSlot
	var levelID string
	if err := sr.runner.pool.QueryRow(ctx,
		`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
		sr.strategy.ID, sr.cycle.ID, nextLevelIdx, side, newTargetPrice, sizeUSDT, qty, slotCopy,
	).Scan(&levelID); err != nil {
		log.Printf("strategy %s: matrixReenterRelativeToRef slot=%d: %v", sr.strategy.ID, waitingSlot, err)
		return
	}

	newLevel := GridLevel{
		ID: levelID, LevelIdx: nextLevelIdx, Side: side,
		TargetPrice: newTargetPrice, SizeUSDT: sizeUSDT, Qty: qty,
		Status: LevelPending, Slot: &slotCopy,
	}
	sr.levels = append(sr.levels, newLevel)
	placed := &sr.levels[len(sr.levels)-1]

	delete(sr.matrixWaitingSlots, waitingSlot)

	if err := sr.placeMatrixLevel(ctx, placed, currentPrice); err != nil {
		sr.errlog(ctx, fmt.Sprintf("Matrix re-entry L%d relative to ref L%d: %v", waitingSlot, *ref.Slot, err))
	} else {
		sr.info(ctx, fmt.Sprintf("[RE-ENTRY] L%d @ %.4f (ref L%d @ %.4f)", waitingSlot, newTargetPrice, *ref.Slot, ref.FilledPrice))
	}
}

// matrixReenterAtConfigPrice re-enters a waiting slot at its original configured price
// (relative to cycle.StartPrice). Used when no deeper active reference exists.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixReenterAtConfigPrice(ctx context.Context, waitingSlot int, currentPrice float64) {
	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	prices := calculateMatrixPrices(sr.cycle.StartPrice, above, below, sr.strategy.Direction)

	targetPrice, ok := prices[waitingSlot]
	if !ok {
		return
	}

	var sizeUSDT float64
	if waitingSlot > 0 {
		idx := waitingSlot - 1
		if idx >= len(above) {
			return
		}
		sizeUSDT = above[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	} else {
		idx := -waitingSlot - 1
		if idx >= len(below) {
			return
		}
		sizeUSDT = below[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	}

	if sizeUSDT == 0 || targetPrice == 0 {
		return
	}

	qty := trader.FormatQty(sizeUSDT/targetPrice, sr.instr.QtyStep, sr.instr.MinQty)
	side := matrixLevelSide(sr.strategy.Direction)

	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}
	nextLevelIdx++

	slotCopy := waitingSlot
	var levelID string
	if err := sr.runner.pool.QueryRow(ctx,
		`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
		sr.strategy.ID, sr.cycle.ID, nextLevelIdx, side, targetPrice, sizeUSDT, qty, slotCopy,
	).Scan(&levelID); err != nil {
		log.Printf("strategy %s: matrixReenterAtConfigPrice slot=%d: %v", sr.strategy.ID, waitingSlot, err)
		return
	}

	newLevel := GridLevel{
		ID: levelID, LevelIdx: nextLevelIdx, Side: side,
		TargetPrice: targetPrice, SizeUSDT: sizeUSDT, Qty: qty,
		Status: LevelPending, Slot: &slotCopy,
	}
	sr.levels = append(sr.levels, newLevel)
	placed := &sr.levels[len(sr.levels)-1]

	delete(sr.matrixWaitingSlots, waitingSlot)

	if err := sr.placeMatrixLevel(ctx, placed, currentPrice); err != nil {
		sr.errlog(ctx, fmt.Sprintf("Matrix re-entry L%d at config price: %v", waitingSlot, err))
	} else {
		sr.info(ctx, fmt.Sprintf("[RE-ENTRY] L%d @ %.4f (config price, no deeper ref)", waitingSlot, targetPrice))
	}
}

// matrixFindFilledL0 returns the most recently inserted filled L(0) level, or nil if none.
// "Most recently inserted" = highest LevelIdx among all filled slot-0 rows, since new
// re-entry rows are appended with monotonically increasing LevelIdx.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixFindFilledL0() *GridLevel {
	var best *GridLevel
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot == nil || *l.Slot != 0 || l.Status != LevelFilled {
			continue
		}
		if best == nil || l.LevelIdx > best.LevelIdx {
			best = l
		}
	}
	return best
}

// matrixReenterL0AtMarket re-enters the L(0) slot at market after the Safe Zone clears.
// Used by RebuildFromEntry mode. Inserts a new strategy_levels row, places a market order,
// and removes slot 0 from matrixWaitingSlots.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixReenterL0AtMarket(ctx context.Context, currentPrice float64) {
	var sizeUSDT float64
	if sr.strategy.MatrixEntryLevel != nil {
		sizeUSDT = sr.strategy.MatrixEntryLevel.SizePct / 100 * sr.effectiveDeposit(currentPrice)
	}
	if sizeUSDT == 0 {
		sr.warn(ctx, "matrixReenterL0AtMarket: size_usdt=0, пропускаем")
		return
	}
	priceForQty := currentPrice
	if priceForQty <= 0 {
		return
	}
	qty := trader.FormatQty(sizeUSDT/priceForQty, sr.instr.QtyStep, sr.instr.MinQty)
	if qty == "" || qty == "0" {
		sr.warn(ctx, "matrixReenterL0AtMarket: qty=0, пропускаем")
		return
	}

	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}
	nextLevelIdx++

	side := matrixLevelSide(sr.strategy.Direction)
	slotZero := 0
	var levelID string
	if err := sr.runner.pool.QueryRow(ctx,
		`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
		sr.strategy.ID, sr.cycle.ID, nextLevelIdx, side, 0.0, sizeUSDT, qty, slotZero,
	).Scan(&levelID); err != nil {
		log.Printf("strategy %s: matrixReenterL0AtMarket insert: %v", sr.strategy.ID, err)
		return
	}

	newLevel := GridLevel{
		ID:       levelID,
		LevelIdx: nextLevelIdx,
		Side:     side,
		SizeUSDT: sizeUSDT,
		Qty:      qty,
		Status:   LevelPending,
		Slot:     &slotZero,
	}
	sr.levels = append(sr.levels, newLevel)
	placed := &sr.levels[len(sr.levels)-1]

	// Remove from waiting before placement so a concurrent price tick doesn't double-trigger.
	delete(sr.matrixWaitingSlots, 0)

	sr.matrixTriggerVirtualLevel(ctx, placed)
	sr.info(ctx, fmt.Sprintf("[REBUILD-FROM-ENTRY] L(0) перезаход @ market (SZ пройдена)"))
}

// matrixReenterFromL0 re-enters a waiting slot anchored to L(0)'s fill price.
// targetPrice = calculateMatrixPrices(l0FillPrice, ...)[slot].
// Used by RebuildFromEntry mode once L(0) is filled.
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixReenterFromL0(ctx context.Context, waitingSlot int, l0FillPrice, currentPrice float64) {
	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")
	below := filterMatrixLevels(sr.strategy.MatrixLevels, "below")
	prices := calculateMatrixPrices(l0FillPrice, above, below, sr.strategy.Direction)

	targetPrice, ok := prices[waitingSlot]
	if !ok || targetPrice <= 0 {
		return
	}

	var sizeUSDT float64
	if waitingSlot > 0 {
		idx := waitingSlot - 1
		if idx >= len(above) {
			return
		}
		sizeUSDT = above[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	} else {
		idx := -waitingSlot - 1
		if idx >= len(below) {
			return
		}
		sizeUSDT = below[idx].SizePct / 100 * sr.effectiveDeposit(currentPrice)
	}
	if sizeUSDT == 0 {
		return
	}

	qty := trader.FormatQty(sizeUSDT/targetPrice, sr.instr.QtyStep, sr.instr.MinQty)
	if qty == "" || qty == "0" {
		return
	}
	side := matrixLevelSide(sr.strategy.Direction)

	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}
	nextLevelIdx++

	slotCopy := waitingSlot
	var levelID string
	if err := sr.runner.pool.QueryRow(ctx,
		`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
		sr.strategy.ID, sr.cycle.ID, nextLevelIdx, side, targetPrice, sizeUSDT, qty, slotCopy,
	).Scan(&levelID); err != nil {
		log.Printf("strategy %s: matrixReenterFromL0 slot=%d: %v", sr.strategy.ID, waitingSlot, err)
		return
	}

	newLevel := GridLevel{
		ID: levelID, LevelIdx: nextLevelIdx, Side: side,
		TargetPrice: targetPrice, SizeUSDT: sizeUSDT, Qty: qty,
		Status: LevelPending, Slot: &slotCopy,
	}
	sr.levels = append(sr.levels, newLevel)
	placed := &sr.levels[len(sr.levels)-1]

	delete(sr.matrixWaitingSlots, waitingSlot)

	if sr.matrixIsVirtual(placed) {
		// Virtual level: price monitor will trigger when price crosses target.
		sr.info(ctx, fmt.Sprintf("[REBUILD-FROM-ENTRY] L(%d) @ %.4f virtual (L(0)=%.4f)", waitingSlot, targetPrice, l0FillPrice))
	} else if err := sr.placeMatrixLevel(ctx, placed, currentPrice); err != nil {
		sr.errlog(ctx, fmt.Sprintf("[REBUILD-FROM-ENTRY] L(%d) @ %.4f: %v", waitingSlot, targetPrice, err))
	} else {
		sr.info(ctx, fmt.Sprintf("[REBUILD-FROM-ENTRY] L(%d) @ %.4f (L(0)=%.4f)", waitingSlot, targetPrice, l0FillPrice))
	}
}

// matrixRebuildFromSZBoundary immediately rebuilds all unfilled grid levels at or below
// stoppedSlot, anchoring the new grid at the SafeZone boundary nearest to safe re-entry:
//   - SHORT: lower boundary = slTrigger × (1 − safe_zone_pct%)
//   - LONG:  upper boundary = slTrigger × (1 + safe_zone_pct%)
//
// If safe_zone_pct == 0, anchor = slTrigger itself.
//
// Algorithm:
//  1. Compute anchor from SZ boundary.
//  2. Cancel all PENDING/PLACED levels with slot ≥ stoppedSlot on the exchange and in DB.
//  3. Place new level for stoppedSlot @ anchor, then cascade each deeper slot one
//     price_step_pct below (SHORT) / above (LONG) the previous placed price.
//  4. FILLED levels are skipped — their position is preserved.
//
// Must be called with sr.mu held.
func (sr *StrategyRunner) matrixRebuildFromSZLow(ctx context.Context, stoppedSlot int, slTrigger float64) {
	// 1. Compute anchor
	var anchor float64
	if sr.strategy.SafeZonePct > 0 {
		if sr.strategy.Direction == DirectionShort {
			anchor = slTrigger * (1 - sr.strategy.SafeZonePct/100)
		} else {
			anchor = slTrigger * (1 + sr.strategy.SafeZonePct/100)
		}
	} else {
		anchor = slTrigger
	}

	above := filterMatrixLevels(sr.strategy.MatrixLevels, "above")

	// 2. Determine which slots to rebuild.
	//    • stoppedSlot itself
	//    • deeper slots (slot > stoppedSlot) that are pending/placed
	//    • shallower slots (slot < stoppedSlot) that are sl_closed with no active level
	//      — these were stopped in a prior SL event and must be rebuilt together with the
	//      current one so the full sub-grid is anchored at the SZ boundary.
	type slotCfg struct {
		stepPct float64
		sizePct float64
	}
	rebuildCfg := make(map[int]slotCfg) // slot → config

	// Helper: which slots currently have an active level (pending/placed/filled)?
	activeSlotSet := map[int]bool{}
	for _, l := range sr.levels {
		if l.Slot == nil || *l.Slot <= 0 {
			continue
		}
		if l.Status == LevelPending || l.Status == LevelPlaced || l.Status == LevelFilled {
			activeSlotSet[*l.Slot] = true
		}
	}

	// Config for the stopped slot.
	if idx := stoppedSlot - 1; idx >= 0 && idx < len(above) {
		rebuildCfg[stoppedSlot] = slotCfg{
			stepPct: above[idx].PriceStepPct,
			sizePct: above[idx].SizePct,
		}
	}

	// Previously stopped slots (sl_closed, no active level) shallower than stoppedSlot.
	// These must be included so the whole stopped sub-grid is rebuilt together.
	for _, l := range sr.levels {
		if l.Slot == nil || *l.Slot <= 0 || *l.Slot >= stoppedSlot {
			continue
		}
		if l.Status != LevelSLClosed {
			continue
		}
		if activeSlotSet[*l.Slot] {
			continue // a fresh pending level already exists for this slot
		}
		idx := *l.Slot - 1
		if idx >= 0 && idx < len(above) {
			rebuildCfg[*l.Slot] = slotCfg{
				stepPct: above[idx].PriceStepPct,
				sizePct: above[idx].SizePct,
			}
		}
	}

	// Cancel deeper pending/placed levels and collect their configs.
	for i := range sr.levels {
		l := &sr.levels[i]
		if l.Slot == nil || *l.Slot <= stoppedSlot || *l.Slot <= 0 {
			continue
		}
		if l.Status != LevelPending && l.Status != LevelPlaced {
			continue
		}
		idx := *l.Slot - 1
		if idx >= 0 && idx < len(above) {
			rebuildCfg[*l.Slot] = slotCfg{
				stepPct: above[idx].PriceStepPct,
				sizePct: above[idx].SizePct,
			}
		}
		// Cancel on exchange (ignore "order not found" — may have raced with a fill).
		// DCA levels may be regular Limit orders OR conditional StopMarket orders,
		// depending on whether the target was above or below the mark price at placement
		// time. For SHORT strategies, targets below entry become StopMarket orders and
		// require OrderFilter="StopOrder" to cancel. Try the plain cancel first; on
		// "order not found" retry as a conditional order so neither type is silently skipped.
		if l.ExchangeOrderID != "" {
			cancelErr := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
				Symbol:   sr.strategy.Symbol,
				Category: sr.strategy.Category,
				OrderId:  l.ExchangeOrderID,
			})
			if cancelErr != nil && isOrderGone(cancelErr) {
				// Regular cancel found nothing — retry as a conditional (StopMarket) order.
				if err2 := sr.runner.Exchange().CancelOrder(ctx, trader.CancelRequest{
					Symbol:      sr.strategy.Symbol,
					Category:    sr.strategy.Category,
					OrderId:     l.ExchangeOrderID,
					OrderFilter: "StopOrder",
				}); err2 != nil && !isOrderGone(err2) {
					sr.warn(ctx, fmt.Sprintf("matrixRebuildFromSZLow: cancel L%d (stop): %v", *l.Slot, err2))
				}
			} else if cancelErr != nil {
				sr.warn(ctx, fmt.Sprintf("matrixRebuildFromSZLow: cancel L%d: %v", *l.Slot, cancelErr))
			}
		}
		// Mark cancelled in memory and DB (do NOT unregister — WS fill may still arrive).
		l.Status = LevelCancelled
		l.ExchangeOrderID = ""
		l.ExchangeLinkID = ""
		sr.runner.pool.Exec(ctx, //nolint:errcheck
			`UPDATE strategy_levels SET status='cancelled', exchange_order_id=NULL, exchange_link_id=NULL WHERE id=$1`, l.ID)
	}

	if len(rebuildCfg) == 0 {
		sr.warn(ctx, fmt.Sprintf("matrixRebuildFromSZLow: нет конфига для L%d, пропускаем", stoppedSlot))
		return
	}

	// 3. Sort slots ascending (stoppedSlot first, then deeper).
	slots := make([]int, 0, len(rebuildCfg))
	for s := range rebuildCfg {
		slots = append(slots, s)
	}
	sort.Ints(slots)

	stepMul := 1.0
	if sr.strategy.Direction == DirectionShort {
		stepMul = -1.0
	}

	currentPrice := sr.lastMatrixPrice
	side := matrixLevelSide(sr.strategy.Direction)

	nextLevelIdx := 0
	for _, l := range sr.levels {
		if l.LevelIdx > nextLevelIdx {
			nextLevelIdx = l.LevelIdx
		}
	}

	prevPrice := anchor
	placed := 0
	firstPlaced := true // tracks whether this is the first non-skipped slot (anchor)

	for _, slot := range slots {
		cfg := rebuildCfg[slot]

		// Skip slots that already have a FILLED level — position is real, don't touch.
		filledExists := false
		for _, l := range sr.levels {
			if l.Slot != nil && *l.Slot == slot && l.Status == LevelFilled {
				filledExists = true
				break
			}
		}
		if filledExists {
			continue
		}

		// The first non-skipped slot (smallest slot number in sorted list) is placed at
		// the anchor. Subsequent slots cascade from there. This ensures that when multiple
		// previously-stopped slots are rebuilt together, L1 (smallest) always lands at the
		// SZ boundary regardless of which slot triggered the current rebuild.
		var targetPrice float64
		if firstPlaced {
			targetPrice = anchor
			firstPlaced = false
		} else {
			targetPrice = prevPrice * (1 + stepMul*math.Abs(cfg.stepPct)/100)
		}
		if targetPrice <= 0 {
			continue
		}

		sizeUSDT := cfg.sizePct / 100 * sr.effectiveDeposit(currentPrice)
		qty := trader.FormatQty(sizeUSDT/targetPrice, sr.instr.QtyStep, sr.instr.MinQty)
		if qty == "" || qty == "0" {
			sr.warn(ctx, fmt.Sprintf("matrixRebuildFromSZLow: L%d qty=0 пропускаем", slot))
			continue
		}

		nextLevelIdx++
		slotCopy := slot
		var levelID string
		if err := sr.runner.pool.QueryRow(ctx,
			`INSERT INTO strategy_levels (strategy_id, cycle_id, level_idx, side, target_price, size_usdt, qty, slot)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
			sr.strategy.ID, sr.cycle.ID, nextLevelIdx, side, targetPrice, sizeUSDT, qty, slotCopy,
		).Scan(&levelID); err != nil {
			sr.errlog(ctx, fmt.Sprintf("matrixRebuildFromSZLow: insert L%d: %v", slot, err))
			continue
		}

		newLevel := GridLevel{
			ID: levelID, LevelIdx: nextLevelIdx, Side: side,
			TargetPrice: targetPrice, SizeUSDT: sizeUSDT, Qty: qty,
			Status: LevelPending, Slot: &slotCopy,
		}
		sr.levels = append(sr.levels, newLevel)
		newPtr := &sr.levels[len(sr.levels)-1]

		if err := sr.placeMatrixLevel(ctx, newPtr, currentPrice); err != nil {
			sr.errlog(ctx, fmt.Sprintf("[SZ-REBUILD] L%d @ %.4f: %v", slot, targetPrice, err))
		} else {
			sr.info(ctx, fmt.Sprintf("[SZ-REBUILD] L%d @ %.4f", slot, targetPrice))
			placed++
		}

		prevPrice = targetPrice
	}

	// Clear waiting-slot entries for every slot that was just rebuilt so that stale
	// entries from a previous RebuildOnSL=false run (or a restored state) do not
	// cause SZ to flicker or display a stale boundary.
	for _, slot := range slots {
		delete(sr.matrixWaitingSlots, slot)
	}

	sr.info(ctx, fmt.Sprintf("Перестройка сетки от SZ завершена: anchor=%.4f, размещено=%d", anchor, placed))
}

// restoreMatrixWaitingSlots derives waiting-slot state from sr.levels after a service restart.
// A slot is "waiting" if it has an sl_closed level but no active (pending/placed/filled) level.
// Levels are loaded ORDER BY level_idx ASC, so iterating in order means the last sl_closed entry
// for a given slot wins (most recent SL trigger price).
// Must be called with sr.mu held.
func (sr *StrategyRunner) restoreMatrixWaitingSlots() {
	activeSlots := map[int]bool{}
	slClosedSlots := map[int]float64{} // slot → SL trigger price (from sl_price column)
	for _, l := range sr.levels {
		if l.Slot == nil {
			continue
		}
		slot := *l.Slot
		// Positive slots always tracked; slot 0 only when RebuildFromEntry is enabled.
		if slot < 0 || (slot == 0 && !sr.strategy.RebuildFromEntry) {
			continue
		}
		switch l.Status {
		case LevelPending, LevelPlaced, LevelFilled:
			activeSlots[slot] = true
		case LevelSLClosed:
			// sl_price is persisted when the SL order is placed and not cleared on fill,
			// so l.SLPrice is non-zero for any level closed by a proper SL order.
			slClosedSlots[slot] = l.SLPrice
		}
	}
	sr.matrixWaitingSlots = make(map[int]float64)
	for slot, slPrice := range slClosedSlots {
		if !activeSlots[slot] {
			sr.matrixWaitingSlots[slot] = slPrice
			log.Printf("strategy %s: restored waiting slot L(%d) (SL trigger %.4f)", sr.strategy.ID, slot, slPrice)
		}
	}
	// Restore matrixLastSLSlot to the minimum waiting slot.
	// For a typical SHORT/LONG grid, the lowest slot number is the one that was stopped most
	// recently (it is closest to the entry price and fires last as price moves against the trade).
	// Using the minimum gives deterministic SZ display after a service restart.
	sr.matrixLastSLSlot = 0
	for slot := range sr.matrixWaitingSlots {
		if sr.matrixLastSLSlot == 0 || slot < sr.matrixLastSLSlot {
			sr.matrixLastSLSlot = slot
		}
	}
}
