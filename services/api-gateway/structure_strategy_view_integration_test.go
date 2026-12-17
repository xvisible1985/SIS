//go:build integration

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"sis/pkg/strategy"
)

func TestStructureTradeAppearsInStrategiesWithActualProtection(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createAdminTestUser(t, s, "structure-card-owner@example.com", "pass1234", false)
	other := createAdminTestUser(t, s, "structure-card-other@example.com", "pass1234", false)
	t.Cleanup(func() {
		s.pool.Exec(ctx, "DELETE FROM users WHERE id=$1 OR id=$2", owner, other)
	})
	account := createTestAccountExchange(t, s, owner, "bybit")
	botID := createTestBot(t, s, owner, "Breakout", false)
	stamp := time.Now().Add(-time.Minute).UTC()
	plan, err := (strategy.StructureEntryPlan{
		SignalCandleAt: stamp.Add(-4 * time.Hour), StopPrice: 0.055, RiskReward: 1, TickSize: 0.00001,
	}).ConfirmFill(strategy.DirectionShort, 0.048, 416)
	if err != nil {
		t.Fatal(err)
	}
	trade := strategy.StructureTrade{
		Symbol: "ATUSDT", EntryLink: "SIS-SB-card-test", Qty: "416", State: "live",
		CreatedAt: stamp, LiveAt: stamp.Add(time.Second), Plan: plan,
	}
	raw, err := json.Marshal(trade)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO bot_structure_trades (entry_link,bot_id,account_id,symbol,candle_open,notional,manual,state,trade)
		VALUES ($1,$2,$3,$4,$5,20,false,'live',$6)`, trade.EntryLink, botID, account, trade.Symbol, plan.SignalCandleAt, raw); err != nil {
		t.Fatal(err)
	}
	s.logBotEvent(ctx, botID, "ATUSDT SHORT исполнен", "info", "strategy")
	s.logBotEvent(ctx, botID, "ETHUSDT SHORT исполнен", "info", "strategy")

	rec := httptest.NewRecorder()
	s.ListStrategies(rec, withUserID(httptest.NewRequest(http.MethodGet, "/strategies", nil), owner))
	var rows []struct {
		ID   string                      `json:"id"`
		Type string                      `json:"strategy_type"`
		Plan strategy.StructureEntryPlan `json:"structure"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil || len(rows) != 1 ||
		rows[0].ID != "structure:"+trade.EntryLink || rows[0].Type != "structure" ||
		rows[0].Plan.TakeProfitPrice == nil || *rows[0].Plan.TakeProfitPrice != 0.041 ||
		rows[0].Plan.StopPrice != 0.055 {
		t.Fatalf("list response: %d %s, error %v", rec.Code, rec.Body.String(), err)
	}

	single := func(accountOwner, suffix string, handler http.HandlerFunc) *httptest.ResponseRecorder {
		out := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/strategies/"+rows[0].ID+"/"+suffix, nil)
		handler(out, addChiParams(withUserID(req, accountOwner), map[string]string{"id": rows[0].ID}))
		return out
	}
	state := single(owner, "state", s.GetStrategyState)
	var projection struct {
		Avg    float64 `json:"avg_entry"`
		Volume float64 `json:"volume_usdt"`
		Levels []struct {
			Status string `json:"status"`
		} `json:"levels"`
	}
	if err := json.Unmarshal(state.Body.Bytes(), &projection); err != nil ||
		projection.Avg != 0.048 || projection.Volume != 19.968 ||
		len(projection.Levels) != 1 || projection.Levels[0].Status != "filled" {
		t.Fatalf("state response: %d %s, error %v", state.Code, state.Body.String(), err)
	}
	events := single(owner, "events", s.GetStrategyEvents)
	var log struct {
		Total int `json:"total"`
	}
	if err := json.Unmarshal(events.Body.Bytes(), &log); err != nil || log.Total != 1 {
		t.Fatalf("events response: %d %s, error %v", events.Code, events.Body.String(), err)
	}
	if response := single(other, "state", s.GetStrategyState); response.Code != http.StatusNotFound {
		t.Fatalf("foreign strategy read: %d %s", response.Code, response.Body.String())
	}
	closeRouter := chi.NewRouter()
	closeRouter.Post("/strategies/{id}/close", s.CloseStructureStrategy)
	postClose := func(user string) *httptest.ResponseRecorder {
		out := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/strategies/structure%3A"+trade.EntryLink+"/close", nil)
		closeRouter.ServeHTTP(out, withUserID(req, user))
		return out
	}
	if response := postClose(other); response.Code != http.StatusNotFound {
		t.Fatalf("foreign strategy close: %d %s", response.Code, response.Body.String())
	}
	if _, err := s.pool.Exec(ctx, "UPDATE bot_structure_trades SET state='submitting', next_check_at=NOW()+interval '1 hour' WHERE entry_link=$1", trade.EntryLink); err != nil {
		t.Fatal(err)
	}
	if response := postClose(owner); response.Code != http.StatusConflict {
		t.Fatalf("unfilled strategy close: %d %s", response.Code, response.Body.String())
	}
	if _, err := s.pool.Exec(ctx, "UPDATE bot_structure_trades SET state='live' WHERE entry_link=$1", trade.EntryLink); err != nil {
		t.Fatal(err)
	}
	if response := postClose(owner); response.Code != http.StatusAccepted {
		t.Fatalf("live strategy close: %d %s", response.Code, response.Body.String())
	}
	var requestedAt time.Time
	var due bool
	if err := s.pool.QueryRow(ctx, "SELECT close_requested_at, next_check_at <= NOW() FROM bot_structure_trades WHERE entry_link=$1", trade.EntryLink).Scan(&requestedAt, &due); err != nil || !due {
		t.Fatalf("close request did not schedule worker: requested=%v due=%v err=%v", requestedAt, due, err)
	}
	if response := postClose(owner); response.Code != http.StatusAccepted {
		t.Fatalf("replayed close: %d %s", response.Code, response.Body.String())
	}
	var duplicateAt time.Time
	if err := s.pool.QueryRow(ctx, "SELECT close_requested_at FROM bot_structure_trades WHERE entry_link=$1", trade.EntryLink).Scan(&duplicateAt); err != nil || !duplicateAt.Equal(requestedAt) {
		t.Fatalf("replay overwrote durable request: requested=%v after=%v err=%v", requestedAt, duplicateAt, err)
	}
	state = single(owner, "state", s.GetStrategyState)
	var closeView struct {
		Plan struct {
			CloseRequested bool    `json:"close_requested"`
			StopPrice      float64 `json:"stop_price"`
		} `json:"structure"`
	}
	if err := json.Unmarshal(state.Body.Bytes(), &closeView); err != nil || !closeView.Plan.CloseRequested || closeView.Plan.StopPrice != 0.055 {
		t.Fatalf("pending close projection: %d %s, error %v", state.Code, state.Body.String(), err)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE bot_structure_trades SET state='closed' WHERE entry_link=$1", trade.EntryLink); err != nil {
		t.Fatal(err)
	}
	if response := postClose(owner); response.Code != http.StatusAccepted {
		t.Fatalf("replay after reconciliation: %d %s", response.Code, response.Body.String())
	}
	rec = httptest.NewRecorder()
	s.ListStrategies(rec, withUserID(httptest.NewRequest(http.MethodGet, "/strategies", nil), owner))
	if rec.Body.String() != "[]\n" {
		t.Fatalf("closed position still listed: %d %s", rec.Code, rec.Body.String())
	}
}
