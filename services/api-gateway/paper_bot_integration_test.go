//go:build integration

package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestPaperBotOwnerIsolationAndExecution(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	user := func(email string) string {
		t.Helper()
		var id string
		if err := s.pool.QueryRow(ctx, "INSERT INTO users(email) VALUES ($1) RETURNING id", email).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	owner, other := user("paper-owner@example.test"), user("paper-other@example.test")
	router := chi.NewRouter()
	router.Post("/paper-accounts", s.CreatePaperAccount)
	router.Get("/paper-accounts", s.ListPaperAccounts)
	router.Patch("/paper-accounts/{id}/bot", s.SetPaperBotEnabled)
	router.Put("/paper-accounts/{id}/bot", s.SavePaperBot)
	router.Get("/paper-accounts/{id}/executions", s.GetPaperBotExecutions)
	router.Get("/paper-accounts/{id}/events", s.GetPaperBotEvents)
	router.Get("/paper-accounts/{id}/trading", s.PaperTradingState)
	call := func(owner, method, path, body string, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req.WithContext(context.WithValue(req.Context(), ctxUserID, owner)))
		if rec.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return rec.Body.String()
	}
	call(owner, http.MethodPost, "/paper-accounts", `{"label":"Paper","exchange":"bybit","initial_balance":1000}`, 201)
	var id string
	if err := s.pool.QueryRow(ctx, "SELECT id FROM paper_accounts WHERE owner_id=$1", owner).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if body := call(other, http.MethodGet, "/paper-accounts", "", 200); strings.TrimSpace(body) != "[]" {
		t.Fatalf("other owner sees account: %s", body)
	}
	base := "/paper-accounts/" + id
	call(other, http.MethodPatch, base+"/bot", `{"enabled":true}`, 404)
	call(owner, http.MethodPatch, base+"/bot", `{"enabled":true}`, 404)
	cfg := `{"name":"Test AI","whitelist":["PAPER*"],"blacklist":["PAPEREXCLUDEDUSDT"],"entry_percent":15,"move_percent":0.5,"min_turnover":100000}`
	call(other, http.MethodPut, base+"/bot", cfg, 404)
	call(owner, http.MethodPut, base+"/bot", cfg, 204)
	call(owner, http.MethodPatch, base+"/bot", `{"enabled":true}`, 204)
	_, err := s.pool.Exec(ctx, `INSERT INTO candles(exchange,symbol,market,timeframe,open_time,open,high,low,close,volume)
		VALUES ('bybit','PAPERTESTUSDT','futures','1h',date_trunc('hour',now())-interval '1 hour',99,100,99,100,5000),
 ('bybit','PAPEREXCLUDEDUSDT','futures','1h',date_trunc('hour',now())-interval '1 hour',80,100,80,100,5000)`)
	if err != nil {
		t.Fatal(err)
	}
	if found, err := s.stepPaperBot(ctx); !found || err != nil {
		t.Fatalf("step found=%v, err=%v", found, err)
	}
	call(other, http.MethodGet, base+"/events", "", 404)
	if body := call(owner, http.MethodGet, base+"/events", "", 200); !strings.Contains(body, "Вход MAIN") || !strings.Contains(body, "AI-Bot запущен") {
		t.Fatalf("missing bot events: %s", body)
	}
	call(other, http.MethodGet, base+"/executions", "", 404)
	if body := call(owner, http.MethodGet, base+"/executions", "", 200); !strings.Contains(body, "main_open") || !strings.Contains(body, "PAPERTESTUSDT") {
		t.Fatalf("missing fill: %s", body)
	}
	if body := call(owner, http.MethodGet, "/paper-accounts", "", 200); !strings.Contains(body, "PAPERTESTUSDT") {
		t.Fatalf("missing persisted position: %s", body)
	}
	snapshot := call(owner, http.MethodGet, base+"/trading", "", 200)
	if !strings.Contains(snapshot, "AI-Bot") || !strings.Contains(snapshot, "PAPERTESTUSDT") || !strings.Contains(snapshot, "Filled") {
		t.Fatalf("missing AI-Bot position or fill in terminal: %s", snapshot)
	}
	call(other, http.MethodGet, base+"/trading", "", 404)
	var real int
	if err := s.pool.QueryRow(ctx, "SELECT count(*) FROM exchange_accounts WHERE owner_id=$1", owner).Scan(&real); err != nil || real != 0 {
		t.Fatalf("real accounts=%d, err=%v", real, err)
	}
}
