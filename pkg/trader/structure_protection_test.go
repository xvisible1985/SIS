package trader

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

func TestBybitStructureProtectionRequest(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v5/market/time" {
			_ = json.NewEncoder(w).Encode(map[string]int64{"time": time.Now().UnixMilli()})
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/v5/position/trading-stop" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		want := map[string]any{
			"category": "linear", "symbol": "BTCUSDT", "positionIdx": float64(0),
			"tpslMode": "Full", "stopLoss": "95.1", "takeProfit": "106.3",
			"slTriggerBy": "MarkPrice", "tpTriggerBy": "MarkPrice",
			"slOrderType": "Market", "tpOrderType": "Market",
		}
		switch {
		case payload["stopLoss"] == "94.9":
			want["stopLoss"] = "94.9"
			delete(want, "takeProfit")
			delete(want, "tpTriggerBy")
			delete(want, "tpOrderType")
		case payload["takeProfit"] == "107.4":
			want["takeProfit"] = "107.4"
			delete(want, "stopLoss")
			delete(want, "slTriggerBy")
			delete(want, "slOrderType")
		}
		if !reflect.DeepEqual(payload, want) {
			t.Errorf("protection request = %#v, want %#v", payload, want)
		}
		_, _ = w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{}}`))
	}))
	defer srv.Close()
	withMockBybitBase(t, srv)
	ex := NewBybitExchange(Credentials{APIKey: "key", SecretKey: "secret"}, &fakeWSOrderClient{})
	if err := ex.SetStructureProtection(context.Background(), "BTCUSDT", 0, "95.1", "106.3"); err != nil {
		t.Fatal(err)
	}
	for _, values := range [][2]string{{"94.9", ""}, {"", "107.4"}} {
		if err := ex.SetStructureProtection(context.Background(), "BTCUSDT", 0, values[0], values[1]); err != nil {
			t.Errorf("single-leg update %v: %v", values, err)
		}
	}
	for _, values := range [][2]string{{"", ""}, {"0", "106.3"}, {"95.1", "0.00"}, {"NaN", "106.3"}} {
		if err := ex.SetStructureProtection(context.Background(), "BTCUSDT", 0, values[0], values[1]); err == nil {
			t.Errorf("invalid protection prices accepted: %v", values)
		}
	}
}

func TestBybitStructureProtectionOrderAndPositionFields(t *testing.T) {
	unprotected, err := json.Marshal(OrderRequest{Symbol: "BTCUSDT"})
	if err != nil {
		t.Fatal(err)
	}
	var order map[string]any
	if err := json.Unmarshal(unprotected, &order); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"stopLoss", "slTriggerBy", "tpslMode", "slOrderType"} {
		if _, ok := order[field]; ok {
			t.Errorf("unprotected order includes %s", field)
		}
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v5/market/time":
			_ = json.NewEncoder(w).Encode(map[string]int64{"time": time.Now().UnixMilli()})
		case "/v5/order/create":
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode entry: %v", err)
			}
			for key, value := range map[string]string{"stopLoss": "95.1", "slTriggerBy": "MarkPrice", "tpslMode": "Full", "slOrderType": "Market"} {
				if payload[key] != value {
					t.Errorf("entry %s = %v, want %s", key, payload[key], value)
				}
			}
			_, _ = w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"orderId":"entry"}}`))
		case "/v5/position/list":
			if r.URL.Query().Get("category") == "linear" && r.URL.Query().Get("symbol") == "BTCUSDT" {
				_, _ = w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"list":[{"symbol":"BTCUSDT","size":"1","positionIdx":1,"stopLoss":"95.1","takeProfit":"106.3"}]}}`))
			} else {
				_, _ = w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"list":[]}}`))
			}
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	withMockBybitBase(t, srv)
	ex := NewBybitExchange(Credentials{APIKey: "key", SecretKey: "secret"}, &fakeWSOrderClient{})
	if _, err := ex.PlaceOrderREST(context.Background(), OrderRequest{
		Symbol: "BTCUSDT", Category: "linear", Side: "Buy", OrderType: "Market", Qty: "1",
		PositionIdx: 1, StopLoss: "95.1", SLTriggerBy: "MarkPrice", TPSLMode: "Full", SLOrderType: "Market",
	}); err != nil {
		t.Fatal(err)
	}
	positions, err := ex.FetchPositionBySymbol(context.Background(), "linear", "BTCUSDT")
	if err != nil || len(positions) != 1 || positions[0].PositionIdx != 1 || positions[0].StopLoss != "95.1" || positions[0].TakeProfit != "106.3" {
		t.Fatalf("FetchPositionBySymbol = %+v, %v", positions, err)
	}
}
