package legacyimport

import "testing"

func TestBuildPlanMapsKilmaniAVAXRolesAndMatrixLevels(t *testing.T) {
	main := LegacyParam{
		ID: 13193, Symbol: "AVAXUSDT", TradeSide: 1, IsSafeMode: false,
		TradeUSD: 8, Leverage: 20, MarginType: "CROSSED",
		TradePyramid: "1-1-3-6", PyramidSteps: "0-1,5-3-6",
		TakeProfitType: 2, TakeProfit1: 1.4, TakeProfit2: 0.3,
	}
	hedge := LegacyParam{ID: 13192, Symbol: "AVAXUSDT", TradeSide: -1, IsSafeMode: true, TradeUSD: 8, Leverage: 20, MarginType: "CROSSED"}
	safe := SafeMode{
		TradeLine:         map[string]string{"step0": "15", "step1": "15", "step2": "20", "step3": "20", "step4": "50", "step5": "70", "stepm1": "20", "stepm2": "20"},
		StepsLine:         map[string]string{"step0": "0", "step1": "2", "step2": "2", "step3": "2", "step4": "2", "step5": "3", "stepm1": "-3", "stepm2": "-7"},
		StepsStopPartLine: map[string]string{"step5": "-1.5"},
		StepsStopLine:     map[string]string{"step1": "0.5", "step2": "0.5", "step3": "0.5", "step4": "0.5", "step5": "0.5"},
		TriggerStopLine:   map[string]string{"step1": "1.5", "step2": "1.5", "step3": "1.5", "step4": "1.5", "step5": "1.5"},
		TakeProfitLine:    map[string]string{"stepm1": "0.5", "stepm2": "0.5"},
		SafeZoneLine:      map[string]string{"step1": "1.5", "step2": "1.5", "step3": "1.5", "step4": "1.5", "step5": "1.5"},
	}
	snapshot := Snapshot{
		User:    LegacyUser{ID: 145, Username: "Kilmani", Email: "kilmani@example.com", PasswordHash: "$2y$legacy"},
		Account: LegacyAccount{ID: 299, BrokerID: 2, Title: "Bybit", Enabled: true, APIKey: "secret-key", APISecret: "secret-value"},
		Main:    main, Hedge: hedge, SafeMode: safe,
		Positions: []LivePosition{{Symbol: "AVAXUSDT", Side: "Buy", Size: "12.7", EntryPrice: "8.21", PositionIdx: 1}, {Symbol: "AVAXUSDT", Side: "Sell", Size: "5.6", EntryPrice: "5.54", PositionIdx: 2}},
		Orders: []LegacyOrder{{ID: 1, ParamID: 13192, Symbol: "AVAXUSDT", Side: "BUY", OrigQty: 0}},
	}
	plan, err := BuildPlan(snapshot)
	if err != nil {
		t.Fatalf("BuildPlan: %v", err)
	}
	if plan.Main.Direction != "long" || plan.Main.StrategyType != "grid" || !plan.Main.HedgeMode || len(plan.Main.Steps) != 4 {
		t.Fatalf("unexpected main mapping: %+v", plan.Main)
	}
	if plan.Main.Steps[1].PriceMovePct != 1.5 || plan.Main.Steps[2].SizePct != 300 || !plan.Main.TrailingStopEnabled {
		t.Fatalf("unexpected main steps/exit: %+v", plan.Main)
	}
	if plan.Hedge.Direction != "short" || plan.Hedge.StrategyType != "matrix" || !plan.Hedge.SizeAsMain {
		t.Fatalf("unexpected hedge mapping: %+v", plan.Hedge)
	}
	if plan.Hedge.MatrixEntry.SizePct != 15 || len(plan.Hedge.MatrixLevels) != 7 {
		t.Fatalf("unexpected matrix levels: entry=%+v levels=%+v", plan.Hedge.MatrixEntry, plan.Hedge.MatrixLevels)
	}
	if number(plan.Hedge.MatrixLevels[0].SafeZonePct) != 1.5 || number(plan.Hedge.MatrixLevels[4].StopPct) != -1.5 || number(plan.Hedge.MatrixLevels[5].TPPct) != 0.5 {
		t.Fatalf("unexpected Matrix safety/exit mapping: %+v", plan.Hedge.MatrixLevels)
	}
	if plan.LiveAdoptions[0].StrategyRole != "main" || plan.LiveAdoptions[0].Size != "12.7" || plan.LiveAdoptions[1].StrategyRole != "hedge" {
		t.Fatalf("unexpected live position adoption: %+v", plan.LiveAdoptions)
	}
	if plan.OrderTotal != 1 || plan.ZeroQtyOrders != 1 || plan.OrderCounts[0].Status != "LegacyUnknown" {
		t.Fatalf("empty technical order row was not retained safely: %+v", plan)
	}
	if got := plan.ReportJSON(); got == "" || containsAny(got, "secret-key", "secret-value", "$2y$legacy") {
		t.Fatalf("dry-run report is empty or contains secrets: %s", got)
	}

	snapshot.Orders[0].ExecutedQty = 0.1
	if _, err := BuildPlan(snapshot); err == nil {
		t.Fatal("BuildPlan accepted zero original quantity with an execution")
	}
}

func number(v *float64) float64 {
	if v == nil {
		return 0
	}
	return *v
}

func TestBuildPlanRejectsWrongScope(t *testing.T) {
	_, err := BuildPlan(Snapshot{Account: LegacyAccount{ID: 300, APIKey: "k", APISecret: "s"}})
	if err == nil {
		t.Fatal("BuildPlan accepted an account outside the approved pilot scope")
	}
}

func containsAny(s string, values ...string) bool {
	for _, value := range values {
		if value != "" && len(s) >= len(value) && contains(s, value) {
			return true
		}
	}
	return false
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
