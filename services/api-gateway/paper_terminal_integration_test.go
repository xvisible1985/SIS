//go:build integration

package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestPaperTerminalPlaceCloseAndCancel(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	var owner, account string
	if err := s.pool.QueryRow(ctx, `INSERT INTO users(email) VALUES('paper-terminal@example.test') RETURNING id`).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	if err := s.pool.QueryRow(ctx, `INSERT INTO paper_accounts(owner_id,label,exchange,initial_balance)
 VALUES($1,'Terminal','bybit',1000) RETURNING id`, owner).Scan(&account); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO candles(exchange,symbol,market,timeframe,open_time,open,high,low,close,volume)
 VALUES('bybit','PTERMUSDT','futures','1m',date_trunc('minute',now())-interval '1 minute',100,100,100,100,5)`); err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Get("/paper-accounts/{id}/trading", s.PaperTradingState)
	router.Get("/paper-accounts/{id}/candles", s.PaperCandles)
	router.Post("/paper-accounts/{id}/orders", s.PlacePaperOrder)
	router.Delete("/paper-accounts/{id}/orders/{order}", s.CancelPaperOrder)
	base := "/paper-accounts/" + account
	call := func(method, path, body string, code int) string {
		t.Helper()
		r := httptest.NewRequest(method, base+path, strings.NewReader(body))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxUserID, owner)))
		if w.Code != code {
			t.Fatalf("%s %s = %d: %s", method, path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	if body := call("GET", "/candles?symbol=PTERMUSDT&tf=1m", "", 200); !strings.Contains(body, `"close":100`) && !strings.Contains(body, `"close": 100`) {
		t.Fatalf("missing candle: %s", body)
	}
	call("GET", "/candles?symbol=PTERMUSDT&tf=1m&before=bad", "", 400)
	open := `{"symbol":"PTERMUSDT","category":"linear","orderType":"Market","side":"Buy","qty":"2","orderLinkId":"open"}`
	if body := call("POST", "/orders", open, 200); !strings.Contains(body, "Filled") {
		t.Fatal(body)
	}
	call("POST", "/orders", open, 200)
	closeOrder := `{"symbol":"PTERMUSDT","category":"linear","orderType":"Market","side":"Sell","qty":"3","orderLinkId":"close","reduceOnly":true}`
	if body := call("POST", "/orders", closeOrder, 200); !strings.Contains(body, "Filled") {
		t.Fatal(body)
	}
	limit := `{"symbol":"PTERMUSDT","category":"linear","orderType":"Limit","side":"Buy","qty":"1","price":"90","orderLinkId":"limit"}`
	var pending struct {
		ID     string
		Status string
	}
	if err := json.Unmarshal([]byte(call("POST", "/orders", limit, 200)), &pending); err != nil || pending.Status != "New" {
		t.Fatalf("pending=%+v err=%v", pending, err)
	}
	call("DELETE", "/orders/"+pending.ID, "", 204)
	var state struct {
		Positions []json.RawMessage
		Fills     []json.RawMessage
		Realized  float64
	}
	if err := json.Unmarshal([]byte(call("GET", "/trading", "", 200)), &state); err != nil || len(state.Positions) != 0 || len(state.Fills) != 2 || state.Realized >= 0 {
		t.Fatalf("state=%+v err=%v", state, err)
	}
}
