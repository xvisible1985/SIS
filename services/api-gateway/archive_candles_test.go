package main

import (
	"context"
	"testing"
	"time"

	"sis/pkg/models"
)

func TestArchiveCandleHistoryUsesExchangeAndIncludesEarlierCandles(t *testing.T) {
	from := time.Date(2026, 12, 1, 10, 2, 45, 0, time.UTC)
	to := from.Add(3 * time.Hour)
	window := newArchiveCandleWindow("binance", "BTCUSDT", models.MarketFutures, from, to)
	if window.from != from.Truncate(time.Minute).Add(-120*time.Minute) || !window.to.After(to) {
		t.Fatalf("cycle window missing surrounding history: %+v", window)
	}
	var calls int
	history := archiveCandleHistory{fetch: func(_ context.Context, w archiveCandleWindow) ([]models.Candle, error) {
		calls++
		if w.exchange != "binance" || w.symbol != "BTCUSDT" || w.timeframe != models.TF1m {
			t.Fatalf("wrong market source: %+v", w)
		}
		return []models.Candle{
			{OpenTime: from.Truncate(time.Minute), Close: 101},
			{OpenTime: w.from, Close: 100},
			{OpenTime: w.from, Close: 100},
		}, nil
	}}
	for i := 0; i < 2; i++ {
		bars, err := history.load(context.Background(), window)
		if err != nil || len(bars) != 2 || bars[0].T >= from.UnixMilli() || bars[1].C != 101 {
			t.Fatalf("missing chronological context: %+v, %v", bars, err)
		}
	}
	if calls != 1 {
		t.Fatalf("got %d exchange calls for the same window, want 1", calls)
	}
}
