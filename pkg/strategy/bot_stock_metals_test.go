package strategy

import (
	"context"
	"errors"
	"testing"

	"sis/pkg/trader"
)

func TestBotOpeningConsentGuardsOrdersButNotHedgeProtection(t *testing.T) {
	botID := "bot"
	ex := &fakeExchange{}
	ex.getInstrumentInfoQ.push(trader.InstrumentInfo{SymbolType: "stock"}, nil)
	denied := errors.New("consent disabled")
	e := &Engine{BotStockMetalsAccess: func(context.Context, string, string, trader.Exchange, bool) error { return denied }}
	sr := &StrategyRunner{strategy: Strategy{BotID: &botID}, runner: &AccountRunner{exchange: ex, exchangeName: "bybit", engine: e}}
	req := trader.OrderRequest{Category: "linear", Symbol: "NVDUSDT", Side: "Sell", PositionIdx: 2}
	if _, err := sr.placeOrder(context.Background(), req); !errors.Is(err, denied) {
		t.Fatalf("opening hedge error = %v", err)
	}
	req.Side = "Buy"
	if _, err := sr.placeOrder(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if len(ex.placeOrderCalls) != 1 || ex.placeOrderCalls[0].Side != "Buy" {
		t.Fatalf("exchange calls: %+v", ex.placeOrderCalls)
	}
}

func TestBotStockMetalsBatchRetriesOnlyRejectedEntries(t *testing.T) {
	botID := "stock-bot"
	ex := &fakeExchange{}
	ex.getInstrumentInfoQ.push(trader.InstrumentInfo{SymbolType: "etf"}, nil)
	ex.placeOrderBatchQ.push([]trader.BatchPlaceResult{
		{OrderId: "first", OrderLinkId: "level-1"},
		{OrderLinkId: "level-2", Code: 110126},
	}, nil)
	ex.placeOrderBatchQ.push([]trader.BatchPlaceResult{{OrderId: "second", OrderLinkId: "level-2"}}, nil)
	var checks, signs int
	e := &Engine{BotStockMetalsAccess: func(_ context.Context, _ string, _ string, _ trader.Exchange, sign bool) error {
		if sign {
			signs++
		} else {
			checks++
		}
		return nil
	}}
	sr := &StrategyRunner{strategy: Strategy{BotID: &botID, Symbol: "NVDUSDT"}, runner: &AccountRunner{exchange: ex, exchangeName: "bybit", engine: e}}
	results, err := sr.placeOpeningBatch(context.Background(), trader.BatchPlaceRequest{
		Category: "linear", Request: []trader.BatchOrderItem{
			{Symbol: "NVDUSDT", OrderLinkId: "level-1"}, {Symbol: "NVDUSDT", OrderLinkId: "level-2"},
		},
	})
	if err != nil || len(results) != 2 || results[0].OrderId != "first" || results[1].OrderId != "second" {
		t.Fatalf("results = %+v, err = %v", results, err)
	}
	if signs != 1 || checks != 2 || len(ex.placeOrderBatchCalls) != 2 {
		t.Fatalf("signs=%d checks=%d exchange calls=%+v", signs, checks, ex.placeOrderBatchCalls)
	}
	retry := ex.placeOrderBatchCalls[1].Request
	if len(retry) != 1 || retry[0].OrderLinkId != "level-2" {
		t.Fatalf("unexpected retry %+v", retry)
	}
}
