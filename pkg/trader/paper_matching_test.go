package trader

import (
	"errors"
	"testing"
)

func TestPaperOrderMarketLimitAndTrigger(t *testing.T) {
	quote := PaperQuote{Bid: 99, Ask: 101}
	for _, tc := range []struct {
		name      string
		order     OrderRequest
		price     float64
		triggered bool
	}{
		{"market buy", OrderRequest{Side: "Buy", OrderType: "Market", Qty: "1"}, 101, true},
		{"market sell", OrderRequest{Side: "Sell", OrderType: "Market", Qty: "1"}, 99, true},
		{"limit waits", OrderRequest{Side: "Buy", OrderType: "Limit", Qty: "1", Price: "100"}, 0, true},
		{"limit with improvement", OrderRequest{Side: "Sell", OrderType: "Limit", Qty: "1", Price: "98"}, 99, true},
		{"trigger waits for mark", OrderRequest{Side: "Buy", OrderType: "Market", Qty: "1", TriggerPrice: "101", TriggerDirection: 1}, 0, false},
		{"trigger reached", OrderRequest{Side: "Sell", OrderType: "Market", Qty: "1", TriggerPrice: "100", TriggerDirection: 2}, 99, true},
		{"triggered limit waits", OrderRequest{Side: "Buy", OrderType: "Limit", Qty: "1", TriggerPrice: "100", TriggerDirection: 1, Price: "98"}, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := MatchPaperOrder(tc.order, quote, 100, false)
			if err != nil || got.Price != tc.price || got.Triggered != tc.triggered {
				t.Fatalf("result=%+v err=%v", got, err)
			}
		})
	}
}

func TestPaperOrderValidationAndTriggeredLimitPersistence(t *testing.T) {
	order := OrderRequest{Side: "Buy", OrderType: "Limit", Qty: "2", Price: "98", TriggerPrice: "100", TriggerDirection: 1}
	result, err := MatchPaperOrder(order, PaperQuote{Bid: 96, Ask: 97}, 97, true)
	if err != nil || result.Price != 97 || !result.Triggered {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	order.Qty = "NaN"
	if _, err = MatchPaperOrder(order, PaperQuote{Bid: 96, Ask: 97}, 97, true); !errors.Is(err, ErrInvalidPaperOrder) {
		t.Fatal(err)
	}
	order.Qty = "1"
	if _, err = MatchPaperOrder(order, PaperQuote{Bid: 98, Ask: 97}, 97, true); !errors.Is(err, ErrInvalidPaperQuote) {
		t.Fatal(err)
	}
}
