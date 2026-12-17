//go:build integration

package main

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"sis/pkg/trader"
)

func TestPaperOrderStoreExecutesOnce(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	var owner, other, account, order string
	createUser := func(email string, dest *string) {
		t.Helper()
		if err := s.pool.QueryRow(ctx, `INSERT INTO users(email) VALUES($1) RETURNING id`, email).Scan(dest); err != nil {
			t.Fatal(err)
		}
	}
	createUser("paper-store-owner@example.test", &owner)
	createUser("paper-store-other@example.test", &other)
	if err := s.pool.QueryRow(ctx, `INSERT INTO paper_accounts(owner_id,label,exchange,initial_balance)
  VALUES($1,'Test','bybit',1000) RETURNING id`, owner).Scan(&account); err != nil {
		t.Fatal(err)
	}
	req := trader.OrderRequest{Symbol: "BTCUSDT", Category: "linear", Side: "Buy", OrderType: "Market", Qty: "2", PositionIdx: 1}
	if err := s.pool.QueryRow(ctx, `INSERT INTO paper_orders(account_id,client_order_id,symbol,category,request)
  VALUES($1,'test-1','BTCUSDT','linear',$2) RETURNING id`, account, req).Scan(&order); err != nil {
		t.Fatal(err)
	}
	quote := trader.PaperQuote{Bid: 99, Ask: 101}
	if err := s.applyPaperOrder(ctx, other, account, order, quote, 100); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("other owner: %v", err)
	}
	for range 2 {
		if err := s.applyPaperOrder(ctx, owner, account, order, quote, 100); err != nil {
			t.Fatal(err)
		}
	}
	var fills int
	var status string
	var qty float64
	if err := s.pool.QueryRow(ctx, `SELECT o.status,p.quantity,(SELECT count(*) FROM paper_fills WHERE order_id=o.id)
  FROM paper_orders o JOIN paper_positions p ON p.account_id=o.account_id WHERE o.id=$1`, order).Scan(&status, &qty, &fills); err != nil {
		t.Fatal(err)
	}
	if status != "Filled" || qty != 2 || fills != 1 {
		t.Fatalf("status=%s qty=%v fills=%d", status, qty, fills)
	}
}
