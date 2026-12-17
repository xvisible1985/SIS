package strategy

import (
	"fmt"
	"math"
	"strconv"
	"time"

	"sis/pkg/trader"
)

// StructureEntryPlan preserves the breakout candle and pivot stop selected before
// entry. The fill and take profit are set together after the entry is confirmed.
type StructureEntryPlan struct {
	SignalCandleAt  time.Time `json:"signal_candle_at"`
	StopPrice       float64   `json:"stop_price"`
	RiskReward      float64   `json:"risk_reward"`
	TickSize        float64   `json:"tick_size"`
	TakeProfitPrice *float64  `json:"take_profit_price,omitempty"`
	FillPrice       *float64  `json:"fill_price,omitempty"`
	FillQty         *float64  `json:"fill_qty,omitempty"`
}

type StructureExit string

const (
	StructureExitNone       StructureExit = ""
	StructureExitStop       StructureExit = "sl"
	StructureExitTakeProfit StructureExit = "tp"
	StructureExitManual     StructureExit = "manual"
)

func positiveStructureValue(value float64) bool {
	return value > 0 && !math.IsInf(value, 0)
}

// ValidateEntry checks that the price and the immutable stop are usable for a
// single-direction entry. Call again using the actual executable quote before
// committing a paper order and use ConfirmFill for the final target.
func (p StructureEntryPlan) ValidateEntry(direction Direction, referencePrice float64) error {
	if p.SignalCandleAt.IsZero() || !positiveStructureValue(p.StopPrice) ||
		!positiveStructureValue(p.RiskReward) || !positiveStructureValue(p.TickSize) ||
		!positiveStructureValue(referencePrice) {
		return fmt.Errorf("invalid structure entry plan or reference price")
	}
	switch direction {
	case DirectionLong:
		if p.StopPrice >= referencePrice {
			return fmt.Errorf("long structure stop must be below entry price")
		}
	case DirectionShort:
		if p.StopPrice <= referencePrice {
			return fmt.Errorf("short structure stop must be above entry price")
		}
	default:
		return fmt.Errorf("unsupported structure entry direction %q", direction)
	}
	return nil
}

// ConfirmFill calculates the tick-rounded take profit from the confirmed fill.
// The copy can be persisted with the fill and open position in one transaction.
// Repeating the same confirmation is safe and a different fill is rejected.
func (p StructureEntryPlan) ConfirmFill(direction Direction, fillPrice, fillQty float64) (StructureEntryPlan, error) {
	if err := p.ValidateEntry(direction, fillPrice); err != nil {
		return StructureEntryPlan{}, err
	}
	if !positiveStructureValue(fillQty) {
		return StructureEntryPlan{}, fmt.Errorf("invalid structure entry fill quantity")
	}
	rawTarget := fillPrice + p.RiskReward*(fillPrice-p.StopPrice)
	if !positiveStructureValue(rawTarget) {
		return StructureEntryPlan{}, fmt.Errorf("invalid structure take-profit price")
	}
	target, err := strconv.ParseFloat(trader.FormatPrice(rawTarget, p.TickSize), 64)
	if err != nil || !positiveStructureValue(target) ||
		(direction == DirectionLong && target <= fillPrice) ||
		(direction == DirectionShort && target >= fillPrice) {
		return StructureEntryPlan{}, fmt.Errorf("rounded take-profit price must be on the profitable side of the fill")
	}

	if p.FillPrice != nil || p.FillQty != nil || p.TakeProfitPrice != nil {
		if p.FillPrice != nil && *p.FillPrice == fillPrice && p.FillQty != nil && *p.FillQty == fillQty &&
			p.TakeProfitPrice != nil && *p.TakeProfitPrice == target {
			return p, nil
		}
		return StructureEntryPlan{}, fmt.Errorf("structure plan already contains different fill or target data")
	}
	p.FillPrice, p.FillQty, p.TakeProfitPrice = &fillPrice, &fillQty, &target
	return p, nil
}

// TriggeredExit checks a confirmed position against a subsequent candle. With
// only OHLC data, if both prices are touched, stop loss takes precedence.
func (p StructureEntryPlan) TriggeredExit(direction Direction, high, low float64) StructureExit {
	if p.FillPrice == nil || p.FillQty == nil || p.TakeProfitPrice == nil ||
		!positiveStructureValue(high) || !positiveStructureValue(low) || high < low {
		return StructureExitNone
	}
	switch direction {
	case DirectionLong:
		if low <= p.StopPrice {
			return StructureExitStop
		}
		if high >= *p.TakeProfitPrice {
			return StructureExitTakeProfit
		}
	case DirectionShort:
		if high >= p.StopPrice {
			return StructureExitStop
		}
		if low <= *p.TakeProfitPrice {
			return StructureExitTakeProfit
		}
	}
	return StructureExitNone
}
