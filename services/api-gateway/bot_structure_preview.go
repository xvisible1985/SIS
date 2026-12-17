package main

import (
	"context"
	"errors"
	"math"
	"strconv"
	"time"

	"sis/pkg/signal"
	"sis/pkg/strategy"
	"sis/pkg/trader"
	"sis/pkg/trader/binance"
)

func (cfg botCfgJSON) structureSignal() (signal.Config, bool) {
	for _, ref := range cfg.ActivationSignals {
		if ref.CustomSignalID == "" && ref.Name == signal.StructureBreakShortName {
			return signal.Config{Name: ref.Name, Params: ref.Params}, true
		}
	}
	return signal.Config{}, false
}

func (cfg botCfgJSON) validateStructureSignal() error {
	sc, ok := cfg.structureSignal()
	if !ok {
		return nil
	}
	if len(cfg.ActivationSignals) != 1 || cfg.BotKind != "signal" ||
		(cfg.Category != "" && cfg.Category != "linear") || cfg.Direction != "short" {
		return errors.New("Слом восходящей структуры выбирается как единственный сигнал SignalBot для шорта на USDT-фьючерсах")
	}
	if raw, exists := sc.Params["tf"]; exists {
		if tf, ok := raw.(string); !ok || tf == "" {
			return errors.New("Выберите поддерживаемый таймфрейм сигнала")
		}
	}
	if signal.StructureBreakTimeframe(sc) == "" {
		return errors.New("Выберите поддерживаемый таймфрейм сигнала")
	}
	if _, ok := signal.StructureBreakMinGrowthPct(sc); !ok {
		return errors.New("Минимальный рост должен быть неотрицательным числом")
	}
	size := cfg.structureSizing(sc)
	if size <= 0 || !finiteStructureValue(size) {
		return errors.New("Укажите в настройках бота положительный размер позиции в USDT")
	}
	for name, bounds := range map[string][2]float64{
		"pivot_left":        {1, 25},
		"pivot_right":       {1, 25},
		"min_trend_bars":    {1, 120},
		"stop_buffer_ticks": {0, 100},
	} {
		if _, exists := sc.Params[name]; !exists {
			continue
		}
		value := sc.Float(name, math.NaN())
		if !finiteStructureValue(value) || math.Trunc(value) != value || value < bounds[0] || value > bounds[1] {
			return errors.New("Параметры экстремумов, длительности тренда и отступа стопа должны быть целыми числами в допустимом диапазоне")
		}
	}
	return nil
}

// structureSizing always treats the configured amount as position notional.
// Signal params are only consulted for legacy bots created before sizing moved to the bot.
func (cfg botCfgJSON) structureSizing(sc signal.Config) float64 {
	if cfg.StructureSizeUSDT != nil {
		return *cfg.StructureSizeUSDT
	}
	return sc.Float("size_usdt", 20)
}

func finiteStructureValue(x float64) bool {
	return !math.IsNaN(x) && !math.IsInf(x, 0)
}

type structureScanLevels struct {
	SignalCandleTime int64   `json:"signal_candle_time"`
	ReferencePrice   float64 `json:"reference_price"`
	StopPrice        float64 `json:"stop_price"`
	EstimatedTP      float64 `json:"estimated_tp"`
}

func estimateStructureLevels(breakout signal.StructureBreak, tickSize, bufferTicks float64) *structureScanLevels {
	if tickSize <= 0 || !finiteStructureValue(tickSize) || !finiteStructureValue(breakout.PivotHigh) || !finiteStructureValue(breakout.Close) {
		return nil
	}
	stop := math.Round(breakout.PivotHigh/tickSize) * tickSize
	if stop < breakout.PivotHigh-tickSize*1e-8 {
		stop += tickSize
	}
	stop += bufferTicks * tickSize
	stop, _ = strconv.ParseFloat(trader.FormatPrice(stop, tickSize), 64)
	plan := strategy.StructureEntryPlan{
		SignalCandleAt: time.UnixMilli(breakout.CandleTime),
		StopPrice:      stop,
		RiskReward:     1,
		TickSize:       tickSize,
	}
	estimate, err := plan.ConfirmFill(strategy.DirectionShort, breakout.Close, 1)
	if err != nil {
		return nil
	}
	return &structureScanLevels{
		SignalCandleTime: breakout.CandleTime,
		ReferencePrice:   breakout.Close,
		StopPrice:        estimate.StopPrice,
		EstimatedTP:      *estimate.TakeProfitPrice,
	}
}

func (s *Server) structureSignalLevels(ctx context.Context, exchange, symbol string, cfg signal.Config) (structureScanLevels, trader.PubInstrumentInfo, bool) {
	interval := signal.StructureBreakTimeframe(cfg)
	if interval == "" {
		return structureScanLevels{}, trader.PubInstrumentInfo{}, false
	}
	candles := s.signalEngine.ForExchange(exchange).Hub().ClosedSnapshotOrFetch(symbol, interval)
	breakout, ok := signal.DetectStructureBreak(candles, cfg)
	if !ok {
		return structureScanLevels{}, trader.PubInstrumentInfo{}, false
	}
	getInstrument := trader.GetPublicInstrumentInfo
	if exchange == "binance" {
		getInstrument = binance.GetPublicInstrumentInfo
	}
	info, err := getInstrument(ctx, "linear", symbol)
	if err != nil {
		return structureScanLevels{}, trader.PubInstrumentInfo{}, false
	}
	levels := estimateStructureLevels(breakout, info.TickSize, cfg.Float("stop_buffer_ticks", 1))
	if levels == nil {
		return structureScanLevels{}, trader.PubInstrumentInfo{}, false
	}
	return *levels, info, true
}
