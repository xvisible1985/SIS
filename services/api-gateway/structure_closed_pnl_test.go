//go:build integration

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"sis/pkg/models"
)

func TestStructureClosedPnlAttributesConfirmedClosesToBot(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createWHUser(t, s, "reboundpnl")
	account := createTestAccount(t, s, owner)
	bot := createTestBot(t, s, owner, "Rebound-Bot", false)
	opened := time.Now().UTC().Add(-time.Hour)
	closed := opened.Add(5 * time.Minute)

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	for i, symbol := range []string{"MATCHUSDT", "MIXEDUSDT", "NOLINKUSDT", "PARTUSDT"} {
		link := fmt.Sprintf("SIS-SB-attribution-%d", i)
		exec(`INSERT INTO bot_structure_trades (entry_link,bot_id,account_id,symbol,candle_open,notional,manual,state,trade,updated_at)
			      VALUES ($1,$2,$3,$4,$5,20,false,CASE WHEN $4='MATCHUSDT' THEN 'live' ELSE 'closed' END,
		             jsonb_build_object('Plan',jsonb_build_object('fill_price',10,'fill_qty',2),
		                                'CreatedAt',$5::timestamptz,'LiveAt',$5::timestamptz),$6)`,
			link, bot, account, symbol, opened, closed.Add(time.Minute))
		if symbol != "NOLINKUSDT" {
			exec(`INSERT INTO trader_executions (owner_id,account_id,exec_id,order_link_id,exchange,symbol,category,side,exec_type,qty,price,exec_time)
			      VALUES ($1,$2,$3,$4,'bybit',$5,'linear','Sell','Trade',2,10,$6)`,
				owner, account, link+"-exec", link, symbol, opened)
		}
		qty := 2
		if symbol == "PARTUSDT" {
			qty = 1
		}
		exec(`INSERT INTO trade_history (owner_id,account_id,symbol,category,direction,cycle_num,result,source,qty,avg_entry,exit_price,net_pnl,opened_at,closed_at,bybit_close_order_id)
		      VALUES ($1,$2,$3,'linear','short',0,'manual','manual',$4,10,9,1.25,$5,$6,$7)`,
			owner, account, symbol, qty, opened, closed, link+"-close")
		exec(`INSERT INTO trader_executions (owner_id,account_id,exec_id,order_id,exchange,symbol,category,side,exec_type,qty,price,exec_time)
		      VALUES ($1,$2,$3,$4,'bybit',$5,'linear','Buy','Trade',$6,9,$7)`,
			owner, account, link+"-exit-exec", link+"-close", symbol, qty, closed)
	}
	exec(`INSERT INTO trader_executions (owner_id,account_id,exec_id,exchange,symbol,category,side,exec_type,qty,price,exec_time)
	      VALUES ($1,$2,'another-open','bybit','MIXEDUSDT','linear','Sell','Trade',1,10,$3)`,
		owner, account, opened.Add(time.Minute))
	t.Cleanup(func() { s.pool.Exec(ctx, "DELETE FROM trade_history WHERE account_id=$1", account) })

	syncer := NewClosedPnlSyncer(s.pool, testEncKey)
	for _, want := range []int64{1, 0} {
		n, err := syncer.attributeStructureClosedPnl(ctx, closedPnlAccount{id: account, ownerID: owner, exchange: "bybit"})
		if err != nil || n != want {
			t.Fatalf("attributed %d, want %d, err=%v", n, want, err)
		}
	}
	// Archive cards require the worker to have independently confirmed closure.
	exec(`UPDATE bot_structure_trades SET state='closed' WHERE account_id=$1 AND symbol='MATCHUSDT'`, account)
	dashboard := getDashboardStats(t, s, owner, url.Values{"period": {"30d"}, "account_id": {account}})
	if len(dashboard.BotStats) != 1 || dashboard.BotStats[0].Name != "Rebound-Bot" ||
		dashboard.BotStats[0].Trades != 1 || dashboard.BotStats[0].PnL != 1.25 || dashboard.Stats.Total != 4 {
		t.Fatalf("unexpected dashboard statistics: %+v", dashboard)
	}

	s.archiveCandles.fetch = func(context.Context, archiveCandleWindow) ([]models.Candle, error) { return nil, nil }
	exec(`INSERT INTO bot_events (bot_id,message,level,category,created_at)
	      VALUES ($1,'MATCHUSDT SHORT: closed','info','strategy',$2),
	             ($1,'MIXEDUSDT SHORT: closed','info','strategy',$2)`, bot, closed)
	router := chi.NewRouter()
	router.Get("/archive", s.ListStrategyArchive)
	router.Get("/archive/{id}/cycles", s.ListStrategyArchiveCycles)
	router.Get("/archive/{id}/cycles/{cycle}", s.GetStrategyArchiveCycle)
	router.Get("/archive/{id}/cycles/{cycle}/events", s.GetStrategyArchiveEvents)
	get := func(user, endpoint string, status int, out any) {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, withUserID(httptest.NewRequest(http.MethodGet, endpoint, nil), user))
		if rec.Code != status {
			t.Fatalf("%s: got %d: %s", endpoint, rec.Code, rec.Body.String())
		}
		if out != nil {
			if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
				t.Fatal(err)
			}
		}
	}
	var cards []struct {
		ID, Symbol string
		Pnl        *float64
	}
	get(owner, "/archive?account_id="+account, http.StatusOK, &cards)
	var cardID string
	for _, card := range cards {
		if card.Symbol == "MATCHUSDT" && card.Pnl != nil && *card.Pnl == 1.25 {
			cardID = card.ID
		}
	}
	if len(cards) != 4 || cardID == "" {
		t.Fatalf("missing archived structure trades or verified P&L: %+v", cards)
	}
	path := "/archive/" + cardID + "/cycles"
	var cycles []struct{ Pnl *float64 }
	get(owner, path, http.StatusOK, &cycles)
	if len(cycles) != 1 || cycles[0].Pnl == nil || *cycles[0].Pnl != 1.25 {
		t.Fatalf("missing structure archive cycle: %+v", cycles)
	}
	var detail struct {
		Cycles     []json.RawMessage
		Executions []struct {
			Kind  string
			Price float64
			Pnl   *float64
		}
	}
	get(owner, path+"/all", http.StatusOK, &detail)
	if len(detail.Cycles) != 1 || len(detail.Executions) != 2 || detail.Executions[0].Kind != "fill" ||
		detail.Executions[0].Price != 10 || detail.Executions[1].Kind != "close" || detail.Executions[1].Pnl == nil {
		t.Fatalf("expected the opening fill and confirmed close: %+v", detail)
	}
	var events []struct{ Message string }
	get(owner, path+"/1/events", http.StatusOK, &events)
	if len(events) != 1 || events[0].Message != "MATCHUSDT SHORT: closed" {
		t.Fatalf("unexpected archived structure log: %+v", events)
	}
	other := createWHUser(t, s, "rebound-archive-other")
	for _, suffix := range []string{"", "/all", "/1/events"} {
		get(other, path+suffix, http.StatusNotFound, nil)
	}
}
