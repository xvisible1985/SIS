package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"sis/pkg/strategy"
)

const structureStrategyPrefix = "structure:"

const structureStrategySelect = `
	SELECT t.entry_link, t.account_id, t.bot_id, b.name, t.symbol, t.state, t.notional, t.updated_at, t.trade, t.close_requested_at IS NOT NULL
	FROM bot_structure_trades t
	JOIN exchange_accounts a ON a.id=t.account_id
	LEFT JOIN bots b ON b.id=t.bot_id AND b.owner_id=a.owner_id
`

type structureStrategyRecord struct {
	link, accountID, botID, symbol, state string
	botName                               *string
	notional                              float64
	updatedAt                             time.Time
	trade                                 strategy.StructureTrade
	closeRequested                        bool
}

type structureStrategyScanner interface {
	Scan(...any) error
}

func scanStructureStrategy(scanner structureStrategyScanner) (structureStrategyRecord, error) {
	var record structureStrategyRecord
	var raw []byte
	err := scanner.Scan(&record.link, &record.accountID, &record.botID, &record.botName,
		&record.symbol, &record.state, &record.notional, &record.updatedAt, &raw, &record.closeRequested)
	if err != nil {
		return record, err
	}
	err = json.Unmarshal(raw, &record.trade)
	return record, err
}

type structurePlanView struct {
	strategy.StructureEntryPlan
	CloseRequested bool `json:"close_requested,omitempty"`
}

func (r structureStrategyRecord) planView() structurePlanView {
	return structurePlanView{StructureEntryPlan: r.trade.Plan, CloseRequested: r.closeRequested}
}

func (r structureStrategyRecord) fill() (price, volume float64, activeLevels int) {
	p := r.trade.Plan
	if r.state == strategy.StructureTradeLive && p.FillPrice != nil && p.FillQty != nil {
		return *p.FillPrice, *p.FillPrice * *p.FillQty, 1
	}
	return 0, 0, 0
}

func (s *Server) listStructureStrategies(ctx context.Context, userID, adminAccountID string) ([]structureStrategyRecord, error) {
	filter := "a.owner_id=$1"
	arg := userID
	if adminAccountID != "" {
		filter, arg = "t.account_id=$1", adminAccountID
	}
	rows, err := s.pool.Query(ctx, structureStrategySelect+" WHERE "+filter+
		" AND t.state IN ('queued','submitting','live') ORDER BY t.updated_at DESC", arg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var records []structureStrategyRecord
	for rows.Next() {
		record, err := scanStructureStrategy(rows)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

func (s *Server) readStructureStrategy(w http.ResponseWriter, r *http.Request, id string) (structureStrategyRecord, bool) {
	record, err := scanStructureStrategy(s.pool.QueryRow(r.Context(), structureStrategySelect+
		" WHERE t.entry_link=$1 AND a.owner_id=$2", strings.TrimPrefix(id, structureStrategyPrefix), UserIDFromCtx(r.Context())))
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "strategy not found")
	} else if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
	}
	return record, err == nil
}

func (s *Server) writeStructureStrategyState(w http.ResponseWriter, r *http.Request, id string) {
	record, ok := s.readStructureStrategy(w, r, id)
	if !ok {
		return
	}
	price, volume, filled := record.fill()
	startedAt := record.trade.LiveAt
	if startedAt.IsZero() {
		startedAt = record.trade.CreatedAt
	}
	levels := []map[string]any{}
	if filled > 0 {
		levels = append(levels, map[string]any{
			"level_idx": 1, "side": "Sell", "target_price": price, "filled_price": price,
			"size_usdt": volume, "status": "filled", "exchange_order_id": "",
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"cycle_num": 1, "start_price": price, "tp_order_id": "", "sl_order_id": "",
		"started_at": startedAt, "levels": levels, "volume_usdt": volume,
		"avg_entry": price, "structure": record.planView(),
	})
}

func (s *Server) CloseStructureStrategy(w http.ResponseWriter, r *http.Request) {
	id, err := url.PathUnescape(chi.URLParam(r, "id"))
	link, ok := strings.CutPrefix(id, structureStrategyPrefix)
	if err != nil || !ok || link == "" {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}
	var state string
	var requested bool
	// The row lock serializes the authorization/status check with worker transitions
	// and concurrent requests. Only the first live request sets the timestamp.
	err = s.pool.QueryRow(r.Context(), `
		WITH candidate AS MATERIALIZED (
			SELECT t.entry_link, t.state, t.close_requested_at
			FROM bot_structure_trades t
			JOIN exchange_accounts a ON a.id=t.account_id
			WHERE t.entry_link=$1 AND a.owner_id=$2
			FOR UPDATE OF t
		), requested AS (
			UPDATE bot_structure_trades t SET close_requested_at=NOW(), next_check_at=LEAST(t.next_check_at, NOW())
			FROM candidate c
			WHERE t.entry_link=c.entry_link AND c.state='live' AND c.close_requested_at IS NULL
			RETURNING t.entry_link
		)
		SELECT c.state, c.close_requested_at IS NOT NULL OR r.entry_link IS NOT NULL
		FROM candidate c LEFT JOIN requested r USING (entry_link)
	`, link, UserIDFromCtx(r.Context())).Scan(&state, &requested)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	if !requested {
		writeError(w, http.StatusConflict, "Структурная позиция должна быть открыта")
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"close_requested": true, "state": state})
}

func (s *Server) writeStructureStrategyEvents(w http.ResponseWriter, r *http.Request, id string) {
	record, ok := s.readStructureStrategy(w, r, id)
	if !ok {
		return
	}
	filter := "bot_id=$1 AND created_at >= $2 AND starts_with(message, $3)"
	args := []any{record.botID, record.trade.CreatedAt, record.symbol + " SHORT"}
	if record.state == strategy.StructureTradeClosed || record.state == strategy.StructureTradeFailed {
		args = append(args, record.updatedAt.Add(3*time.Second))
		filter += fmt.Sprintf(" AND created_at <= $%d", len(args))
	}
	if level := r.URL.Query().Get("level"); level != "" && level != "all" {
		args = append(args, level)
		filter += fmt.Sprintf(" AND level=$%d", len(args))
	}
	if date := r.URL.Query().Get("date"); date != "" {
		day, err := time.Parse("2006-01-02", date)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid date")
			return
		}
		args = append(args, day, day.AddDate(0, 0, 1))
		filter += fmt.Sprintf(" AND created_at >= $%d AND created_at < $%d", len(args)-1, len(args))
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit < 1 || limit > 500 {
		limit = 200
	}
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	args = append(args, limit, max(offset, 0))
	rows, err := s.pool.Query(r.Context(),
		"SELECT message, level, created_at, count(*) OVER () FROM bot_events WHERE "+filter+
			fmt.Sprintf(" ORDER BY created_at DESC LIMIT $%d OFFSET $%d", len(args)-1, len(args)), args...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	defer rows.Close()
	type event struct {
		Message   string    `json:"message"`
		Level     string    `json:"level"`
		CreatedAt time.Time `json:"created_at"`
	}
	events := []event{}
	total := 0
	for rows.Next() {
		var item event
		if err := rows.Scan(&item.Message, &item.Level, &item.CreatedAt, &total); err != nil {
			writeError(w, http.StatusInternalServerError, "db error")
			return
		}
		events = append(events, item)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": events, "total": total})
}
