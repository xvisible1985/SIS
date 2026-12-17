package main

import (
	"sis/pkg/trader"
	"testing"
	"time"
)

func TestClosedPnlTimeUsesBybitUpdate(t *testing.T) {
	p := trader.ClosedPnl{CreatedTime: "1760000000000", UpdatedTime: "1760259200000"}
	got, ok := closedPnlTime(p, "bybit")
	if !ok || !got.Equal(time.UnixMilli(1760259200000)) {
		t.Fatalf("got %v %t", got, ok)
	}
	got, ok = closedPnlTime(p, "binance")
	if !ok || !got.Equal(time.UnixMilli(1760000000000)) {
		t.Fatalf("got %v %t", got, ok)
	}
	p.UpdatedTime = "invalid"
	got, ok = closedPnlTime(p, "bybit")
	if !ok || !got.Equal(time.UnixMilli(1760000000000)) {
		t.Fatalf("fallback %v %t", got, ok)
	}
	if _, ok = closedPnlTime(trader.ClosedPnl{}, "bybit"); ok {
		t.Fatal("accepted empty timestamp")
	}
}
