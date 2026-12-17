package main

import (
	"slices"
	"testing"
)

func TestPaperBotTracksHedgeAndNetResult(t *testing.T) {
	var state paperBotState
	var actions []string
	var tradeResult float64
	fill := func(action string, price, qty, fee float64, pnl *float64) error {
		actions = append(actions, action)
		if price <= 0 || qty <= 0 || fee <= 0 {
			t.Fatalf("invalid virtual fill: %s %f %f %f", action, price, qty, fee)
		}
		if pnl != nil {
			tradeResult = *pnl
		}
		return nil
	}
	for _, prices := range [][2]float64{{100, 99}, {98, 99}, {96, 98}, {125, 100}} {
		if err := state.evaluate(1000, "BTCUSDT", prices[0], prices[1], fill); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"main_open", "hedge_open", "hedge_add", "main_close", "hedge_close"}
	if !slices.Equal(actions, want) {
		t.Fatalf("fills=%v, want %v", actions, want)
	}
	if state.Trades != 1 || state.Wins != 1 || state.Realized <= 0 ||
		state.Realized != tradeResult || state.Unrealized != 0 ||
		state.MainQty != 0 || state.HedgeQty != 0 || state.Drawdown <= 0 {
		t.Fatalf("unexpected closed state: %+v", state)
	}
}
