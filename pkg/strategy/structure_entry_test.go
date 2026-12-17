package strategy

import (
	"math"
	"testing"
	"time"
)

func TestStructureEntryPlanUsesConfirmedFill(t *testing.T) {
	initial := StructureEntryPlan{SignalCandleAt: time.Unix(1_800_000_000, 0), StopPrice: 95, RiskReward: 2, TickSize: 0.1}
	if err := initial.ValidateEntry(DirectionLong, 100); err != nil {
		t.Fatal(err)
	}
	filled, err := initial.ConfirmFill(DirectionLong, 101, 2.5)
	if err != nil {
		t.Fatal(err)
	}
	if filled.TakeProfitPrice == nil || *filled.TakeProfitPrice != 113 || filled.FillPrice == nil || *filled.FillPrice != 101 || filled.FillQty == nil || *filled.FillQty != 2.5 {
		t.Fatalf("unexpected finalized plan: %+v", filled)
	}
	if initial.TakeProfitPrice != nil || filled.StopPrice != initial.StopPrice {
		t.Fatal("confirmation must retain the immutable stop and leave the initial plan untouched")
	}
	replayed, err := filled.ConfirmFill(DirectionLong, 101, 2.5)
	if err != nil || *replayed.TakeProfitPrice != 113 {
		t.Fatalf("replayed fill changed the plan: %+v %v", replayed, err)
	}
	if _, err := filled.ConfirmFill(DirectionLong, 100, 2.5); err == nil {
		t.Fatal("a different fill must not overwrite a finalized plan")
	}
}

func TestStructureEntryPlanRejectsInvalidOrCrossedProtection(t *testing.T) {
	long := StructureEntryPlan{SignalCandleAt: time.Unix(1_800_000_000, 0), StopPrice: 95, RiskReward: 2, TickSize: 0.1}
	if _, err := long.ConfirmFill(DirectionLong, 95, 1); err == nil {
		t.Fatal("a fill on the stop cannot produce protected risk")
	}
	short := long
	short.StopPrice = 105
	if _, err := short.ConfirmFill(DirectionShort, 20, 1); err == nil {
		t.Fatal("nonpositive short target must be rejected")
	}
	for _, invalid := range []float64{0, math.NaN(), math.Inf(1)} {
		if _, err := long.ConfirmFill(DirectionLong, 100, invalid); err == nil {
			t.Fatalf("accepted quantity %g", invalid)
		}
	}
}

func TestStructureEntryPlanChecksStopsBeforeTargets(t *testing.T) {
	initial := StructureEntryPlan{SignalCandleAt: time.Unix(1_800_000_000, 0), StopPrice: 95, RiskReward: 2, TickSize: 0.1}
	long, err := initial.ConfirmFill(DirectionLong, 100, 1)
	if err != nil {
		t.Fatal(err)
	}
	if got := long.TriggeredExit(DirectionLong, 111, 94); got != StructureExitStop {
		t.Fatalf("ambiguous candle got %q", got)
	}
	if got := long.TriggeredExit(DirectionLong, 110, 96); got != StructureExitTakeProfit {
		t.Fatalf("target-touch candle got %q", got)
	}
	initial.StopPrice = 105
	short, err := initial.ConfirmFill(DirectionShort, 100, 1)
	if err != nil {
		t.Fatal(err)
	}
	if got := short.TriggeredExit(DirectionShort, 105, 89); got != StructureExitStop {
		t.Fatalf("ambiguous short candle got %q", got)
	}
	if got := short.TriggeredExit(DirectionShort, 104, 90); got != StructureExitTakeProfit {
		t.Fatalf("short target-touch candle got %q", got)
	}
}

func TestStructureEntryPlansRoundIndependentTargets(t *testing.T) {
	signalAt := time.Unix(1_800_000_000, 0)
	alpha := StructureEntryPlan{SignalCandleAt: signalAt, StopPrice: 123.25, RiskReward: 1, TickSize: 0.25}
	beta := StructureEntryPlan{SignalCandleAt: signalAt, StopPrice: 1.03, RiskReward: 1, TickSize: 0.01}
	a, err := alpha.ConfirmFill(DirectionLong, 124.12, 1)
	if err != nil {
		t.Fatal(err)
	}
	b, err := beta.ConfirmFill(DirectionShort, 0.975, 1)
	if err != nil {
		t.Fatal(err)
	}
	if *a.TakeProfitPrice != 125 || math.Abs(*b.TakeProfitPrice-0.92) > 1e-10 {
		t.Fatalf("targets = %g and %g; want 125 and 0.92", *a.TakeProfitPrice, *b.TakeProfitPrice)
	}
	if a.StopPrice != 123.25 || b.StopPrice != 1.03 {
		t.Fatal("rounding a target changed a pivot stop")
	}

	tooClose := StructureEntryPlan{SignalCandleAt: signalAt, StopPrice: 99.95, RiskReward: 1, TickSize: 1}
	if _, err := tooClose.ConfirmFill(DirectionLong, 100, 1); err == nil {
		t.Fatal("a rounded target at the fill cannot produce a profit")
	}
}
