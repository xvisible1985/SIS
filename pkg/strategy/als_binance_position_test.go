package strategy

import (
	"context"
	"testing"

	"sis/pkg/trader"
)

type alsBinanceSnapshotExchange struct {
	trader.Exchange
}

func (alsBinanceSnapshotExchange) FetchPositions(context.Context) ([]trader.Position, error) {
	return []trader.Position{{Symbol: "REZUSDT", Size: "15201", EntryPrice: "0.003798", PositionIdx: 1}}, nil
}

func TestBinanceReconcileSeedsALSMainPosition(t *testing.T) {
	ar := &AccountRunner{
		exchangeName: "binance", exchange: alsBinanceSnapshotExchange{},
		positions: map[string]float64{}, posAvgEntry: map[string]float64{}, posAvgEntrySize: map[string]float64{}, posLeverage: map[string]float64{},
	}
	main := &StrategyRunner{runner: ar, strategy: Strategy{ID: "main", Symbol: "REZUSDT", HedgeMode: true, Direction: DirectionLong}, cycle: &Cycle{}, tpOrderID: "tp"}
	main.handlePositionCloseRetry(context.Background())
	if got := ar.GetPositionAvgEntry("REZUSDT", alsMainPositionIdx(DirectionShort)); got != 0.003798 {
		t.Fatalf("ALS main entry=%v", got)
	}
	if got := ar.GetPositionSizeCoins("REZUSDT", 1); got != 15201 {
		t.Fatalf("ALS main size=%v", got)
	}
	if main.cycle == nil {
		t.Fatal("open main position was closed locally")
	}
}
