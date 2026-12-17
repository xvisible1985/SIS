package main

import (
	"testing"

	"sis/pkg/signal"
)

func TestStructureBotTimeframeIsPerBot(t *testing.T) {
	newConfig := func(tf string) botCfgJSON {
		return botCfgJSON{BotKind: "signal", Direction: "short", ActivationSignals: []botSignalRef{
			{Name: signal.StructureBreakShortName, Params: map[string]interface{}{"tf": tf}},
		}}
	}
	for _, tf := range []string{"60", "240"} {
		cfg := newConfig(tf)
		if err := cfg.validateStructureSignal(); err != nil {
			t.Fatal(err)
		}
		sc, _ := cfg.structureSignal()
		if got := signal.StructureBreakTimeframe(sc); got != tf {
			t.Fatalf("timeframe = %s, want %s", got, tf)
		}
	}
	if err := newConfig("7").validateStructureSignal(); err == nil {
		t.Fatal("invalid timeframe accepted")
	}
}

func TestStructureBotMinimumGrowthValidation(t *testing.T) {
	for _, tc := range []struct {
		value any
		valid bool
	}{{0.0, true}, {2.5, true}, {-1.0, false}, {"2.5", false}, {nil, false}} {
		cfg := botCfgJSON{BotKind: "signal", Direction: "short", ActivationSignals: []botSignalRef{
			{Name: signal.StructureBreakShortName, Params: map[string]any{"min_trend_growth_pct": tc.value}},
		}}
		if err := cfg.validateStructureSignal(); (err == nil) != tc.valid {
			t.Errorf("minimum %v: got %v, valid=%v", tc.value, err, tc.valid)
		}
	}
}

func TestEstimateStructureLevelsBySymbol(t *testing.T) {
	a := estimateStructureLevels(signal.StructureBreak{CandleTime: 123, Close: 90, PivotHigh: 100}, 0.1, 1)
	b := estimateStructureLevels(signal.StructureBreak{CandleTime: 123, Close: 198, PivotHigh: 200}, 0.5, 1)
	if a == nil || a.StopPrice != 100.1 || a.EstimatedTP != 79.9 {
		t.Fatalf("unexpected first symbol estimate: %+v", a)
	}
	if b == nil || b.StopPrice != 200.5 || b.EstimatedTP != 195.5 {
		t.Fatalf("unexpected second symbol estimate: %+v", b)
	}
}
