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

	"sis/pkg/models"
)

func TestStrategyArchiveGroupsCyclesAndChecksOwnership(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createWHUser(t, s, "archive-owner")
	other := createWHUser(t, s, "archive-other")
	account := createTestAccountExchange(t, s, owner, "binance")
	bot := createTestBot(t, s, owner, "Archive test bot", false)
	strategy := seedStoppedStrategy(t, s, owner, account, bot, "ARCHIVEUSDT", "long")
	hedge := seedStoppedStrategy(t, s, owner, account, bot, "ARCHIVEUSDT", "short")
	start := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	s.archiveCandles.fetch = func(context.Context, archiveCandleWindow) ([]models.Candle, error) {
		return nil, nil
	}
	end := start.Add(30 * time.Minute)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO strategy_cycles (strategy_id,cycle_num,started_at,ended_at,result,realized_pnl)
	      VALUES ($1,1,$3,$4,'tp',1), ($1,2,$5,$6,'sl',-0.25), ($1,3,$6,NULL,NULL,NULL),
	             ($2,1,$3,$4,'tp',0.5)`, strategy, hedge, start, end, end.Add(time.Minute), end.Add(2*time.Minute))
	exec(`INSERT INTO hedge_sessions (bot_id,main_strategy_id,hedge_strategy_id,started_at,ended_at)
	      VALUES ($1,$2,$3,$4,$5)`, bot, strategy, hedge, start.Add(time.Minute), end)
	exec(`INSERT INTO strategy_levels (strategy_id,cycle_id,level_idx,side,target_price,size_usdt,qty,status,filled_at,filled_price)
	      SELECT strategy_id,id,1,'Buy',10,20,'2','filled',$2,10 FROM strategy_cycles WHERE strategy_id=$1 AND cycle_num=1`,
		strategy, start.Add(time.Minute))
	exec(`INSERT INTO trade_history (strategy_id,owner_id,account_id,symbol,category,direction,cycle_num,result,exit_price,qty,pnl,opened_at,closed_at)
	      VALUES ($1,$2,$3,'ARCHIVEUSDT','linear','long',1,'tp',11,2,1,$4,$5)`, strategy, owner, account, start, end)
	t.Cleanup(func() { s.pool.Exec(ctx, "DELETE FROM trade_history WHERE strategy_id=$1", strategy) })
	exec(`INSERT INTO strategy_events (strategy_id,message,created_at)
	      VALUES ($1,'main in cycle',$3), ($2,'hedge in session',$3), ($2,'hedge outside session',$4)`,
		strategy, hedge, start.Add(2*time.Minute), start)
	exec(`INSERT INTO candles (exchange,symbol,market,timeframe,open_time,open,high,low,close,volume)
	      VALUES ('binance','ARCHIVEUSDT','futures','1m',$1,10,12,9,11,100),
	             ('bybit','ARCHIVEUSDT','futures','1m',$1,20,22,19,21,100)`, start)
	t.Cleanup(func() { s.pool.Exec(ctx, "DELETE FROM candles WHERE symbol='ARCHIVEUSDT' AND open_time=$1", start) })

	router := chi.NewRouter()
	router.Get("/archive", s.ListStrategyArchive)
	router.Get("/archive/{id}/cycles", s.ListStrategyArchiveCycles)
	router.Get("/archive/{id}/cycles/{cycle}", s.GetStrategyArchiveCycle)
	router.Get("/archive/{id}/cycles/{cycle}/events", s.GetStrategyArchiveEvents)
	get := func(user, path string, status int, out any) {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, withUserID(httptest.NewRequest(http.MethodGet, path, nil), user))
		if rec.Code != status {
			t.Fatalf("%s: got %d, want %d: %s", path, rec.Code, status, rec.Body.String())
		}
		if out != nil {
			if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
				t.Fatal(err)
			}
		}
	}

	var cards []struct {
		ID         string
		CycleCount int `json:"cycle_count"`
		Pnl        float64
	}
	get(owner, "/archive?account_id="+account, http.StatusOK, &cards)
	if len(cards) != 2 || cards[0].ID != strategy || cards[0].CycleCount != 2 || cards[0].Pnl != 0.75 {
		t.Fatalf("want two cards with two cycles and aggregated P&L on the main: %+v", cards)
	}
	get(other, "/archive?account_id="+account, http.StatusOK, &cards)
	if len(cards) != 0 {
		t.Fatalf("foreign account leaks cards: %+v", cards)
	}

	path := "/archive/" + strategy + "/cycles"
	var cycles []struct {
		Num int `json:"cycle_num"`
	}
	get(owner, path, http.StatusOK, &cycles)
	if len(cycles) != 2 || cycles[0].Num != 2 || cycles[1].Num != 1 {
		t.Fatalf("expected only the two closed cycles, got %+v", cycles)
	}
	get(owner, path+"/3", http.StatusNotFound, nil)
	for _, suffix := range []string{"", "/1", "/1/events"} {
		get(other, path+suffix, http.StatusNotFound, nil)
	}

	var detail struct {
		Candles    []lvCandle
		Executions []struct {
			Kind  string
			Price float64
		}
		HasHedge bool `json:"has_hedge"`
	}
	get(owner, path+"/1", http.StatusOK, &detail)
	if len(detail.Candles) != 1 || detail.Candles[0].C != 11 || !detail.HasHedge ||
		len(detail.Executions) != 2 || detail.Executions[0].Kind != "fill" ||
		detail.Executions[1].Kind != "close" || detail.Executions[1].Price != 11 {
		t.Fatalf("unexpected archive chart data: %+v", detail)
	}

	var events []struct{ Leg, Message string }
	get(owner, path+"/1/events", http.StatusOK, &events)
	if len(events) != 2 || events[0].Message == "hedge outside session" || events[1].Message == "hedge outside session" ||
		events[0].Leg == events[1].Leg {
		t.Fatalf("unexpected journal scope: %+v", events)
	}
	var overview struct {
		Cycles []struct {
			CycleNum  int       `json:"cycle_num"`
			StartedAt time.Time `json:"started_at"`
			EndedAt   time.Time `json:"ended_at"`
		}
		Executions []struct{ Kind string }
		HasHedge   bool `json:"has_hedge"`
	}
	get(owner, path+"/all", http.StatusOK, &overview)
	if len(overview.Cycles) != 2 || overview.Cycles[0].CycleNum != 1 || overview.Cycles[1].CycleNum != 2 ||
		!overview.Cycles[0].StartedAt.Equal(start) || !overview.Cycles[1].EndedAt.Equal(end.Add(2*time.Minute)) ||
		len(overview.Executions) != 2 || !overview.HasHedge {
		t.Fatalf("overview should cover both closed cycles and their executions: %+v", overview)
	}
	for _, suffix := range []string{"/all", "/all/events"} {
		get(other, path+suffix, http.StatusNotFound, nil)
	}
	get(owner, path+"/all/events", http.StatusOK, &events)
	if len(events) != 2 {
		t.Fatalf("overview should return one paginated log, got %+v", events)
	}
	get(owner, path+"/1/events?leg=hedge", http.StatusOK, &events)
	if len(events) != 1 || events[0].Leg != "hedge" || events[0].Message != "hedge in session" {
		t.Fatalf("unexpected filtered journal: %+v", events)
	}

	router.Get("/working", s.ListStrategies)
	var working []struct {
		ID               string
		ArchiveCandidate bool `json:"archive_candidate"`
	}
	candidate := func(id string) bool {
		t.Helper()
		get(owner, "/working", http.StatusOK, &working)
		for _, row := range working {
			if row.ID == id {
				return row.ArchiveCandidate
			}
		}
		t.Fatalf("strategy %s missing from working API inventory", id)
		return false
	}
	if candidate(strategy) || !candidate(hedge) {
		t.Fatal("only the stopped leg with closed cycles and no live cycle should be an archive candidate")
	}
	exec("UPDATE hedge_sessions SET ended_at=NULL WHERE hedge_strategy_id=$1", hedge)
	if candidate(hedge) {
		t.Fatal("stopped leg with an open hedge session must remain in the working list")
	}
}
