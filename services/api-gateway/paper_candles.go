package main

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"sis/pkg/exchange/binance"
	"sis/pkg/exchange/bybit"
	"sis/pkg/models"
)

func (s *Server) PaperCandles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	symbol := strings.ToUpper(q.Get("symbol"))
	tf := q.Get("tf")
	switch tf {
	case "1m", "5m", "15m", "1h", "4h", "1d":
	default:
		writeError(w, http.StatusBadRequest, "Неизвестный таймфрейм")
		return
	}
	before := int64(4102444800)
	if raw := q.Get("before"); raw != "" {
		var err error
		before, err = strconv.ParseInt(raw, 10, 64)
		if err != nil || before <= 0 || before > 4102444800 {
			writeError(w, http.StatusBadRequest, "Некорректное время")
			return
		}
	}
	if !paperSymbolRE.MatchString(symbol) {
		writeError(w, http.StatusBadRequest, "Неизвестная монета")
		return
	}
	var candles []byte
	var exchange string
	err := s.pool.QueryRow(r.Context(), `
		SELECT a.exchange, COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.time) FROM (
			SELECT extract(epoch FROM open_time)::bigint AS time, open,high,low,close
			FROM candles WHERE exchange=a.exchange AND symbol=$3 AND market='futures'
			AND timeframe=$4 AND open_time<to_timestamp($5::double precision)
			ORDER BY open_time DESC LIMIT 250
		) c),'[]'::jsonb)
		FROM paper_accounts a WHERE id::text=$1 AND owner_id=$2`,
		chi.URLParam(r, "id"), UserIDFromCtx(r.Context()), symbol, tf, before).Scan(&exchange, &candles)
	if err != nil {
		writeError(w, http.StatusNotFound, "Свечи виртуального аккаунта недоступны")
		return
	}
	var stored []struct{ High, Low float64 }
	if err := json.Unmarshal(candles, &stored); err != nil {
		writeError(w, http.StatusServiceUnavailable, "История свечей недоступна")
		return
	}
	flat := 0
	for _, bar := range stored {
		if bar.High == bar.Low {
			flat++
		}
	}
	if len(stored) == 0 || flat > len(stored)/2 {
		interval := time.Duration(models.TimeframeMinutes[models.Timeframe(tf)]) * time.Minute
		end := time.Now().UTC()
		if q.Get("before") != "" {
			end = time.Unix(before, 0).UTC().Add(-time.Millisecond)
		}
		fetch := bybit.FetchCandles
		if exchange == "binance" {
			fetch = binance.FetchCandles
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		history, err := fetch(ctx, symbol, models.MarketFutures, models.Timeframe(tf), end.Add(-250*interval), end)
		if err == nil {
			type candle struct {
				Time  int64   `json:"time"`
				Open  float64 `json:"open"`
				High  float64 `json:"high"`
				Low   float64 `json:"low"`
				Close float64 `json:"close"`
			}
			out := make([]candle, 0, len(history))
			for _, bar := range history {
				if bar.OpenTime.Before(end) {
					out = append(out, candle{bar.OpenTime.Unix(), bar.Open, bar.High, bar.Low, bar.Close})
				}
			}
			sort.Slice(out, func(i, j int) bool { return out[i].Time < out[j].Time })
			writeJSON(w, http.StatusOK, out)
			return
		}
	}
	writeJSON(w, http.StatusOK, json.RawMessage(candles))
}
