package main

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"sis/pkg/models"
)

const archiveListPageSize = 40
const archiveEventPageSize = 150

func archiveOffset(r *http.Request) (int, bool) {
	raw := r.URL.Query().Get("offset")
	if raw == "" {
		return 0, true
	}
	n, err := strconv.Atoi(raw)
	return n, err == nil && n >= 0
}

func (s *Server) ListStrategyArchive(w http.ResponseWriter, r *http.Request) {
	offset, ok := archiveOffset(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "Некорректная страница")
		return
	}
	var items json.RawMessage
	err := s.pool.QueryRow(r.Context(), `
		WITH structure_runs AS (`+structureArchiveSource+`),
		cards AS (
			SELECT st.id::text AS id, st.symbol, st.direction, st.strategy_type, st.status,
			       a.label AS account_label, a.exchange, b.name AS bot_name,
			       COUNT(*) AS cycle_count, MAX(c.ended_at) AS ended_at,
			       CASE WHEN COUNT(c.realized_pnl) = COUNT(*) THEN SUM(c.realized_pnl) END AS pnl
			FROM strategies st
			JOIN exchange_accounts a ON a.id = st.account_id
			LEFT JOIN bots b ON b.id = COALESCE(st.origin_bot_id, st.bot_id)
			JOIN strategy_cycles c ON c.strategy_id = st.id AND c.ended_at IS NOT NULL
			WHERE st.owner_id = $1 AND ($2 = '' OR a.id::text = $2)
			GROUP BY st.id, a.id, b.id
			UNION ALL
			SELECT archive_id, symbol, 'short', 'structure', 'stopped',
			       account_label, exchange, bot_name, COUNT(*), MAX(ended_at),
			       CASE WHEN COUNT(pnl) = COUNT(*) THEN SUM(pnl) END
			FROM structure_runs
			WHERE ($2 = '' OR account_id::text = $2)
			GROUP BY archive_id, symbol, account_label, exchange, bot_name
		)
		SELECT COALESCE(jsonb_agg(to_jsonb(card) ORDER BY card.ended_at DESC, card.id DESC), '[]'::jsonb)
		FROM (SELECT * FROM cards ORDER BY ended_at DESC, id DESC LIMIT $3 OFFSET $4) card`, UserIDFromCtx(r.Context()), r.URL.Query().Get("account_id"), archiveListPageSize+1, offset).Scan(&items)
	s.writeArchiveQuery(w, err, items)
}

func (s *Server) ListStrategyArchiveCycles(w http.ResponseWriter, r *http.Request) {
	offset, ok := archiveOffset(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "Некорректная страница")
		return
	}
	id := chi.URLParam(r, "id")
	if strings.HasPrefix(id, structureStrategyPrefix) {
		s.listStructureArchiveCycles(w, r, id, offset)
		return
	}
	var items json.RawMessage
	err := s.pool.QueryRow(r.Context(), `
		SELECT COALESCE((
			SELECT jsonb_agg(to_jsonb(cycle) ORDER BY cycle.cycle_num DESC)
			FROM (
				SELECT cycle_num, started_at, ended_at, result, realized_pnl AS pnl
				FROM strategy_cycles
				WHERE strategy_id = st.id AND ended_at IS NOT NULL
				ORDER BY cycle_num DESC LIMIT $3 OFFSET $4
			) cycle
		), '[]'::jsonb)
		FROM strategies st WHERE st.owner_id = $1 AND st.id::text = $2`,
		UserIDFromCtx(r.Context()), chi.URLParam(r, "id"), archiveListPageSize+1, offset).Scan(&items)
	s.writeArchiveQuery(w, err, items)
}

func archiveCycleFilter(raw string) (*int32, bool) {
	if raw == "all" {
		return nil, true
	}
	value, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || value < 0 {
		return nil, false
	}
	cycle := int32(value)
	return &cycle, true
}

// Hedge sessions can span several cycles and a reused strategy ID can represent
// unrelated sessions. Restrict hedge events to the intersection of both windows.
const archiveCycleScope = `
	WITH selected AS (
		SELECT st.id, st.owner_id, st.account_id, st.symbol, st.category, a.exchange,
		       c.id AS cycle_id, c.cycle_num, c.started_at, c.ended_at
		FROM strategies st
		JOIN exchange_accounts a ON a.id = st.account_id
		JOIN strategy_cycles c ON c.strategy_id = st.id
		WHERE st.owner_id = $1 AND st.id::text = $2 AND ($3::integer IS NULL OR c.cycle_num = $3)
		  AND c.ended_at IS NOT NULL
	), legs AS (
		SELECT id, cycle_id, started_at AS first_at, ended_at AS last_at, 'main' AS leg FROM selected
		UNION ALL
		SELECT h.id, p.cycle_id, GREATEST(p.started_at, hs.started_at),
		       LEAST(p.ended_at, COALESCE(hs.ended_at, p.ended_at)), 'hedge'
		FROM selected p
		JOIN hedge_sessions hs ON hs.main_strategy_id = p.id
		JOIN strategies h ON h.id = hs.hedge_strategy_id
			AND h.owner_id = p.owner_id AND h.account_id = p.account_id AND h.symbol = p.symbol
		WHERE hs.started_at <= p.ended_at AND COALESCE(hs.ended_at, p.ended_at) >= p.started_at
	)`

func (s *Server) GetStrategyArchiveCycle(w http.ResponseWriter, r *http.Request) {
	cycle, ok := archiveCycleFilter(chi.URLParam(r, "cycle"))
	if !ok {
		writeError(w, http.StatusBadRequest, "Некорректный цикл")
		return
	}

	id := chi.URLParam(r, "id")
	if strings.HasPrefix(id, structureStrategyPrefix) {
		s.getStructureArchiveCycle(w, r, id, cycle)
		return
	}
	ctx := r.Context()
	var symbol, category, exchange string
	var from, to time.Time
	var executions, cycles json.RawMessage
	var hasHedge bool
	err := s.pool.QueryRow(ctx, archiveCycleScope+`
		SELECT period.symbol, period.category, period.exchange, period.started_at, period.ended_at,
		       EXISTS (SELECT 1 FROM legs WHERE leg = 'hedge'),
		       (SELECT jsonb_agg(jsonb_build_object(
		           'cycle_num', cycle_num, 'started_at', started_at, 'ended_at', ended_at
		       ) ORDER BY started_at, cycle_num) FROM selected),
		       COALESCE((
		       SELECT jsonb_agg(to_jsonb(event) ORDER BY event.ts, event.kind, event.id)
		       FROM (
		           SELECT DISTINCT sl.id, l.leg, 'fill' AS kind, sl.filled_at AS ts, sl.side,
		                  sl.filled_price AS price, sl.qty, sl.level_idx AS level,
		                  NULL::text AS result, NULL::numeric AS pnl, false AS partial
		           FROM legs l JOIN selected p ON p.cycle_id = l.cycle_id
		           JOIN strategy_levels sl ON sl.strategy_id = l.id
		           WHERE sl.filled_at >= l.first_at AND sl.filled_at <= l.last_at
		             AND (l.leg = 'hedge' OR sl.cycle_id = p.cycle_id)
		           UNION ALL
		           SELECT DISTINCT th.id, l.leg, 'close', th.closed_at,
		                  CASE WHEN th.direction = 'long' THEN 'Sell' ELSE 'Buy' END,
		                  th.exit_price, th.qty::text, NULL::integer, th.result,
		                  COALESCE(th.net_pnl, th.pnl), COALESCE(th.is_partial, false)
		           FROM legs l JOIN selected p ON p.cycle_id = l.cycle_id
		           JOIN trade_history th ON th.strategy_id = l.id
		           WHERE th.owner_id = p.owner_id
		             AND ((l.leg = 'main' AND th.cycle_num = p.cycle_num)
		                OR (l.leg = 'hedge' AND th.closed_at >= l.first_at AND th.closed_at <= l.last_at))
		       ) event), '[]'::jsonb)
		FROM (
		    SELECT symbol, category, exchange, min(started_at) AS started_at, max(ended_at) AS ended_at
		    FROM selected GROUP BY symbol, category, exchange
		) period`, UserIDFromCtx(ctx), chi.URLParam(r, "id"), cycle).
		Scan(&symbol, &category, &exchange, &from, &to, &hasHedge, &cycles, &executions)
	if err != nil {
		s.writeArchiveQuery(w, err, nil)
		return
	}

	s.writeArchiveCycle(w, r, exchange, symbol, category, from, to, cycles, executions, hasHedge)
}

func (s *Server) writeArchiveCycle(w http.ResponseWriter, r *http.Request, exchange, symbol, category string, from, to time.Time, cycles, executions json.RawMessage, hasHedge bool) {
	ctx := r.Context()
	market := models.MarketFutures
	if category == "spot" {
		market = models.MarketSpot
	}
	window := newArchiveCandleWindow(exchange, symbol, market, from, to)
	candles, marketErr := s.archiveCandles.load(ctx, window)
	if marketErr != nil || len(candles) == 0 {
		stored, err := s.storedArchiveCandles(r, window)
		if err != nil {
			log.Printf("strategy archive candles: %v", err)
		} else {
			candles = mergeArchiveCandles(stored, candles)
		}
	}
	candleStatus := "available"
	if len(candles) == 0 {
		candleStatus = "empty"
		if marketErr != nil {
			candleStatus = "unavailable"
		}
		candles = []lvCandle{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"timeframe": window.timeframe, "candles": candles, "executions": executions, "has_hedge": hasHedge,
		"candle_status": candleStatus, "cycles": cycles,
	})
}

func (s *Server) storedArchiveCandles(r *http.Request, w archiveCandleWindow) ([]lvCandle, error) {
	var candles []lvCandle
	err := s.pool.QueryRow(r.Context(), `
		SELECT COALESCE(jsonb_agg(to_jsonb(bar) ORDER BY bar.t), '[]'::jsonb)
		FROM (
			SELECT floor(extract(epoch FROM open_time)*1000)::bigint AS t,
			       open AS o, high AS h, low AS l, close AS c, volume AS v
			FROM candles
			WHERE exchange = $1 AND symbol = $2 AND market = $3 AND timeframe = $4
			  AND open_time BETWEEN $5 AND $6
			ORDER BY open_time LIMIT 2400
		) bar`, w.exchange, w.symbol, w.market, w.timeframe, w.from, w.to).Scan(&candles)
	return candles, err
}

func mergeArchiveCandles(stored, exchange []lvCandle) []lvCandle {
	byTime := make(map[int64]lvCandle, len(stored)+len(exchange))
	for _, candles := range [][]lvCandle{stored, exchange} {
		for _, bar := range candles {
			byTime[bar.T] = bar
		}
	}
	result := make([]lvCandle, 0, len(byTime))
	for _, bar := range byTime {
		result = append(result, bar)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].T < result[j].T })
	return result
}

func (s *Server) GetStrategyArchiveEvents(w http.ResponseWriter, r *http.Request) {
	cycle, validCycle := archiveCycleFilter(chi.URLParam(r, "cycle"))
	offset, ok := archiveOffset(r)
	leg := r.URL.Query().Get("leg")
	if !validCycle || !ok || (leg != "" && leg != "main" && leg != "hedge") {
		writeError(w, http.StatusBadRequest, "Некорректный цикл, страница или нога")
		return
	}
	id := chi.URLParam(r, "id")
	if strings.HasPrefix(id, structureStrategyPrefix) {
		s.getStructureArchiveEvents(w, r, id, cycle, offset, leg)
		return
	}
	var events json.RawMessage
	err := s.pool.QueryRow(r.Context(), archiveCycleScope+`
		SELECT COALESCE((
			SELECT jsonb_agg(to_jsonb(event) ORDER BY event.ts DESC, event.id DESC)
			FROM (
			    SELECT DISTINCT e.id, l.leg, e.created_at AS ts, e.message, e.level, e.source
			    FROM legs l JOIN strategy_events e ON e.strategy_id = l.id
			    WHERE e.created_at >= l.first_at AND e.created_at <= l.last_at
			        AND ($6 = '' OR l.leg = $6)
			    ORDER BY ts DESC, id DESC LIMIT $4 OFFSET $5
			) event), '[]'::jsonb)
		WHERE EXISTS (SELECT 1 FROM selected)`, UserIDFromCtx(r.Context()), chi.URLParam(r, "id"), cycle, archiveEventPageSize+1, offset, leg).Scan(&events)
	s.writeArchiveQuery(w, err, events)
}

func archiveTimeframe(duration time.Duration) models.Timeframe {
	for _, tf := range []models.Timeframe{models.TF1m, models.TF5m, models.TF15m, models.TF1h, models.TF4h} {
		if duration <= 1400*time.Duration(models.TimeframeMinutes[tf])*time.Minute {
			return tf
		}
	}
	return models.TF1d
}

func (s *Server) writeArchiveQuery(w http.ResponseWriter, err error, data json.RawMessage) {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusNotFound, "История стратегии не найдена")
	case err != nil:
		log.Printf("strategy archive: %v", err)
		writeError(w, http.StatusInternalServerError, "Не удалось загрузить архив стратегии")
	default:
		writeJSON(w, http.StatusOK, data)
	}
}
