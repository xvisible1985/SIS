package strategy

import (
	"context"
	"errors"
	"testing"
	"time"

	"sis/pkg/trader"
)

type structureTestExchange struct {
	positions       []trader.Position
	positionError   error
	orders          []trader.Order
	byLink          map[string]trader.Order
	lookupError     error
	placementError  error
	requests        []trader.OrderRequest
	protectionCalls [][2]string
	beforePlace     func()
	beforeProtect   func()
}

func (e *structureTestExchange) SetLeverage(context.Context, trader.LeverageRequest) error {
	return nil
}

func (e *structureTestExchange) SwitchPositionMode(context.Context, string, string, int) error {
	return nil
}

func (e *structureTestExchange) GetMarkPrice(context.Context, string, string) (float64, error) {
	return 100, nil
}

func (e *structureTestExchange) FetchPositionBySymbol(context.Context, string, string) ([]trader.Position, error) {
	return e.positions, e.positionError
}

func (e *structureTestExchange) FetchOpenOrdersForSymbolAll(context.Context, string, string) ([]trader.Order, error) {
	return e.orders, nil
}

func (e *structureTestExchange) FetchOrderByLinkId(_ context.Context, _, _, link string) (trader.Order, bool, error) {
	return e.byLink[link], false, e.lookupError
}

func (e *structureTestExchange) PlaceOrderREST(_ context.Context, req trader.OrderRequest) (trader.OrderResult, error) {
	if e.beforePlace != nil {
		e.beforePlace()
	}
	e.requests = append(e.requests, req)
	return trader.OrderResult{}, e.placementError
}

func (e *structureTestExchange) SetStructureProtection(_ context.Context, _ string, _ int, sl, tp string) error {
	if e.beforeProtect != nil {
		e.beforeProtect()
	}
	e.protectionCalls = append(e.protectionCalls, [2]string{sl, tp})
	return nil
}

func structureTestTrade() StructureTrade {
	return StructureTrade{
		Symbol: "BTCUSDT", EntryLink: "structure-entry-example", Qty: "4", PositionIdx: 2,
		CreatedAt: time.Now(), State: "queued",
		Plan: StructureEntryPlan{SignalCandleAt: time.Now().Add(-4 * time.Hour), StopPrice: 110, RiskReward: 2, TickSize: 1},
	}
}

func structureTestEntryOrder(status, size string) trader.Order {
	return trader.Order{Symbol: "BTCUSDT", OrderLinkId: "structure-entry-example", OrderId: "entry-1",
		Side: "Sell", AvgPrice: "100", CumExecQty: size, OrderStatus: status}
}

func structureTestPosition(size, entry, mark, sl, tp string) trader.Position {
	return trader.Position{Symbol: "BTCUSDT", PositionIdx: 2, Side: "Sell", Size: size,
		EntryPrice: entry, MarkPrice: mark, StopLoss: sl, TakeProfit: tp}
}

func TestStructureTradePersistsIntentBeforeSubmission(t *testing.T) {
	ctx := context.Background()
	trade := structureTestTrade()
	ex := &structureTestExchange{placementError: errors.New("request timed out")}
	ex.beforePlace = func() {
		if trade.State != "submitting" {
			t.Fatalf("submit called before durable intent: %+v", trade)
		}
	}
	saveErr := errors.New("commit failed")
	if err := AdvanceStructureTrade(ctx, ex, trade, func(StructureTrade) error { return saveErr }); !errors.Is(err, saveErr) {
		t.Fatalf("save failure: %v", err)
	}
	if len(ex.requests) != 0 {
		t.Fatal("sent despite failure to save")
	}
	save := func(next StructureTrade) error { trade = next; return nil }
	_ = AdvanceStructureTrade(ctx, ex, trade, save)
	if len(ex.requests) != 1 {
		t.Fatalf("got %d requests, want one", len(ex.requests))
	}
	req := ex.requests[0]
	if req.OrderLinkId != trade.EntryLink || req.StopLoss != "110" || req.SLTriggerBy != "MarkPrice" ||
		req.TPSLMode != "Full" || req.SLOrderType != "Market" || req.ReduceOnly || req.Side != "Sell" {
		t.Fatalf("missing stable link or attached native stop: %+v", req)
	}

	ex.lookupError = errors.New("order not visible yet")
	_ = AdvanceStructureTrade(ctx, ex, trade, save)
	if len(ex.requests) != 1 || trade.State != "submitting" {
		t.Fatalf("uncertain submission was abandoned or replayed: requests=%+v trade=%+v", ex.requests, trade)
	}
}

func TestStructureTradeReleasesSlotOnConfirmedExchangeRejection(t *testing.T) {
	trade := structureTestTrade()
	ex := &structureTestExchange{placementError: &trader.BybitAPIError{Code: 110007, Message: "insufficient balance"}}
	err := AdvanceStructureTrade(context.Background(), ex, trade, func(next StructureTrade) error {
		trade = next
		return nil
	})
	if err != nil || trade.State != StructureTradeFailed || len(ex.requests) != 1 {
		t.Fatalf("confirmed rejection: state=%s requests=%d error=%v", trade.State, len(ex.requests), err)
	}
}

func TestStructureTradePartialTerminalFillAndNativeProtection(t *testing.T) {
	ctx := context.Background()
	trade := structureTestTrade()
	trade.State = "submitting"
	ex := &structureTestExchange{byLink: map[string]trader.Order{trade.EntryLink: structureTestEntryOrder("PartiallyFilled", "2")}}
	save := func(next StructureTrade) error { trade = next; return nil }

	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil || trade.State != "submitting" {
		t.Fatalf("open partial execution advanced: trade=%+v err=%v", trade, err)
	}
	ex.byLink[trade.EntryLink] = structureTestEntryOrder("Cancelled", "2")
	ex.positions = []trader.Position{structureTestPosition("2", "100", "95", "", "")}
	ex.beforeProtect = func() {
		if trade.State != "live" || trade.Plan.TakeProfitPrice == nil || *trade.Plan.TakeProfitPrice != 80 {
			t.Fatalf("protection called before target persisted: %+v", trade)
		}
	}
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil {
		t.Fatal(err)
	}
	if *trade.Plan.FillQty != 2 || *trade.Plan.FillPrice != 100 || len(ex.protectionCalls) != 1 || ex.protectionCalls[0] != [2]string{"110", "80"} {
		t.Fatalf("actual fill or protection wrong: trade=%+v calls=%+v", trade, ex.protectionCalls)
	}
	ex.positions[0].Size = "3"
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err == nil || len(ex.protectionCalls) != 1 {
		t.Fatalf("unrelated exposure was accepted: err=%v calls=%+v", err, ex.protectionCalls)
	}
	ex.positions = nil
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil || trade.State != "closed" {
		t.Fatalf("confirmed position did not close: trade=%+v err=%v", trade, err)
	}
}

func TestStructureTradeStaleQueueAndPositionTransportError(t *testing.T) {
	trade := structureTestTrade()
	ex := &structureTestExchange{positionError: errors.New("position API unavailable")}
	save := func(next StructureTrade) error { trade = next; return nil }
	if err := AdvanceStructureTrade(context.Background(), ex, trade, save); err == nil || trade.State != "queued" || len(ex.requests) != 0 {
		t.Fatalf("preflight API failure ignored: trade=%+v err=%v", trade, err)
	}
	trade.CreatedAt = time.Now().Add(-5 * time.Minute)
	if err := AdvanceStructureTrade(context.Background(), ex, trade, save); err != nil || trade.State != "failed" || len(ex.requests) != 0 {
		t.Fatalf("stale trade remains eligible: trade=%+v err=%v", trade, err)
	}
}

func TestStructureTradeCrossedTargetDurablySubmitsReduceOnly(t *testing.T) {
	ctx := context.Background()
	trade := structureTestTrade()
	trade.State = "submitting"
	ex := &structureTestExchange{byLink: map[string]trader.Order{trade.EntryLink: structureTestEntryOrder("Filled", "4")}}
	save := func(next StructureTrade) error { trade = next; return nil }
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil || trade.State != "live" {
		t.Fatalf("reported fill with temporarily flat position was lost: trade=%+v err=%v", trade, err)
	}

	ex.positions = []trader.Position{structureTestPosition("4", "100", "79", "110", "")}
	ex.beforePlace = func() {
		if trade.ExitLink == "" || trade.ExitReason != StructureExitTakeProfit {
			t.Fatalf("exit before durable intent: %+v", trade)
		}
	}
	ex.placementError = errors.New("connection dropped")
	_ = AdvanceStructureTrade(ctx, ex, trade, save)
	if len(ex.requests) != 1 {
		t.Fatalf("exit request count = %d", len(ex.requests))
	}
	req := ex.requests[0]
	if !req.ReduceOnly || req.Side != "Buy" || req.Qty != "4" || req.PositionIdx != 2 || req.OrderLinkId != trade.ExitLink || req.OrderLinkId == trade.EntryLink {
		t.Fatalf("bad exit request: %+v", req)
	}
	ex.lookupError = errors.New("not visible")
	_ = AdvanceStructureTrade(ctx, ex, trade, save)
	if len(ex.requests) != 1 || trade.State != "live" {
		t.Fatalf("uncertain exit was abandoned or replayed: requests=%+v trade=%+v", ex.requests, trade)
	}
}

func TestStructureTradeDoesNotKeepPreviewTargetWhenActualFillIsInvalid(t *testing.T) {
	trade := structureTestTrade()
	trade.State = "submitting"
	preview, err := trade.Plan.ConfirmFill(DirectionShort, 100, 4)
	if err != nil {
		t.Fatal(err)
	}
	trade.Plan = preview
	order := structureTestEntryOrder("Filled", "4")
	order.AvgPrice = "25"
	ex := &structureTestExchange{byLink: map[string]trader.Order{trade.EntryLink: order}}
	save := func(next StructureTrade) error { trade = next; return nil }

	if err := AdvanceStructureTrade(context.Background(), ex, trade, save); err != nil {
		t.Fatal(err)
	}
	if trade.State != "live" || trade.Plan.TakeProfitPrice != nil ||
		trade.Plan.FillPrice == nil || *trade.Plan.FillPrice != 25 || trade.FailureReason == "" {
		t.Fatalf("invalid actual fill inherited an estimate: %+v", trade)
	}
}

func TestStructureTradeReconcilesTerminalPartialExitBeforeRetryingResidual(t *testing.T) {
	ctx := context.Background()
	trade := structureTestTrade()
	trade.State, trade.LiveAt, trade.PositionSeen = "live", time.Now(), true
	plan, err := trade.Plan.ConfirmFill(DirectionShort, 100, 4)
	if err != nil {
		t.Fatal(err)
	}
	trade.Plan = plan
	ex := &structureTestExchange{
		byLink:    map[string]trader.Order{},
		positions: []trader.Position{structureTestPosition("4", "100", "79", "110", "")},
	}
	save := func(next StructureTrade) error { trade = next; return nil }
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil {
		t.Fatal(err)
	}
	firstExit := trade.ExitLink
	ex.byLink[firstExit] = trader.Order{
		Symbol: trade.Symbol, OrderLinkId: firstExit, OrderId: "exit-1", Side: "Buy",
		OrderStatus: "Cancelled", CumExecQty: "1",
	}
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err == nil || len(ex.requests) != 1 || trade.ExitedQty != 1 {
		t.Fatalf("second exit submitted before position updates: trade=%+v err=%v requests=%+v", trade, err, ex.requests)
	}
	ex.positions[0].Size = "3"
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil {
		t.Fatal(err)
	}
	if len(ex.requests) != 2 || ex.requests[1].Qty != "3" || trade.ExitLink == firstExit {
		t.Fatalf("residual exit was not reconciled: trade=%+v requests=%+v", trade, ex.requests)
	}
}

func TestStructureTradeManualCloseIsDurableAndReduceOnly(t *testing.T) {
	ctx := context.Background()
	trade := structureTestTrade()
	trade.State, trade.LiveAt, trade.PositionSeen = StructureTradeLive, time.Now(), true
	plan, err := trade.Plan.ConfirmFill(DirectionShort, 100, 4)
	if err != nil {
		t.Fatal(err)
	}
	trade.Plan, trade.CloseRequested = plan, true
	ex := &structureTestExchange{
		byLink:    map[string]trader.Order{},
		positions: []trader.Position{structureTestPosition("5", "100", "95", "110", "80")},
	}
	save := func(next StructureTrade) error { trade = next; return nil }
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err == nil || len(ex.requests) != 0 {
		t.Fatalf("close touched a changed position: requests=%+v err=%v", ex.requests, err)
	}
	ex.positions[0].Size = "4"
	saveErr := errors.New("commit failed")
	if err := AdvanceStructureTrade(ctx, ex, trade, func(StructureTrade) error { return saveErr }); !errors.Is(err, saveErr) || len(ex.requests) != 0 {
		t.Fatalf("close ignored the failed commit: requests=%+v err=%v", ex.requests, err)
	}
	ex.beforePlace = func() {
		if trade.ExitLink == "" || trade.ExitReason != StructureExitManual {
			t.Fatalf("manual close submitted before saving the exit: %+v", trade)
		}
	}
	ex.placementError = errors.New("acknowledgement lost")
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err == nil || len(ex.requests) != 1 || len(ex.protectionCalls) != 0 {
		t.Fatalf("manual close failed to preserve native protection: orders=%+v protection=%+v err=%v", ex.requests, ex.protectionCalls, err)
	}
	req := ex.requests[0]
	if !req.ReduceOnly || req.Side != "Buy" || req.Qty != "4" || req.Symbol != trade.Symbol ||
		req.PositionIdx != trade.PositionIdx || req.OrderLinkId != trade.ExitLink || req.OrderType != "Market" {
		t.Fatalf("wrong manual close order: %+v", req)
	}

	ex.lookupError = errors.New("order not visible yet")
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err == nil || len(ex.requests) != 1 {
		t.Fatalf("uncertain close was replayed: requests=%+v err=%v", ex.requests, err)
	}
	ex.lookupError = nil
	ex.byLink[trade.ExitLink] = trader.Order{
		Symbol: trade.Symbol, OrderLinkId: trade.ExitLink, OrderId: "manual-exit", Side: "Buy",
		OrderStatus: "Filled", CumExecQty: "4",
	}
	ex.positions = nil
	if err := AdvanceStructureTrade(ctx, ex, trade, save); err != nil || len(ex.requests) != 1 ||
		trade.State != StructureTradeClosed || trade.ExitedQty != 4 {
		t.Fatalf("confirmed close did not reconcile: trade=%+v requests=%+v err=%v", trade, ex.requests, err)
	}
}

func TestStructureAgreementRejectionFreesQueuedSlot(t *testing.T) {
	trade := structureTestTrade()
	trade.BybitStockMetals = true
	ex := &structureTestExchange{placementError: &trader.BybitAPIError{Code: 110126, Message: "agreement required"}}
	err := AdvanceStructureTrade(context.Background(), ex, trade, func(next StructureTrade) error {
		trade = next
		return nil
	})
	if err != nil || trade.State != StructureTradeFailed || len(ex.requests) != 1 {
		t.Fatalf("agreement rejection must release the slot: trade=%+v, attempts=%d, err=%v", trade, len(ex.requests), err)
	}
}
