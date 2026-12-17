package trader

import "testing"

func TestClosedPnlAmounts(t *testing.T) {
	p := ClosedPnl{Category: "linear", Side: "Buy", AvgEntryPrice: "100", AvgExitPrice: "90", Qty: "2", ClosedPnl: "19.5"}
	gross, net := ClosedPnlAmounts(p, true, 0.4, 0.1)
	if gross != 20 || net != 19.5 {
		t.Fatalf("Bybit gross=%v net=%v", gross, net)
	}
	p.ClosedPnl = "20"
	gross, net = ClosedPnlAmounts(p, false, 0.5, 0)
	if gross != 20 || net != 19.5 {
		t.Fatalf("Binance gross=%v net=%v", gross, net)
	}
}
