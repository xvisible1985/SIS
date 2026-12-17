package strategy

import (
	"context"
	"fmt"
	"testing"
	"time"

	"sis/pkg/trader"
)

func TestMatrixInsufficientBalanceBlocksEntriesUntilFundsRecover(t *testing.T) {
	ctx := context.Background()
	ar := &AccountRunner{risk: accountRiskState{available: 2, updatedAt: time.Now(), guardDisabled: true}}
	sr := &StrategyRunner{runner: ar, strategy: Strategy{Leverage: 10}}
	req := trader.OrderRequest{Qty: "10"}
	err := fmt.Errorf("bybit: retCode=110007: ab not enough for new order")
	if !sr.pauseMatrixEntriesOnBalanceError(ctx, err, req, 10) || !ar.matrixEntriesPaused() {
		t.Fatal("110007 did not pause entry on the account")
	}
	if allowed, _ := ar.riskGate("ARIAUSDT", 1, 100); allowed {
		t.Fatal("manual risk configuration bypassed the balance pause")
	}
	for _, available := range []float64{2, 9.99} {
		ar.observeMatrixBalance(ctx, available, ar.matrixBalancePause.RejectedAt.Add(time.Second))
		if !ar.matrixEntriesPaused() {
			t.Fatalf("reopened at insufficient margin %v", available)
		}
	}
	ar.observeMatrixBalance(ctx, 10.01, ar.matrixBalancePause.RejectedAt.Add(time.Second))
	if ar.matrixEntriesPaused() {
		t.Fatal("sufficient additional margin did not resume entries")
	}
}

func TestMatrixBalancePauseWaitsForFreshIncreaseWhenSnapshotMissing(t *testing.T) {
	ctx := context.Background()
	ar := &AccountRunner{}
	sr := &StrategyRunner{runner: ar, strategy: Strategy{Leverage: 10}}
	if sr.pauseMatrixEntriesOnBalanceError(ctx, fmt.Errorf("network timeout"), trader.OrderRequest{}, 10) {
		t.Fatal("non-balance error was swallowed")
	}
	stale := time.Now().Add(-time.Second)
	sr.pauseMatrixEntriesOnBalanceError(ctx, fmt.Errorf("retCode=110007"), trader.OrderRequest{Qty: "1"}, 10)
	ar.observeMatrixBalance(ctx, 2, stale)
	ar.observeMatrixBalance(ctx, 3, ar.matrixBalancePause.RejectedAt.Add(time.Second))
	ar.observeMatrixBalance(ctx, 3, ar.matrixBalancePause.RejectedAt.Add(time.Second))
	if !ar.matrixEntriesPaused() {
		t.Fatal("unchanged or stale balance lifted the pause")
	}
	ar.observeMatrixBalance(ctx, 3.02, ar.matrixBalancePause.RejectedAt.Add(time.Second))
	if ar.matrixEntriesPaused() {
		t.Fatal("fresh increase did not lift the pause")
	}
}

func TestMatrixInsufficientBalanceSkipsExchangeRetries(t *testing.T) {
	ctx := context.Background()
	fake := &fakeExchange{}
	fake.placeOrderQ.push(trader.OrderResult{}, fmt.Errorf("bybit: retCode=110007: ab not enough for new order"))
	ar := &AccountRunner{
		exchange:   fake,
		orderIndex: map[string]orderRef{},
		risk:       accountRiskState{available: 12, updatedAt: time.Now()},
	}
	sr := &StrategyRunner{
		runner:   ar,
		strategy: Strategy{ID: "12345678", Symbol: "ARIAUSDT", Category: "linear", Leverage: 10},
		cycle:    &Cycle{CycleNum: 1},
	}
	level := &GridLevel{Qty: "10", Side: "Buy", TargetPrice: 10, Status: LevelPending}
	for i := 0; i < 10; i++ {
		sr.matrixTriggerVirtualLevel(ctx, level)
	}
	if len(fake.placeOrderCalls) != 1 || level.Status != LevelPending {
		t.Fatalf("got %d exchange calls and level state %v, want one attempt and pending", len(fake.placeOrderCalls), level.Status)
	}

	sampledAt := ar.matrixBalancePause.RejectedAt.Add(time.Second)
	ar.observeMatrixBalance(ctx, 1, sampledAt)
	ar.observeMatrixBalance(ctx, 10.01, sampledAt.Add(time.Second))
	if ar.matrixEntriesPaused() {
		t.Fatal("fresh margin above the order minimum did not resume entries after a stale higher baseline")
	}
}
