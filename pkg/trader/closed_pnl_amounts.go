package trader

import "strconv"

// ClosedPnlAmounts preserves Bybit's net closedPnl, which already includes
// opening/closing fees and funding. Binance's adapter supplies realized PnL
// before commission. Fees and funding remain available as separate columns.
func ClosedPnlAmounts(p ClosedPnl, isBybit bool, fees, funding float64) (gross, net float64) {
	value, _ := strconv.ParseFloat(p.ClosedPnl, 64)
	if !isBybit {
		return value, value - fees
	}
	entry, _ := strconv.ParseFloat(p.AvgEntryPrice, 64)
	exit, _ := strconv.ParseFloat(p.AvgExitPrice, 64)
	qty, _ := strconv.ParseFloat(p.Qty, 64)
	if entry > 0 && exit > 0 {
		if p.Category == "inverse" {
			gross = qty * (1/entry - 1/exit)
		} else {
			gross = qty * (exit - entry)
		}
		if p.Side == "Buy" {
			gross = -gross
		}
	} else {
		gross = value + fees + funding
	}
	return gross, value
}
