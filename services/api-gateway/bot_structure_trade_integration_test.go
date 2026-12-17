//go:build integration

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"sis/pkg/strategy"
)

func TestStructureTradeReservationEnforcesSymbolCandleAndBotLimit(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createAdminTestUser(t, s, "structure-reservation@example.com", "pass1234", false)
	t.Cleanup(func() { s.pool.Exec(ctx, "DELETE FROM users WHERE id=$1", owner) })
	account := createTestAccountExchange(t, s, owner, "bybit")
	botID := createTestBot(t, s, owner, "Structure trade", false)
	b := botEngineRow{id: botID, ownerID: owner, accountID: account}
	cfgRaw := []byte(`{"bot_kind":"signal","direction":"short","activation_signals":[{"name":"structure-break-short","params":{"tf":"60"}}]}`)
	var cfg botCfgJSON
	if err := json.Unmarshal(cfgRaw, &cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE bots SET account_id=$2, strategy_config=$3,
		max_strategies=1, status='active', auto_mode=true WHERE id=$1`, botID, account, cfgRaw); err != nil {
		t.Fatal(err)
	}
	req := withUserID(httptest.NewRequest(http.MethodPost, "/bots/"+botID+"/start", nil), owner)
	req = addChiParams(req, map[string]string{"id": botID})
	rec := httptest.NewRecorder()
	s.StartBot(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("Bybit start: %d %s", rec.Code, rec.Body.String())
	}

	trade := strategy.StructureTrade{
		Symbol: "BTCUSDT", EntryLink: "SIS-SB-first", Qty: "0.001", State: "queued", CreatedAt: time.Now(),
		Plan: strategy.StructureEntryPlan{SignalCandleAt: time.Now().Truncate(time.Hour), StopPrice: 92000, TickSize: 0.1, RiskReward: 1},
	}
	if err := s.reserveStructureTrade(ctx, b, cfg, trade, 90, false); err != nil {
		t.Fatal(err)
	}
	other := trade
	other.Symbol, other.EntryLink = "ETHUSDT", "SIS-SB-second"
	if err := s.reserveStructureTrade(ctx, b, cfg, other, 50, true); !errors.Is(err, errStructureConflict) {
		t.Fatalf("reservation beyond cap: %v", err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE bot_structure_trades SET state='closed' WHERE entry_link=$1`, trade.EntryLink); err != nil {
		t.Fatal(err)
	}
	trade.EntryLink = "SIS-SB-replay"
	if err := s.reserveStructureTrade(ctx, b, cfg, trade, 90, true); !errors.Is(err, errStructureConflict) {
		t.Fatalf("same candle reopened a completed trade: %v", err)
	}
	if err := s.reserveStructureTrade(ctx, b, cfg, other, 50, true); err != nil {
		t.Fatalf("different symbol after slot release: %v", err)
	}
	// A paused bot must lose its queued automatic entry without reaching Bybit.
	if _, err := s.pool.Exec(ctx, "UPDATE bot_structure_trades SET manual=false WHERE entry_link=$1", other.EntryLink); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE bots SET status='stopped' WHERE id=$1", botID); err != nil {
		t.Fatal(err)
	}
	s.pollStructureTrades(ctx)
	var status string
	if err := s.pool.QueryRow(ctx, "SELECT state FROM bot_structure_trades WHERE entry_link=$1", other.EntryLink).Scan(&status); err != nil || status != "failed" {
		t.Fatalf("queued entry after pause: status=%q err=%v", status, err)
	}

	cfg.AutoAgreeBybitStockMetals = true
	cfg.BybitStockMetalsAccountID = account
	if _, err := s.pool.Exec(ctx, `UPDATE bots SET status='active', strategy_config = strategy_config ||
		jsonb_build_object('auto_agree_bybit_stock_metals', true, 'bybit_stock_metals_account_id', $2::text)
		WHERE id=$1`, botID, account); err != nil {
		t.Fatal(err)
	}
	stock := trade
	stock.Symbol, stock.EntryLink, stock.BybitStockMetals = "NVDUSDT", "SIS-SB-stock", true
	if err := s.reserveStructureTrade(ctx, b, cfg, stock, 50, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE bots SET strategy_config = strategy_config ||
		'{"auto_agree_bybit_stock_metals":false}'::jsonb WHERE id=$1`, botID); err != nil {
		t.Fatal(err)
	}
	s.pollStructureTrades(ctx)
	if err := s.pool.QueryRow(ctx, "SELECT state FROM bot_structure_trades WHERE entry_link=$1", stock.EntryLink).Scan(&status); err != nil || status != "failed" {
		t.Fatalf("queued stock entry after opt-out: status=%q err=%v", status, err)
	}
	stock.Symbol, stock.EntryLink = "VRTXSTOCKUSDT", "SIS-SB-stock-after-opt-out"
	if err := s.reserveStructureTrade(ctx, b, cfg, stock, 50, false); !errors.Is(err, errStructureConflict) {
		t.Fatalf("stale configuration reserved a stock entry after opt-out: %v", err)
	}
}
