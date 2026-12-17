//go:build integration

package main

import (
	"context"
	"errors"
	"testing"

	"sis/pkg/trader"
)

// createTestAccountExchange is createTestAccount's counterpart for a specific exchange —
// used to exercise computeBotStrategyCols's Plan #4b/#4c auto-raise dispatch against a
// Binance account, which createTestAccount (hardcoded to "bybit") can't do.
func createTestAccountExchange(t *testing.T, s *Server, userID, exchange string) string {
	t.Helper()
	s.encKey = testEncKey
	var id string
	err := s.pool.QueryRow(context.Background(),
		`INSERT INTO exchange_accounts (owner_id, exchange, label, api_key_enc, secret_enc)
		 VALUES ($1,$2,'test','enc_key','enc_secret') RETURNING id`, userID, exchange,
	).Scan(&id)
	if err != nil {
		t.Fatalf("createTestAccountExchange: %v", err)
	}
	t.Cleanup(func() {
		s.pool.Exec(context.Background(), "DELETE FROM exchange_accounts WHERE id=$1", id)
	})
	return id
}

// TestComputeBotStrategyCols_RaisesGridSizeByAccountExchange locks in Plan #4b/#4c's
// grid_size_usdt auto-raise dispatch: a bot bound to a Binance account must have its
// minimum-order check performed against Binance's own MinOrderUSDT, not Bybit's — using
// the wrong exchange's minimum here could under-raise (leaving grid_size_usdt below what
// Binance actually requires, reproducing the live "-1111 Precision" rejection one step
// earlier, at order placement) or over-raise (an unnecessarily large position for a
// symbol Bybit prices very differently).
func TestComputeBotStrategyCols_RaisesGridSizeByAccountExchange(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	userID := createWHUser(t, s, "cbsccols")
	binanceAcctID := createTestAccountExchange(t, s, userID, "binance")
	bybitAcctID := createTestAccountExchange(t, s, userID, "bybit")

	origBybit, origBinance := bybitGetPublicInstrumentInfo, binanceGetPublicInstrumentInfo
	t.Cleanup(func() { bybitGetPublicInstrumentInfo, binanceGetPublicInstrumentInfo = origBybit, origBinance })

	bybitGetPublicInstrumentInfo = func(ctx context.Context, category, symbol string) (trader.PubInstrumentInfo, error) {
		return trader.PubInstrumentInfo{MinOrderUSDT: 5, MinQty: 0.001}, nil
	}
	binanceGetPublicInstrumentInfo = func(ctx context.Context, category, symbol string) (trader.PubInstrumentInfo, error) {
		return trader.PubInstrumentInfo{MinOrderUSDT: 100, MinQty: 0.001}, nil
	}

	cfg := botCfgJSON{GridSizeUSDT: 10} // below both minimums' 10% buffer, so both must raise it

	binanceCols, err := s.computeBotStrategyCols(ctx, cfg, "BTCUSDT", binanceAcctID, 0)
	if err != nil {
		t.Fatalf("binance account: computeBotStrategyCols: %v", err)
	}
	// 100 * 1.1 = 110, rounded up to one decimal by math.Ceil(x*10)/10 → 110.0
	if binanceCols.gridSize < 109 || binanceCols.gridSize > 111 {
		t.Errorf("binance account: gridSize = %.4f, want ~110 (raised to binance's MinOrderUSDT*1.1)", binanceCols.gridSize)
	}

	bybitCols, err := s.computeBotStrategyCols(ctx, cfg, "BTCUSDT", bybitAcctID, 0)
	if err != nil {
		t.Fatalf("bybit account: computeBotStrategyCols: %v", err)
	}
	// cfg.GridSizeUSDT=10 is already above bybit's MinOrderUSDT*1.1 (5.5), so it's left as-is.
	if bybitCols.gridSize != 10 {
		t.Errorf("bybit account: gridSize = %.4f, want 10 (unchanged, already above bybit's minimum)", bybitCols.gridSize)
	}
}

// TestComputeBotStrategyCols_RejectsSymbolNotOnAccountExchange is the regression test
// for the live bug (2026-10-18): the bot engine's scan-and-open universe
// (trader.FetchAllLinearSymbols, Bybit-only) is shared across every bot regardless of
// its account's exchange, so a Binance-account bot routinely matched a Bybit-only
// symbol and created a strategy stuck at 0 volume forever. computeBotStrategyCols
// already looked up the symbol's exchange info (for grid-size sizing) — it must now
// reject instead of silently continuing when that lookup fails.
func TestComputeBotStrategyCols_RejectsSymbolNotOnAccountExchange(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	userID := createWHUser(t, s, "cbscreject")
	binanceAcctID := createTestAccountExchange(t, s, userID, "binance")

	origBinance := binanceGetPublicInstrumentInfo
	t.Cleanup(func() { binanceGetPublicInstrumentInfo = origBinance })
	binanceGetPublicInstrumentInfo = func(ctx context.Context, category, symbol string) (trader.PubInstrumentInfo, error) {
		return trader.PubInstrumentInfo{}, errors.New("binance: no exchangeInfo entry for symbol PLAYSOUTUSDT")
	}

	cfg := botCfgJSON{GridSizeUSDT: 10}
	if _, err := s.computeBotStrategyCols(ctx, cfg, "PLAYSOUTUSDT", binanceAcctID, 0); err == nil {
		t.Error("computeBotStrategyCols = nil error, want a rejection for a symbol that doesn't exist on the account's exchange")
	}
}

func TestBotStockMetalsConsentIsIndependentOfSignalAndBoundToAccount(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createWHUser(t, s, "botstockmetals")
	account := createTestAccountExchange(t, s, owner, "bybit")
	botID := createTestBot(t, s, owner, "Stock consent", false)
	update := func(enabled bool, scope string) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, `UPDATE bots SET account_id=$2, strategy_config = jsonb_build_object(
			'bot_kind','matrix','auto_agree_bybit_stock_metals',$3::bool,'bybit_stock_metals_account_id',$4::text) WHERE id=$1`,
			botID, account, enabled, scope); err != nil {
			t.Fatal(err)
		}
	}
	update(true, account)
	if err := s.botStockMetalsAccess(ctx, botID, account, nil, false); err != nil {
		t.Fatal(err)
	}
	update(true, "another-account")
	if err := s.botStockMetalsAccess(ctx, botID, account, nil, false); !errors.Is(err, errBotStockMetalsDisabled) {
		t.Fatalf("unbound consent error = %v", err)
	}
	update(false, account)
	if err := s.botStockMetalsAccess(ctx, botID, account, nil, true); !errors.Is(err, errBotStockMetalsDisabled) {
		t.Fatalf("revoked consent error = %v", err)
	}
}
