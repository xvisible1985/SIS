package main

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"sis/pkg/exchange/binance"
	"sis/pkg/exchange/bybit"
	"sis/pkg/models"
)

const archiveHistoryBefore = 120
const archiveHistoryAfter = 20
const archiveHistoryPageSize = 800
const archiveHistoryCacheSize = 64
const archiveHistoryTTL = 2 * time.Minute

type archiveCandleWindow struct {
	exchange, symbol string
	market           models.Market
	timeframe        models.Timeframe
	from, to         time.Time // inclusive candle open times
}

func newArchiveCandleWindow(exchange, symbol string, market models.Market, from, to time.Time) archiveCandleWindow {
	tf := archiveTimeframe(to.Sub(from))
	span := time.Duration(models.TimeframeMinutes[tf]) * time.Minute
	start := from.UTC().Truncate(span).Add(-archiveHistoryBefore * span)
	end := to.UTC().Truncate(span).Add(archiveHistoryAfter * span)
	lastClosed := time.Now().UTC().Truncate(span).Add(-span)
	if end.After(lastClosed) {
		end = lastClosed
	}
	return archiveCandleWindow{exchange: exchange, symbol: symbol, market: market, timeframe: tf, from: start, to: end}
}

type archiveCandleCacheEntry struct {
	candles []lvCandle
	expires time.Time
}

type archiveCandleHistory struct {
	mu    sync.Mutex
	cache map[archiveCandleWindow]archiveCandleCacheEntry
	group singleflight.Group
	fetch func(context.Context, archiveCandleWindow) ([]models.Candle, error)
}

func (h *archiveCandleHistory) load(ctx context.Context, w archiveCandleWindow) ([]lvCandle, error) {
	if w.to.Before(w.from) {
		return []lvCandle{}, nil
	}
	key := fmt.Sprintf("%s/%s/%s/%s/%d/%d", w.exchange, w.symbol, w.market, w.timeframe, w.from.UnixMilli(), w.to.UnixMilli())
	result := h.group.DoChan(key, func() (any, error) {
		now := time.Now()
		h.mu.Lock()
		cached := h.cache[w]
		h.mu.Unlock()
		if now.Before(cached.expires) {
			return cached.candles, nil
		}

		fetch := h.fetch
		if fetch == nil {
			fetch = fetchArchiveCandleWindow
		}
		fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 8*time.Second)
		defer cancel()
		bars, err := fetch(fetchCtx, w)
		byTime := make(map[int64]lvCandle, len(bars))
		for _, bar := range bars {
			if bar.OpenTime.Before(w.from) || bar.OpenTime.After(w.to) {
				continue
			}
			ts := bar.OpenTime.UnixMilli()
			byTime[ts] = lvCandle{T: ts, O: bar.Open, H: bar.High, L: bar.Low, C: bar.Close, V: bar.Volume}
		}
		result := make([]lvCandle, 0, len(byTime))
		for _, bar := range byTime {
			result = append(result, bar)
		}
		sort.Slice(result, func(i, j int) bool { return result[i].T < result[j].T })
		if err == nil && len(result) > 0 {
			h.remember(w, result)
		}
		return result, err
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case item := <-result:
		return item.Val.([]lvCandle), item.Err
	}
}

func (h *archiveCandleHistory) remember(w archiveCandleWindow, candles []lvCandle) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cache == nil {
		h.cache = make(map[archiveCandleWindow]archiveCandleCacheEntry)
	}
	if len(h.cache) >= archiveHistoryCacheSize {
		var oldest archiveCandleWindow
		var expires time.Time
		for key, item := range h.cache {
			if expires.IsZero() || item.expires.Before(expires) {
				oldest, expires = key, item.expires
			}
		}
		delete(h.cache, oldest)
	}
	h.cache[w] = archiveCandleCacheEntry{candles: candles, expires: time.Now().Add(archiveHistoryTTL)}
}

func fetchArchiveCandleWindow(ctx context.Context, w archiveCandleWindow) ([]models.Candle, error) {
	var fetch func(context.Context, string, models.Market, models.Timeframe, time.Time, time.Time) ([]models.Candle, error)
	switch w.exchange {
	case "binance":
		fetch = binance.FetchCandles
	case "bybit":
		fetch = bybit.FetchCandles
	default:
		return nil, fmt.Errorf("unsupported chart exchange %q", w.exchange)
	}
	if !paperSymbolRE.MatchString(w.symbol) {
		return nil, fmt.Errorf("unsupported chart symbol %q", w.symbol)
	}
	span := time.Duration(models.TimeframeMinutes[w.timeframe]) * time.Minute
	candles := make([]models.Candle, 0)
	for start, pageNum := w.from, 0; !start.After(w.to) && pageNum < 3; pageNum++ {
		end := start.Add((archiveHistoryPageSize - 1) * span)
		if end.After(w.to) {
			end = w.to
		}
		page, err := fetch(ctx, w.symbol, w.market, w.timeframe, start, end.Add(span-time.Millisecond))
		if err != nil {
			return candles, err
		}
		candles = append(candles, page...)
		start = end.Add(span)
	}
	return candles, nil
}
