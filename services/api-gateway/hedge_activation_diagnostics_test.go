package main

import "testing"

func TestHedgeActivationDiagnosticReportsConfiguredThreshold(t *testing.T) {
	pos := hedgePosInfo{Symbol: "BTCUSDT", Side: "Buy", EntryPrice: 100, MarkPrice: 97, UnrealisedPnl: -6}
	cfg := botCfgJSON{HedgeActType: 1, HedgeActValue: -2}
	check := newHedgeActivationCheck(pos.Symbol, "long", cfg)
	check.recordThreshold(pos, cfg, true)
	if check.Actual == nil || *check.Actual != -3 || check.Threshold == nil || *check.Threshold != -2 || check.Unit != "%" {
		t.Fatalf("unexpected drawdown diagnostic: %+v", check)
	}
	cfg.HedgeActType = 2
	check.recordThreshold(pos, cfg, false)
	if check.Actual == nil || *check.Actual != -6 || check.Unit != "USDT" || check.ThresholdResult != "not_met" {
		t.Fatalf("unexpected PnL diagnostic: %+v", check)
	}
}
