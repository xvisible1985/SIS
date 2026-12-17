package main

import (
	"sis/pkg/trader"
	"strconv"
	"time"
)

// Bybit's createdTime can be the opening time of a long-lived position.
// Its updatedTime reflects the close in the closed-PnL response.
func closedPnlTime(p trader.ClosedPnl, exchange string) (time.Time, bool) {
	values := []string{p.CreatedTime}
	if exchange == "bybit" {
		values = []string{p.UpdatedTime, p.CreatedTime}
	}
	for _, value := range values {
		ms, err := strconv.ParseInt(value, 10, 64)
		if err == nil && ms > 0 {
			return time.UnixMilli(ms), true
		}
	}
	return time.Time{}, false
}
