package signal

import (
	"testing"
	"time"
)

func TestStructureBreakRejectsATUSDTRebound(t *testing.T) {
	// Bybit ATUSDT linear 4h candles ending 2026-12-01 at 12:00 UTC.
	base := time.UnixMilli(1795752000000)
	hlc := [][3]float64{
		{0.05339, 0.05188, 0.05281},
		{0.05438, 0.05232, 0.05311},
		{0.05997, 0.05311, 0.05626},
		{0.05821, 0.05452, 0.05562},
		{0.0571, 0.05514, 0.05567},
		{0.05771, 0.05567, 0.05737},
		{0.05841, 0.05247, 0.05324},
		{0.05395, 0.05104, 0.05124},
		{0.05195, 0.0507, 0.05109},
		{0.05129, 0.04938, 0.05009},
		{0.05088, 0.04886, 0.05072},
		{0.05176, 0.05008, 0.05154},
		{0.05182, 0.05014, 0.05119},
		{0.05137, 0.04902, 0.04942},
		{0.05111, 0.04941, 0.05044},
		{0.05327, 0.05028, 0.05199},
		{0.05284, 0.05093, 0.0518},
		{0.05398, 0.05163, 0.05386},
		{0.05498, 0.0519, 0.05194},
		{0.05313, 0.05149, 0.05214},
		{0.0535, 0.04977, 0.05045},
		{0.05144, 0.04916, 0.04993},
		{0.05261, 0.04961, 0.05243},
		{0.05333, 0.04686, 0.04908},
		{0.05258, 0.04769, 0.04995},
		{0.05018, 0.04695, 0.04794},
	}
	candles := make([]Candle, len(hlc))
	for i, prices := range hlc {
		candles[i] = Candle{
			Time: base.Add(time.Duration(i) * 4 * time.Hour).UnixMilli(),
			High: prices[0], Low: prices[1], Close: prices[2],
		}
	}
	for _, cfg := range []Config{
		{Name: StructureBreakShortName},
		{Name: StructureBreakShortName, Params: map[string]any{"min_trend_bars": 1}},
	} {
		if got, ok := DetectStructureBreak(candles, cfg); ok {
			t.Errorf("local rebound qualified as an uptrend: %+v (params %v)", got, cfg.Params)
		}
	}
}

func TestStructureBreakMinimumGrowthOnPGUSDT(t *testing.T) {
	// Bybit PGUSDT 4h candles through the recorded 2026-12-01 break.
	base := time.UnixMilli(1795752000000)
	hlc := [][3]float64{
		{173.84, 172.51, 172.92},
		{172.92, 172.01, 172.44},
		{173.07, 172, 172.77},
		{173.5, 172.48, 172.79},
		{173.7, 172.38, 173.14},
		{173.14, 173, 173},
		{173, 173, 173},
		{173.24, 173, 173.04},
		{173.04, 173.04, 173.04},
		{173.26, 173.04, 173.26},
		{173.41, 173.22, 173.22},
		{173.36, 173.16, 173.21},
		{173.21, 173.13, 173.13},
		{173.35, 173.13, 173.21},
		{173.31, 173.14, 173.31},
		{173.38, 173.25, 173.25},
		{173.25, 173.25, 173.25},
		{173.25, 173.08, 173.08},
		{173.5, 172.9, 173.5},
		{173.5, 172.69, 173.31},
		{173.77, 172.74, 172.74},
		{173.26, 172.37, 172.98},
		{174.16, 172.92, 173.45},
		{174.81, 173.07, 173.59},
		{173.59, 172.93, 172.93},
		{173.47, 172.56, 172.56},
		{173.08, 171.52, 172.33},
	}
	candles := make([]Candle, len(hlc))
	for i, prices := range hlc {
		candles[i] = Candle{Time: base.Add(time.Duration(i) * 4 * time.Hour).UnixMilli(), High: prices[0], Low: prices[1], Close: prices[2]}
	}
	for _, tc := range []struct {
		min   any
		fires bool
	}{{nil, true}, {0.0, true}, {1.63, true}, {1.64, false}, {2.0, false}, {-1.0, false}, {"invalid", false}} {
		cfg := Config{Name: StructureBreakShortName}
		if tc.min != nil {
			cfg.Params = map[string]any{"min_trend_growth_pct": tc.min}
		}
		if _, ok := DetectStructureBreak(candles, cfg); ok != tc.fires {
			t.Errorf("minimum %v: signal=%v, want %v", tc.min, ok, tc.fires)
		}
	}
}
