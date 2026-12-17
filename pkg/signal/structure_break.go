package signal

import (
	"math"
	"time"
)

const StructureBreakShortName = "structure-break-short"

// StructureBreak identifies the breaking candle and the last confirmed swing high.
type StructureBreak struct {
	CandleTime int64 // Open time as Unix milliseconds.
	PivotHigh  float64
	Close      float64
}

type structureBreakShort struct {
	config Config
}

func (s structureBreakShort) Compute(candles []Candle) State {
	if _, ok := DetectStructureBreak(candles, s.config); ok {
		return Sell
	}
	return Neutral
}

// StructureBreakTimeframe returns the canonical candle interval, or an empty
// string for an unsupported interval. The default is four hours.
func StructureBreakTimeframe(cfg Config) string {
	switch tf := cfg.Str("tf", "240"); tf {
	case "1d":
		return "D"
	case "1w":
		return "W"
	default:
		interval := bybitInterval(tf)
		for _, supported := range tfToBybit {
			if interval == supported {
				return interval
			}
		}
		return ""
	}
}

// DetectStructureBreak finds the first close below a higher low in the latest
// contiguous closed history. It measures the rising structure up to its peak,
// and requires that peak to clear the preceding swing high outside the local rise.
func DetectStructureBreak(candles []Candle, cfg Config) (StructureBreak, bool) {
	interval := StructureBreakTimeframe(cfg)
	left := structureBarCount(cfg, "pivot_left", 2)
	right := structureBarCount(cfg, "pivot_right", 2)
	minTrend := structureBarCount(cfg, "min_trend_bars", 12)
	minGrowth, validGrowth := StructureBreakMinGrowthPct(cfg)
	if interval == "" || left == 0 || right == 0 || minTrend == 0 || !validGrowth {
		return StructureBreak{}, false
	}

	for len(candles) > 0 && candles[len(candles)-1].Unconfirmed {
		candles = candles[:len(candles)-1]
	}
	if len(candles) == 0 || !validStructureCandle(candles[len(candles)-1]) {
		return StructureBreak{}, false
	}

	start := len(candles) - 1
	for start > 0 {
		prev := candles[start-1]
		if !validStructureCandle(prev) || nextBinanceOpen(time.UnixMilli(prev.Time).UTC(), interval).UnixMilli() != candles[start].Time {
			break
		}
		start--
	}
	candles = candles[start:]
	end := len(candles) - 1
	if end < minTrend {
		return StructureBreak{}, false
	}

	var highs, lows []int
	// A pivot at i needs the close at i+right, which must precede end.
	// The third high is the last confirmed high before the latest two.
	for i := end - right - 1; i >= left && (len(highs) < 3 || len(lows) < 2); i-- {
		high, low := len(highs) < 3, len(lows) < 2
		for j := i - left; j <= i+right && (high || low); j++ {
			if j == i {
				continue
			}
			high = high && candles[i].High > candles[j].High
			low = low && candles[i].Low < candles[j].Low
		}
		if high {
			highs = append(highs, i)
		}
		if low {
			lows = append(lows, i)
		}
	}
	if len(highs) != 3 || len(lows) != 2 ||
		candles[highs[0]].High <= candles[highs[1]].High ||
		candles[highs[0]].High <= candles[highs[2]].High ||
		candles[lows[0]].Low <= candles[lows[1]].Low ||
		highs[0]-min(highs[1], lows[1]) < minTrend {
		return StructureBreak{}, false
	}

	baseLow := candles[lows[1]].Low
	peak := candles[highs[0]].High
	if minGrowth > 0 && (peak-baseLow)/baseLow*100 < minGrowth {
		return StructureBreak{}, false
	}

	level := candles[lows[0]].Low
	breaking := candles[end]
	if breaking.Close >= level {
		return StructureBreak{}, false
	}
	for _, candle := range candles[lows[0]+1 : end] {
		if candle.Close < level {
			return StructureBreak{}, false
		}
	}
	return StructureBreak{CandleTime: breaking.Time, PivotHigh: peak, Close: breaking.Close}, true
}

// StructureBreakMinGrowthPct reads the optional minimum rise in percent.
// A missing or zero threshold leaves the structure rules unchanged.
func StructureBreakMinGrowthPct(cfg Config) (float64, bool) {
	if _, ok := cfg.Params["min_trend_growth_pct"]; !ok {
		return 0, true
	}
	value := cfg.Float("min_trend_growth_pct", math.NaN())
	return value, value >= 0 && !math.IsInf(value, 0)
}

func structureBarCount(cfg Config, key string, fallback int) int {
	value := cfg.Float(key, float64(fallback))
	if !(value >= 1 && value <= candleBufferSize) || value != math.Trunc(value) {
		return 0
	}
	return int(value)
}

func validStructureCandle(c Candle) bool {
	return !c.Unconfirmed && c.Low > 0 && c.Close >= c.Low && c.Close <= c.High && !math.IsInf(c.High, 0)
}
