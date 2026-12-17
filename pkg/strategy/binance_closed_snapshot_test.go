package strategy

import (
	"sis/pkg/trader"
	"testing"
)

func TestBinanceSnapshotClearsClosedHedge(t *testing.T) {
	ar := &AccountRunner{
		exchangeName:    "binance",
		positions:       map[string]float64{"REZUSDT:2": 48308},
		posAvgEntry:     map[string]float64{"REZUSDT:2": 0.002236},
		posAvgEntrySize: map[string]float64{"REZUSDT:2": 48308},
		posLeverage:     map[string]float64{"REZUSDT:2": 20},
	}
	ar.applyPositionSnapshot([]trader.Position{{Symbol: "REZUSDT", Size: "60385", EntryPrice: "0.003798", PositionIdx: 1}})
	if got := ar.GetPositionSizeCoins("REZUSDT", 2); got != 0 {
		t.Fatalf("closed short size=%v", got)
	}
	if got := ar.GetPositionAvgEntry("REZUSDT", 2); got != 0 {
		t.Fatalf("closed short entry=%v", got)
	}
	if got := ar.GetPositionSizeCoins("REZUSDT", 1); got != 60385 {
		t.Fatalf("open main size=%v", got)
	}
}
