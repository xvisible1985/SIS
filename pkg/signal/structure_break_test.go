package signal

import (
	"testing"
	"time"
)

func structureCandles(interval time.Duration) []Candle {
	const start = 1767225600000 // 2026-01-01 00:00 UTC
	hlc := [][3]float64{
		{100, 95, 98}, {105, 97, 103}, {112, 99, 108}, {107, 97, 102},
		{103, 94, 98}, {109, 97, 104}, {114, 102, 110}, {120, 105, 117},
		{116, 104, 111}, {114, 104, 108}, {111, 101, 105}, {114, 105, 110},
		{116, 107, 114}, {117, 108, 115}, {118, 110, 116}, {117, 98, 99},
	}
	// A preceding 110 high gives the trend context. Extend the upswing before
	// the 120 peak so the trend length can be tested independently of the fall.
	prices := append([][3]float64{{101, 94, 98}, {105, 97, 102}, {110, 99, 106}, {104, 96, 101}}, hlc[:7]...)
	for i := 1; i <= 8; i++ {
		step := float64(i) / 2
		prices = append(prices, [3]float64{114 + step, 102 + step/2, 110 + step})
	}
	hlc = append(prices, hlc[7:]...)
	candles := make([]Candle, len(hlc))
	for i, prices := range hlc {
		candles[i] = Candle{Time: start + int64(i)*interval.Milliseconds(), High: prices[0], Low: prices[1], Close: prices[2]}
	}
	return candles
}

func TestStructureBreakShortRegistryEmitsSellOnFirstCloseBelowHigherLow(t *testing.T) {
	sig, err := Build(Config{Name: "structure-break-short"})
	if err != nil {
		t.Fatal(err)
	}
	candles := structureCandles(4 * time.Hour)
	if got := sig.Compute(candles[:len(candles)-1]); got != Neutral {
		t.Fatalf("before the break got %s, want neutral", got)
	}
	if got := sig.Compute(candles); got != Sell {
		t.Fatalf("breaking close got %s, want sell", got)
	}
}

func TestDetectStructureBreak(t *testing.T) {
	cases := []struct {
		name       string
		interval   time.Duration
		config     Config
		modify     func([]Candle) []Candle
		shouldFire bool
	}{
		{name: "returns latest confirmed pivot high", interval: 4 * time.Hour, shouldFire: true},
		{name: "numeric hourly timeframe", interval: time.Hour, config: Config{Params: map[string]any{"tf": "60"}}, shouldFire: true},
		{name: "textual daily timeframe", interval: 24 * time.Hour, config: Config{Params: map[string]any{"tf": "1d"}}, shouldFire: true},
		{name: "wrong cadence", interval: time.Hour},
		{name: "unsupported interval", interval: 4 * time.Hour, config: Config{Params: map[string]any{"tf": "123"}}},
		{name: "bars after the peak do not extend the uptrend", interval: 4 * time.Hour, config: Config{Params: map[string]any{"min_trend_bars": 14}}},
		{name: "peak lower than the preceding swing high", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			c[2].High = 125
			return c
		}},
		{name: "missing earlier high leaves market structure unconfirmed", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			return c[4:]
		}},
		{name: "pivot confirmed on breaking candle", interval: 4 * time.Hour, config: Config{Params: map[string]any{"pivot_right": 5}}},
		{name: "wick only", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			c[len(c)-1].Close = 101
			return c
		}},
		{name: "same level already broken", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			last := c[len(c)-1].Time
			step := (4 * time.Hour).Milliseconds()
			return append(c, Candle{Time: last + step, High: 119, Low: 100, Close: 104},
				Candle{Time: last + 2*step, High: 117, Low: 97, Close: 98})
		}},
		{name: "strictly higher high required", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			c[6].High = c[19].High
			return c
		}},
		{name: "strictly higher low required", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			c[22].Low = c[8].Low
			c[len(c)-1].Low, c[len(c)-1].Close = 91, 93
			return c
		}},
		{name: "gap within trend", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			return append(c[:9], c[10:]...)
		}},
		{name: "forming candle cannot trigger", interval: 4 * time.Hour, modify: func(c []Candle) []Candle {
			c[len(c)-1].Unconfirmed = true
			return c
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			candles := structureCandles(tc.interval)
			if tc.modify != nil {
				candles = tc.modify(candles)
			}
			got, ok := DetectStructureBreak(candles, tc.config)
			if ok != tc.shouldFire {
				t.Fatalf("break = %+v, found = %v, want %v", got, ok, tc.shouldFire)
			}
			if ok && (got.CandleTime != candles[len(candles)-1].Time || got.PivotHigh != 120 || got.Close != 99) {
				t.Fatalf("unexpected structure break: %+v", got)
			}
		})
	}
}

func TestStructureBreakClosedSnapshotRejectsAgedUnconfirmedBar(t *testing.T) {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	candles := []Candle{
		{Time: base.Add(-4 * time.Hour).UnixMilli()},
		{Time: base.UnixMilli()},
		{Time: base.Add(4 * time.Hour).UnixMilli(), Unconfirmed: true},
	}
	beforeNextClose := base.Add(7 * time.Hour)
	if got := currentClosedSnapshot(candles, "240", beforeNextClose); len(got) != 2 || got[1].Time != base.UnixMilli() {
		t.Fatalf("before next close got %+v, want the two closed candles", got)
	}
	atNextClose := base.Add(8 * time.Hour)
	if got := currentClosedSnapshot(candles, "240", atNextClose); len(got) != 0 {
		t.Fatalf("aged unfinished candle made cache usable: %+v", got)
	}
}

func TestStructureBreakPreviewUsesConfiguredClosedTimeframe(t *testing.T) {
	for _, tc := range []struct {
		name, tf string
		step     time.Duration
	}{
		{name: "four hour default", step: 4 * time.Hour},
		{name: "one hour override", tf: "60", step: time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := Config{Name: StructureBreakShortName}
			if tc.tf != "" {
				cfg.Params = map[string]any{"tf": tc.tf}
			}
			const symbol = "STRUCTURETESTUSDT"
			candles := structureCandles(tc.step)
			lastOpen := time.Now().UTC().Truncate(tc.step).Add(-tc.step)
			for i := range candles {
				candles[i].Time = lastOpen.Add(time.Duration(i-(len(candles)-1)) * tc.step).UnixMilli()
			}
			forming := Candle{Time: lastOpen.Add(tc.step).UnixMilli(), High: 130, Low: 108, Close: 129, Unconfirmed: true}
			hub := &KlineHub{buffers: map[string][]Candle{}}
			hub.buffers[hub.key(symbol, StructureBreakTimeframe(cfg))] = append(candles, forming)
			hub.buffers[hub.key(symbol, "15")] = structureCandles(15 * time.Minute)
			engine := &Engine{hub: hub}
			if got := engine.ComputeMultiTFState(symbol, []Config{cfg}); got != Sell {
				t.Fatalf("preview = %s, want sell on the latest closed candle", got)
			}
		})
	}
}
