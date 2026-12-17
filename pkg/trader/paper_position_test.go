package trader

import "testing"

func TestPaperPositionWeightedEntryAndReduceOnly(t *testing.T) {
	position := PaperPosition{Quantity: 2, EntryPrice: 100}
	add, err := ApplyPaperFill(position, OrderRequest{Side: "Buy", Qty: "2"}, 90, .001)
	if err != nil || add.Position.Quantity != 4 || add.Position.EntryPrice != 95 || add.Fee != .18 {
		t.Fatalf("add=%+v err=%v", add, err)
	}
	close, err := ApplyPaperFill(add.Position, OrderRequest{Side: "Sell", Qty: "6", ReduceOnly: true}, 110, .001)
	if err != nil || close.Position.Quantity != 0 || close.Quantity != 4 || close.RealizedPnL != 60 || close.Fee != .44 {
		t.Fatalf("close=%+v err=%v", close, err)
	}
	if _, err := ApplyPaperFill(close.Position, OrderRequest{Side: "Sell", Qty: "1", ReduceOnly: true}, 110, .001); err == nil {
		t.Fatal("reduce-only reopened a closed position")
	}
}

func TestPaperPositionShortCloseAndReverse(t *testing.T) {
	position := PaperPosition{Quantity: -3, EntryPrice: 100}
	fill, err := ApplyPaperFill(position, OrderRequest{Side: "Buy", Qty: "4"}, 90, 0)
	if err != nil || fill.Position.Quantity != 1 || fill.Position.EntryPrice != 90 || fill.RealizedPnL != 30 {
		t.Fatalf("fill=%+v err=%v", fill, err)
	}
}
