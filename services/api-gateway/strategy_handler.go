package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"sis/pkg/strategy"
	"sis/pkg/trader"
)

// nullableJSONB converts json.RawMessage to *string for nullable JSONB params.
// Pass the result to pgx with ($n::text)::jsonb in SQL.
func nullableJSONB(raw json.RawMessage) *string {
	if raw == nil {
		return nil
	}
	s := string(raw)
	return &s
}

// normSteps normalises a steps JSON pointer for comparison: nil, "null", "", and "[]"
// are all treated as "no steps" so that strategies created with NULL and later edited
// with an empty array don't falsely trigger a grid restart.
func normSteps(s *string) string {
	if s == nil {
		return ""
	}
	v := strings.TrimSpace(*s)
	if v == "" || v == "null" || v == "[]" {
		return ""
	}
	return v
}

// diffFloat reports whether two float64 values differ by more than a tiny epsilon.
// Prevents false positives from JSON/DB float representation noise (e.g. 3.5 vs 3.5000000000000004).
func diffFloat(a, b float64) bool {
	const eps = 1e-9
	diff := a - b
	return diff > eps || diff < -eps
}

// stepsEqual reports whether two steps JSON strings represent the same grid steps.
// Uses structural comparison to avoid false positives from PostgreSQL JSONB key ordering
// (JSONB returns keys alphabetically: "lots" before "price_move_pct", but the frontend
// sends them in declaration order, making normSteps string comparison always unequal).
func stepsEqual(a, b *string) bool {
	sa, sb := normSteps(a), normSteps(b)
	if sa == sb {
		return true
	}
	if sa == "" || sb == "" {
		return false
	}
	type step struct {
		PriceMovePct float64 `json:"price_move_pct"`
		Lots         float64 `json:"lots"`
	}
	var as, bs []step
	if json.Unmarshal([]byte(sa), &as) != nil || json.Unmarshal([]byte(sb), &bs) != nil {
		return false
	}
	if len(as) != len(bs) {
		return false
	}
	for i := range as {
		if math.Abs(as[i].PriceMovePct-bs[i].PriceMovePct) > 1e-9 {
			return false
		}
		if math.Abs(as[i].Lots-bs[i].Lots) > 1e-9 {
			return false
		}
	}
	return true
}

func ptrStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

type strategyPayload struct {
	AccountID              string          `json:"account_id"`
	Symbol                 string          `json:"symbol"`
	Category               string          `json:"category"`
	Direction              string          `json:"direction"`
	GridLevels             int             `json:"grid_levels"`
	GridActive             int             `json:"grid_active"`
	MaxStopActive          int             `json:"max_stop_active"`
	GridStepPct            float64         `json:"grid_step_pct"`
	GridSizeUSDT           float64         `json:"grid_size_usdt"`
	TPMode                 string          `json:"tp_mode"`
	TPPct                  float64         `json:"tp_pct"`
	SLType                 string          `json:"sl_type"`
	SLPct                  float64         `json:"sl_pct"`
	SignalFilter           bool            `json:"signal_filter"`
	Leverage               int             `json:"leverage"`
	MarginType             string          `json:"margin_type"`
	HedgeMode              bool            `json:"hedge_mode"`
	StrategyType           string          `json:"strategy_type"`
	SignalConfigs          json.RawMessage `json:"signal_configs"`
	Steps                  json.RawMessage `json:"steps"`
	TrailingStopEnabled    bool            `json:"trailing_stop_enabled"`
	TrailingActivationPct  *float64        `json:"trailing_activation_pct"`
	TrailingCallbackPct    *float64        `json:"trailing_callback_pct"`
	EntryOrderType         string          `json:"entry_order_type"`
	MatrixLevels           json.RawMessage `json:"matrix_levels"`
	SafeZonePct            float64         `json:"safe_zone_pct"`
	MatrixEntryLevel       json.RawMessage `json:"matrix_entry_level"`
	ProtectedBuild         bool            `json:"protected_build"`
	MatrixRebuildOnSL      bool            `json:"matrix_rebuild_on_sl"`
	MatrixRebuildFromEntry bool            `json:"matrix_rebuild_from_entry"`
	RelativeSlots          bool            `json:"relative_slots"`
	SizeAsMain             bool            `json:"size_as_main"`
	TPSignalName           *string         `json:"tp_signal_name"`
	TPSignalDir            *string         `json:"tp_signal_dir"`
	SLSignalName           *string         `json:"sl_signal_name"`
	SLSignalDir            *string         `json:"sl_signal_dir"`
	TPSignalConfigs        json.RawMessage `json:"tp_signal_configs"`
	SLSignalConfigs        json.RawMessage `json:"sl_signal_configs"`
	AdoptPositionData      json.RawMessage `json:"adopt_position_data,omitempty"`
	ApplyToBot             bool            `json:"applyToBot,omitempty"`
}

// applyStrategyToBotConfigSQL merges the synchronizable subset of one strategy row's
// current values into its owning bot's strategy_config template (shallow jsonb merge —
// every other key already in strategy_config, e.g. bot_kind or hedge activation fields,
// is left untouched). Run only after the strategy's own UPDATE has committed, so the
// subquery reads the just-saved values.
const applyStrategyToBotConfigSQL = `
	UPDATE bots SET strategy_config = strategy_config || (
		SELECT jsonb_build_object(
			'grid_levels', s.grid_levels,
			'grid_active', s.grid_active,
			'grid_step_pct', s.grid_step_pct,
			'grid_size_usdt', s.grid_size_usdt,
			'tp_mode', s.tp_mode,
			'tp_pct', s.tp_pct,
			'sl_type', s.sl_type,
			'sl_pct', s.sl_pct,
			'signal_filter', s.signal_filter,
			'leverage', s.leverage,
			'margin_type', s.margin_type,
			'hedge_mode', s.hedge_mode,
			'entry_order_type', s.entry_order_type,
			'signal_configs', s.signal_configs,
			'steps', COALESCE(s.steps, '[]'::jsonb),
			'trailing_stop_enabled', s.trailing_stop_enabled,
			'trailing_activation_pct', s.trailing_activation_pct,
			'trailing_callback_pct', s.trailing_callback_pct,
			'matrix_levels', COALESCE(s.matrix_levels, 'null'::jsonb),
			'matrix_entry_level', COALESCE(s.matrix_entry_level, 'null'::jsonb),
			'safe_zone_pct', s.safe_zone_pct,
			'protected_build', s.protected_build,
			'matrix_rebuild_on_sl', s.matrix_rebuild_on_sl,
			'matrix_rebuild_from_entry', s.matrix_rebuild_from_entry,
			'relative_slots', s.relative_slots
		) FROM strategies s WHERE s.id = $1
	), updated_at = NOW()
	WHERE id = $2`

func (p *strategyPayload) applyDefaults() {
	if p.Category == "" {
		p.Category = "linear"
	}
	if p.Direction == "" {
		p.Direction = "long"
	}
	if p.GridLevels == 0 {
		p.GridLevels = 5
	}
	if p.GridActive == 0 {
		p.GridActive = 3
	}
	if p.TPMode == "" {
		p.TPMode = "total"
	}
	if p.SLType == "" {
		p.SLType = "conditional"
	}
	if p.Leverage == 0 {
		p.Leverage = 1
	}
	if p.MarginType == "" {
		p.MarginType = "isolated"
	}
	if p.StrategyType == "" {
		p.StrategyType = "grid"
	}
	if p.SignalConfigs == nil {
		p.SignalConfigs = json.RawMessage("[]")
	}
	if p.EntryOrderType == "" {
		p.EntryOrderType = "limit"
	}
}

// listStrategiesQuery is the common SELECT body used by ListStrategies.
// Caller appends the WHERE clause and args.
// hideSupersededStopped excludes a 'stopped' strategy card when a NEWER active/finishing
// strategy exists for the same slot (account, symbol, direction). Bots recreate a leg as a
// brand-new strategy row rather than reusing the old one, so a stopped row with trading
// history (which cleanupStoppedHedgeCards deliberately keeps) lingers as a duplicate card
// next to its live replacement. The row stays in the DB for history/PnL — it's only hidden
// from the list once a newer live strategy supersedes it. Appended to each WHERE below.
const hideSupersededStopped = `
	AND NOT (
		s.status = 'stopped'
		AND EXISTS (
			SELECT 1 FROM strategies s2
			WHERE s2.account_id = s.account_id
			  AND s2.symbol = s.symbol
			  AND s2.direction = s.direction
			  AND s2.status IN ('active','finishing')
			  AND s2.created_at > s.created_at
		)
	)`

const listStrategiesQuery = `
	SELECT
		s.id, s.account_id, s.symbol, s.category, s.direction, s.status,
		s.grid_levels, s.grid_active, COALESCE(s.max_stop_active,0), s.grid_step_pct, s.grid_size_usdt,
		s.tp_mode, s.tp_pct, s.sl_type, s.sl_pct, s.signal_filter,
		s.leverage, s.margin_type, s.hedge_mode, s.strategy_type, s.entry_order_type,
		s.signal_configs::text, (s.steps::text),
		s.trailing_stop_enabled, s.trailing_activation_pct, s.trailing_callback_pct,
		(s.matrix_levels::text), COALESCE(s.safe_zone_pct,0), (s.matrix_entry_level::text),
		COALESCE(s.protected_build,false), COALESCE(s.matrix_rebuild_on_sl,false),
		COALESCE(s.matrix_rebuild_from_entry,false), COALESCE(s.relative_slots,false), COALESCE(s.size_as_main,false),
		s.hedged_strategy_id,
		s.tp_signal_name, s.tp_signal_dir, s.sl_signal_name, s.sl_signal_dir,
		COALESCE(s.tp_signal_configs::text,'[]'), COALESCE(s.sl_signal_configs::text,'[]'),
		s.created_at, s.updated_at, s.manual_alert,
		s.origin_bot_id::text,
		COALESCE((
			SELECT SUM(sl.size_usdt)
			FROM strategy_levels sl
			JOIN strategy_cycles sc ON sl.cycle_id = sc.id
			WHERE sc.strategy_id = s.id AND sc.ended_at IS NULL AND sl.status = 'filled'
		), 0),
		COALESCE((
			SELECT COUNT(*)::int
			FROM strategy_levels sl
			JOIN strategy_cycles sc ON sl.cycle_id = sc.id
			WHERE sc.strategy_id = s.id AND sc.ended_at IS NULL AND sl.status = 'filled'
		), 0),
		COALESCE((
			SELECT realized_pnl FROM strategy_cycles
			WHERE strategy_id = s.id AND ended_at IS NOT NULL
			ORDER BY cycle_num DESC LIMIT 1
		), 0),
		s.bot_id, b.name, b.strategy_config->>'bot_kind',
		COALESCE((
			SELECT COALESCE(sl.filled_price, sl.target_price)
			FROM strategy_levels sl
			JOIN strategy_cycles sc ON sl.cycle_id = sc.id
			WHERE sc.strategy_id = s.id AND sc.ended_at IS NULL AND sl.status = 'filled'
			ORDER BY sl.level_idx DESC LIMIT 1
		), 0),
		s.status = 'stopped'
		  AND EXISTS (SELECT 1 FROM strategy_cycles c WHERE c.strategy_id = s.id AND c.ended_at IS NOT NULL)
		  AND NOT EXISTS (SELECT 1 FROM strategy_cycles c WHERE c.strategy_id = s.id AND c.ended_at IS NULL)
		  AND NOT EXISTS (SELECT 1 FROM hedge_sessions hs WHERE hs.ended_at IS NULL
		                  AND (hs.main_strategy_id = s.id OR hs.hedge_strategy_id = s.id)) AS archive_candidate
	FROM strategies s
	LEFT JOIN bots b ON b.id = s.bot_id`

// ListStrategies returns strategies for the authenticated user.
// Admin users may pass ?as_account_id=<uuid> to view another account's strategies.
// GET /strategies
func (s *Server) ListStrategies(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())

	asAccountID := r.URL.Query().Get("as_account_id")
	var rows pgx.Rows
	var err error
	if asAccountID != "" {
		if !s.isAdmin(r.Context(), userID) {
			writeError(w, http.StatusForbidden, "forbidden")
			return
		}
		rows, err = s.pool.Query(r.Context(),
			listStrategiesQuery+` WHERE s.account_id = $1`+hideSupersededStopped+` ORDER BY s.created_at DESC`,
			asAccountID)
	} else {
		rows, err = s.pool.Query(r.Context(),
			listStrategiesQuery+` WHERE s.owner_id = $1`+hideSupersededStopped+` ORDER BY s.created_at DESC`,
			userID)
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	type row struct {
		ID                     string             `json:"id"`
		AccountID              string             `json:"account_id"`
		Symbol                 string             `json:"symbol"`
		Category               string             `json:"category"`
		Direction              string             `json:"direction"`
		Status                 string             `json:"status"`
		GridLevels             int                `json:"grid_levels"`
		GridActive             int                `json:"grid_active"`
		MaxStopActive          int                `json:"max_stop_active"`
		GridStepPct            float64            `json:"grid_step_pct"`
		GridSizeUSDT           float64            `json:"grid_size_usdt"`
		TPMode                 string             `json:"tp_mode"`
		TPPct                  float64            `json:"tp_pct"`
		SLType                 string             `json:"sl_type"`
		SLPct                  float64            `json:"sl_pct"`
		SignalFilter           bool               `json:"signal_filter"`
		Leverage               int                `json:"leverage"`
		MarginType             string             `json:"margin_type"`
		HedgeMode              bool               `json:"hedge_mode"`
		StrategyType           string             `json:"strategy_type"`
		EntryOrderType         string             `json:"entry_order_type"`
		SignalConfigs          json.RawMessage    `json:"signal_configs"`
		Steps                  json.RawMessage    `json:"steps"`
		TrailingStopEnabled    bool               `json:"trailing_stop_enabled"`
		TrailingActivationPct  *float64           `json:"trailing_activation_pct"`
		TrailingCallbackPct    *float64           `json:"trailing_callback_pct"`
		MatrixLevels           json.RawMessage    `json:"matrix_levels,omitempty"`
		SafeZonePct            float64            `json:"safe_zone_pct"`
		MatrixEntryLevel       json.RawMessage    `json:"matrix_entry_level,omitempty"`
		ProtectedBuild         bool               `json:"protected_build"`
		MatrixRebuildOnSL      bool               `json:"matrix_rebuild_on_sl"`
		MatrixRebuildFromEntry bool               `json:"matrix_rebuild_from_entry"`
		RelativeSlots          bool               `json:"relative_slots"`
		SizeAsMain             bool               `json:"size_as_main"`
		HedgedStrategyID       *string            `json:"hedged_strategy_id"`
		CreatedAt              time.Time          `json:"created_at"`
		UpdatedAt              time.Time          `json:"updated_at"`
		ManualAlert            *string            `json:"manual_alert"`
		OriginBotID            *string            `json:"origin_bot_id"`
		VolumeUSDT             float64            `json:"volume_usdt"`
		ActiveLevels           int                `json:"active_levels"`
		LastPnl                float64            `json:"last_pnl"`
		BotID                  *string            `json:"bot_id"`
		BotName                *string            `json:"bot_name"`
		BotKind                *string            `json:"bot_kind"`
		LastFilledPrice        float64            `json:"last_filled_price"`
		ArchiveCandidate       bool               `json:"archive_candidate"`
		TPSignalName           *string            `json:"tp_signal_name"`
		TPSignalDir            *string            `json:"tp_signal_dir"`
		SLSignalName           *string            `json:"sl_signal_name"`
		SLSignalDir            *string            `json:"sl_signal_dir"`
		TPSignalConfigs        json.RawMessage    `json:"tp_signal_configs,omitempty"`
		SLSignalConfigs        json.RawMessage    `json:"sl_signal_configs,omitempty"`
		Structure              *structurePlanView `json:"structure,omitempty"`
	}

	var result []row
	for rows.Next() {
		var r row
		var scStr, tpSigCfgStr, slSigCfgStr string
		var stepsStr, matrixStr, entryLevelStr *string
		if err := rows.Scan(
			&r.ID, &r.AccountID, &r.Symbol, &r.Category, &r.Direction, &r.Status,
			&r.GridLevels, &r.GridActive, &r.MaxStopActive, &r.GridStepPct, &r.GridSizeUSDT,
			&r.TPMode, &r.TPPct, &r.SLType, &r.SLPct, &r.SignalFilter,
			&r.Leverage, &r.MarginType, &r.HedgeMode, &r.StrategyType, &r.EntryOrderType,
			&scStr, &stepsStr,
			&r.TrailingStopEnabled, &r.TrailingActivationPct, &r.TrailingCallbackPct,
			&matrixStr, &r.SafeZonePct, &entryLevelStr, &r.ProtectedBuild, &r.MatrixRebuildOnSL,
			&r.MatrixRebuildFromEntry, &r.RelativeSlots, &r.SizeAsMain,
			&r.HedgedStrategyID,
			&r.TPSignalName, &r.TPSignalDir, &r.SLSignalName, &r.SLSignalDir,
			&tpSigCfgStr, &slSigCfgStr,
			&r.CreatedAt, &r.UpdatedAt, &r.ManualAlert,
			&r.OriginBotID,
			&r.VolumeUSDT, &r.ActiveLevels, &r.LastPnl,
			&r.BotID, &r.BotName, &r.BotKind, &r.LastFilledPrice, &r.ArchiveCandidate,
		); err == nil {
			r.SignalConfigs = json.RawMessage(scStr)
			if stepsStr != nil {
				r.Steps = json.RawMessage(*stepsStr)
			}
			if matrixStr != nil {
				r.MatrixLevels = json.RawMessage(*matrixStr)
			}
			if entryLevelStr != nil {
				r.MatrixEntryLevel = json.RawMessage(*entryLevelStr)
			}
			if tpSigCfgStr != "" && tpSigCfgStr != "[]" {
				r.TPSignalConfigs = json.RawMessage(tpSigCfgStr)
			}
			if slSigCfgStr != "" && slSigCfgStr != "[]" {
				r.SLSignalConfigs = json.RawMessage(slSigCfgStr)
			}
			result = append(result, r)
		}
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	rows.Close()
	structureRows, err := s.listStructureStrategies(r.Context(), userID, asAccountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	for _, record := range structureRows {
		fill, volume, filled := record.fill()
		plan := record.planView()
		botKind := "signal"
		createdAt := record.trade.CreatedAt
		if createdAt.IsZero() {
			createdAt = record.updatedAt
		}
		result = append(result, row{
			ID: structureStrategyPrefix + record.link, AccountID: record.accountID,
			Symbol: record.symbol, Category: "linear", Direction: "short", Status: "active",
			GridLevels: 1, GridActive: 1, GridSizeUSDT: record.notional,
			TPMode: "total", SLType: "conditional", Leverage: max(record.trade.Leverage, 1),
			HedgeMode: record.trade.PositionIdx == 2, StrategyType: "structure",
			EntryOrderType: "market", SignalConfigs: json.RawMessage("[]"),
			CreatedAt: createdAt, UpdatedAt: record.updatedAt,
			VolumeUSDT: volume, LastFilledPrice: fill, ActiveLevels: filled,
			BotID: &record.botID, OriginBotID: &record.botID, BotName: record.botName,
			BotKind: &botKind, Structure: &plan,
		})
	}
	if len(structureRows) > 0 {
		sort.SliceStable(result, func(i, j int) bool { return result[i].CreatedAt.After(result[j].CreatedAt) })
	}
	if result == nil {
		result = []row{}
	}
	writeJSON(w, http.StatusOK, result)
}

// CreateStrategy creates a new strategy (status=stopped by default).
// POST /strategies
func (s *Server) CreateStrategy(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	var req strategyPayload
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if req.AccountID == "" || req.Symbol == "" {
		writeError(w, http.StatusBadRequest, "account_id and symbol are required")
		return
	}

	// Verify the account belongs to the current user, and fetch its exchange —
	// needed below to validate the symbol actually exists there.
	var accountExchange string
	if err := s.pool.QueryRow(r.Context(),
		`SELECT exchange FROM exchange_accounts WHERE id=$1 AND owner_id=$2`,
		req.AccountID, userID,
	).Scan(&accountExchange); err != nil {
		writeError(w, http.StatusForbidden, "account not found")
		return
	}

	req.applyDefaults()

	// ALS is admin-only while the feature is being rolled out — the client-side button
	// is disabled for non-admins (HedgeBotForm.tsx), but the server is the actual
	// enforcement point, same "don't trust the client" posture as the symbol check below.
	if req.StrategyType == "als" && !s.isAdmin(r.Context(), userID) {
		writeError(w, http.StatusForbidden, "тип стратегии ALS доступен только администраторам")
		return
	}

	// Reject a symbol that doesn't exist on the account's actual exchange before
	// persisting — found live (2026-10-18): a Bybit-only symbol (PLAYSOUTUSDT, a real
	// Bybit listing with no Binance equivalent) was accepted here for a Binance account
	// with zero validation, saved successfully, and only failed once the strategy engine
	// actually tried to trade it ("binance: code=-1121: Invalid symbol"), leaving the bot
	// stuck retrying forever. See getPublicInstrumentInfoFor's doc comment
	// (instrument_handler.go) — same exchange-aware dispatcher the /instrument-info
	// endpoint and bot_engine.go's sizing logic already use.
	if _, err := getPublicInstrumentInfoFor(r.Context(), accountExchange, req.Category, req.Symbol); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("символ %s не найден на %s: %v", req.Symbol, accountExchange, err))
		return
	}

	// Prevent duplicate active/finishing strategies for same account+symbol+direction.
	var dupCount int
	if err := s.pool.QueryRow(r.Context(),
		`SELECT COUNT(*) FROM strategies
		 WHERE owner_id=$1 AND account_id=$2 AND symbol=$3 AND direction=$4
		   AND status IN ('active','finishing')`,
		userID, req.AccountID, req.Symbol, req.Direction,
	).Scan(&dupCount); err == nil && dupCount > 0 {
		writeError(w, http.StatusConflict, "стратегия для этой пары уже существует")
		return
	}

	var id string
	err := s.pool.QueryRow(r.Context(), `
		INSERT INTO strategies
		  (owner_id, account_id, symbol, category, direction,
		   grid_levels, grid_active, max_stop_active, grid_step_pct, grid_size_usdt,
		   tp_mode, tp_pct, sl_type, sl_pct, signal_filter,
		   leverage, margin_type, hedge_mode, strategy_type, entry_order_type,
		   signal_configs, steps,
		   trailing_stop_enabled, trailing_activation_pct, trailing_callback_pct,
		   matrix_levels, safe_zone_pct, matrix_entry_level, protected_build, matrix_rebuild_on_sl,
		   matrix_rebuild_from_entry, size_as_main,
		   tp_signal_name, tp_signal_dir, sl_signal_name, sl_signal_dir,
		   tp_signal_configs, sl_signal_configs,
		   adopt_position_data, relative_slots)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
		        $16,$17,$18,$19,$20,
		        $21::jsonb, ($22::text)::jsonb,
		        $23,$24,$25,
		        ($26::text)::jsonb, $27, ($28::text)::jsonb, $29, $30, $31, $32,
		        $33,$34,$35,$36,
		        ($37::text)::jsonb, ($38::text)::jsonb,
		        ($39::text)::jsonb, $40)
		RETURNING id`,
		userID, req.AccountID, req.Symbol, req.Category, req.Direction,
		req.GridLevels, req.GridActive, req.MaxStopActive, req.GridStepPct, req.GridSizeUSDT,
		req.TPMode, req.TPPct, req.SLType, req.SLPct, req.SignalFilter,
		req.Leverage, req.MarginType, req.HedgeMode, req.StrategyType, req.EntryOrderType,
		string(req.SignalConfigs), nullableJSONB(req.Steps),
		req.TrailingStopEnabled, req.TrailingActivationPct, req.TrailingCallbackPct,
		nullableJSONB(req.MatrixLevels), req.SafeZonePct, nullableJSONB(req.MatrixEntryLevel),
		req.ProtectedBuild, req.MatrixRebuildOnSL, req.MatrixRebuildFromEntry, req.SizeAsMain,
		req.TPSignalName, req.TPSignalDir, req.SLSignalName, req.SLSignalDir,
		nullableJSONB(req.TPSignalConfigs), nullableJSONB(req.SLSignalConfigs),
		nullableJSONB(req.AdoptPositionData), req.RelativeSlots,
	).Scan(&id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

// UpdateStrategy updates strategy parameters (not status).
// PUT /strategies/{id}
func (s *Server) UpdateStrategy(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	var req strategyPayload
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	req.applyDefaults()

	// ALS is admin-only — same enforcement as CreateStrategy (see its comment).
	if req.StrategyType == "als" && !s.isAdmin(r.Context(), userID) {
		writeError(w, http.StatusForbidden, "тип стратегии ALS доступен только администраторам")
		return
	}

	// Prevent updating into a duplicate (same account+symbol+direction already exists).
	var curAccID, curSymbol, curDirection string
	var curBotID *string
	_ = s.pool.QueryRow(r.Context(),
		`SELECT account_id, symbol, direction, bot_id FROM strategies WHERE id=$1 AND owner_id=$2`,
		id, userID,
	).Scan(&curAccID, &curSymbol, &curDirection, &curBotID)
	newSym := req.Symbol
	if newSym == "" {
		newSym = curSymbol
	}
	newDir := req.Direction
	if newDir == "" {
		newDir = curDirection
	}
	if newSym != curSymbol || newDir != curDirection {
		var dupCount int
		if err := s.pool.QueryRow(r.Context(),
			`SELECT COUNT(*) FROM strategies
			 WHERE id<>$1 AND owner_id=$2 AND account_id=$3 AND symbol=$4 AND direction=$5
			   AND status IN ('active','finishing')`,
			id, userID, curAccID, newSym, newDir,
		).Scan(&dupCount); err == nil && dupCount > 0 {
			writeError(w, http.StatusConflict, "стратегия для этой пары уже существует")
			return
		}
	}

	// Same cross-exchange guard as CreateStrategy (see its comment) — only when the
	// symbol is actually changing, so a routine settings edit doesn't pay for an extra
	// network round-trip (both exchanges' lookups below are already 5-min-cached, but
	// no need to even take the cache hit when nothing symbol-related changed).
	if newSym != curSymbol {
		var accountExchange string
		if err := s.pool.QueryRow(r.Context(),
			`SELECT exchange FROM exchange_accounts WHERE id=$1 AND owner_id=$2`,
			curAccID, userID,
		).Scan(&accountExchange); err == nil {
			category := req.Category
			if category == "" {
				category = "linear"
			}
			if _, err := getPublicInstrumentInfoFor(r.Context(), accountExchange, category, newSym); err != nil {
				writeError(w, http.StatusBadRequest, fmt.Sprintf("символ %s не найден на %s: %v", newSym, accountExchange, err))
				return
			}
		}
	}

	// Read current grid fields so we can detect whether the grid actually changed.
	var oldGridLevels, oldGridActive, oldLeverage int
	var oldGridStepPct, oldGridSizeUSDT float64
	var oldDirection, oldEntryOrderType string
	var oldStepsJSON, oldMatrixLevelsJSON, oldMatrixEntryJSON *string
	_ = s.pool.QueryRow(r.Context(),
		`SELECT grid_levels, grid_active, grid_step_pct, grid_size_usdt,
		        direction, entry_order_type, steps::text,
		        matrix_levels::text, matrix_entry_level::text, leverage
		 FROM strategies WHERE id=$1 AND owner_id=$2`, id, userID,
	).Scan(&oldGridLevels, &oldGridActive, &oldGridStepPct, &oldGridSizeUSDT,
		&oldDirection, &oldEntryOrderType, &oldStepsJSON,
		&oldMatrixLevelsJSON, &oldMatrixEntryJSON, &oldLeverage)

	tag, err := s.pool.Exec(r.Context(), `
		UPDATE strategies SET
		  symbol=$1, category=$2, direction=$3,
		  grid_levels=$4, grid_active=$5, max_stop_active=$6, grid_step_pct=$7, grid_size_usdt=$8,
		  tp_mode=$9, tp_pct=$10, sl_type=$11, sl_pct=$12, signal_filter=$13,
		  leverage=$14, margin_type=$15, hedge_mode=$16, strategy_type=$17, entry_order_type=$18,
		  signal_configs=$19::jsonb, steps=($20::text)::jsonb,
		  trailing_stop_enabled=$21, trailing_activation_pct=$22, trailing_callback_pct=$23,
		  matrix_levels=($24::text)::jsonb,
		  safe_zone_pct=$25, matrix_entry_level=($26::text)::jsonb,
		  protected_build=$27, matrix_rebuild_on_sl=$28,
		  matrix_rebuild_from_entry=$29, size_as_main=$30,
		  tp_signal_name=$31, tp_signal_dir=$32, sl_signal_name=$33, sl_signal_dir=$34,
		  tp_signal_configs=($35::text)::jsonb, sl_signal_configs=($36::text)::jsonb,
		  relative_slots=$39,
		  updated_at=NOW()
		WHERE id=$37 AND owner_id=$38`,
		req.Symbol, req.Category, req.Direction,
		req.GridLevels, req.GridActive, req.MaxStopActive, req.GridStepPct, req.GridSizeUSDT,
		req.TPMode, req.TPPct, req.SLType, req.SLPct, req.SignalFilter,
		req.Leverage, req.MarginType, req.HedgeMode, req.StrategyType, req.EntryOrderType,
		string(req.SignalConfigs), nullableJSONB(req.Steps),
		req.TrailingStopEnabled, req.TrailingActivationPct, req.TrailingCallbackPct,
		nullableJSONB(req.MatrixLevels),
		req.SafeZonePct, nullableJSONB(req.MatrixEntryLevel),
		req.ProtectedBuild, req.MatrixRebuildOnSL, req.MatrixRebuildFromEntry, req.SizeAsMain,
		req.TPSignalName, req.TPSignalDir, req.SLSignalName, req.SLSignalDir,
		nullableJSONB(req.TPSignalConfigs), nullableJSONB(req.SLSignalConfigs),
		id, userID, req.RelativeSlots,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	if req.ApplyToBot && curBotID != nil {
		if _, err := s.pool.Exec(r.Context(), applyStrategyToBotConfigSQL, id, *curBotID); err != nil {
			log.Printf("strategy: applyToBot merge strategy=%s bot=%s: %v", id, *curBotID, err)
			s.logBotEvent(r.Context(), *curBotID,
				fmt.Sprintf("Не удалось синхронизировать настройки из стратегии %s: %v", curSymbol, err),
				"error", "user")
		} else {
			s.logBotEvent(r.Context(), *curBotID,
				fmt.Sprintf("Настройки синхронизированы из открытой стратегии %s", curSymbol),
				"info", "user")
		}
	}

	newStepsJSON := nullableJSONB(req.Steps)
	newMatrixLevelsJSON := nullableJSONB(req.MatrixLevels)
	newMatrixEntryJSON := nullableJSONB(req.MatrixEntryLevel)
	gridChanged := oldGridLevels != req.GridLevels ||
		oldGridActive != req.GridActive ||
		diffFloat(oldGridStepPct, req.GridStepPct) ||
		diffFloat(oldGridSizeUSDT, req.GridSizeUSDT) ||
		oldDirection != req.Direction ||
		oldEntryOrderType != req.EntryOrderType ||
		!stepsEqual(oldStepsJSON, newStepsJSON) ||
		!stepsEqual(oldMatrixLevelsJSON, newMatrixLevelsJSON) ||
		!stepsEqual(oldMatrixEntryJSON, newMatrixEntryJSON) ||
		// Leverage must go through RestartCycle (not just UpdateTPSL) too — that's the
		// only path that re-applies SetLeverage even with an open position (see
		// applyConfiguredLeverage in pkg/strategy). Without this, editing leverage while a
		// position was open silently never reached the exchange at all.
		oldLeverage != req.Leverage

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

	// Notify the engine asynchronously so the HTTP response is not blocked by
	// strategy runner mutexes that may be held during live Bybit API calls.
	logMsg := fmt.Sprintf(
		"Настройки обновлены (TP/SL): tp=%.2f%% sl=%.2f%%",
		req.TPPct, req.SLPct,
	)
	if gridChanged {
		logMsg = fmt.Sprintf(
			"Настройки обновлены (сетка): symbol=%s dir=%s step=%.2f%% size=%.2f USDT active=%d entryType=%s leverage=%dx tp=%.2f%% sl=%.2f%%",
			req.Symbol, req.Direction, req.GridStepPct, req.GridSizeUSDT, req.GridActive, req.EntryOrderType, req.Leverage, req.TPPct, req.SLPct,
		)
	}
	go func() {
		ctx := context.Background()
		s.engine.Notify(ctx, id)
		if gridChanged {
			s.engine.RestartCycle(ctx, id)
		} else {
			s.engine.UpdateTPSL(ctx, id)
		}
		s.engine.LogUserAction(ctx, id, logMsg)
	}()
}

// SetStrategyStatus changes strategy status: active | finishing | stopped.
// POST /strategies/{id}/status
func (s *Server) SetStrategyStatus(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	var req struct {
		Status string `json:"status"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if req.Status != "active" && req.Status != "finishing" && req.Status != "stopped" {
		writeError(w, http.StatusBadRequest, "status must be active | finishing | stopped")
		return
	}

	// When activating, check for existing active/finishing strategy on the same account+symbol+direction.
	if req.Status == "active" {
		var sym, dir, accID string
		if err := s.pool.QueryRow(r.Context(),
			`SELECT symbol, direction, account_id FROM strategies WHERE id=$1 AND owner_id=$2`,
			id, userID,
		).Scan(&sym, &dir, &accID); err != nil {
			writeError(w, http.StatusNotFound, "strategy not found")
			return
		}
		var dupCount int
		if err := s.pool.QueryRow(r.Context(),
			`SELECT COUNT(*) FROM strategies
			 WHERE id<>$1 AND owner_id=$2 AND account_id=$3 AND symbol=$4 AND direction=$5
			   AND status IN ('active','finishing')`,
			id, userID, accID, sym, dir,
		).Scan(&dupCount); err == nil && dupCount > 0 {
			writeError(w, http.StatusConflict, "уже есть активная стратегия для этой пары")
			return
		}
	}

	tag, err := s.pool.Exec(r.Context(),
		`UPDATE strategies SET status=$1, updated_at=NOW(), manual_alert=NULL WHERE id=$2 AND owner_id=$3`,
		req.Status, id, userID,
	)
	if err != nil || tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

	statusLabel := map[string]string{
		"active":    "запущена",
		"finishing": "завершение",
		"stopped":   "остановлена",
	}[req.Status]
	logMsg := fmt.Sprintf("Статус изменён пользователем: %s", statusLabel)
	// capture for goroutine
	stratID := id
	newStatus := req.Status
	go func() {
		ctx := context.Background()
		s.engine.Notify(ctx, stratID)
		s.engine.LogUserAction(ctx, stratID, logMsg)
		// Telegram notification for status change
		var chatID int64
		var symbol string
		var muteUntil *time.Time
		err := s.pool.QueryRow(ctx, `
			SELECT tc.chat_id, st.symbol, tc.mute_until
			FROM strategies st
			JOIN telegram_connections tc ON tc.user_id = st.owner_id
			WHERE st.id = $1`, stratID,
		).Scan(&chatID, &symbol, &muteUntil)
		if err == nil && (muteUntil == nil || muteUntil.Before(time.Now())) {
			icons := map[string]string{"active": "🟢", "finishing": "🟡", "stopped": "⏸"}
			text := fmt.Sprintf("%s *%s* — статус изменён: %s", icons[newStatus], symbol, statusLabel)
			s.publishTgNotify(ctx, TgNotifyMsg{ChatID: chatID, Text: text})
		}
	}()
}

// DeleteStrategy deletes a strategy and cancels its exchange orders.
// The exchange position (if any) is NOT closed — it remains open on the exchange.
// DELETE /strategies/{id}
func (s *Server) DeleteStrategy(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")

	// Verify ownership and get account_id. No status restriction.
	var accountID string
	err := s.pool.QueryRow(r.Context(),
		`SELECT account_id FROM strategies WHERE id=$1 AND owner_id=$2`,
		id, userID,
	).Scan(&accountID)
	if err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	// Clear any dangling hedged_strategy_id references first — strategies.hedged_strategy_id
	// REFERENCES strategies(id) with no ON DELETE clause (migration 056), so the DELETE
	// below would otherwise fail with a foreign key violation whenever another strategy
	// still points at this one. Found live 2026-09-18: this surfaced to the user as a raw
	// "db error" on the strategy card with no way to resolve it. The referencing strategy
	// itself is left untouched — only the stale reference is nulled out.
	if _, err := s.pool.Exec(r.Context(), `UPDATE strategies SET hedged_strategy_id=NULL WHERE hedged_strategy_id=$1`, id); err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}

	if _, err := s.pool.Exec(r.Context(), `DELETE FROM strategies WHERE id=$1`, id); err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}

	// Cancel exchange orders and remove from the in-memory runner.
	// The exchange position is intentionally left open.
	s.engine.ForceRemoveStrategy(r.Context(), id, accountID)

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// GetStrategyEvents returns events for a strategy with optional filters, pagination and total count.
// Query params: level (error|warn|info), date (YYYY-MM-DD), limit (max 500), offset.
// GET /strategies/{id}/events
func (s *Server) GetStrategyEvents(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	if strings.HasPrefix(id, structureStrategyPrefix) {
		s.writeStructureStrategyEvents(w, r, id)
		return
	}

	var exists bool
	if err := s.pool.QueryRow(r.Context(),
		`SELECT true FROM strategies WHERE id=$1 AND owner_id=$2`, id, userID,
	).Scan(&exists); err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	// parse query params
	levelFilter := r.URL.Query().Get("level")
	dateFilter := r.URL.Query().Get("date")
	limit := 200
	if v, _ := strconv.Atoi(r.URL.Query().Get("limit")); v > 0 && v <= 500 {
		limit = v
	}
	offset := 0
	if v, _ := strconv.Atoi(r.URL.Query().Get("offset")); v > 0 {
		offset = v
	}

	// build WHERE clause
	whereParts := []string{"strategy_id=$1"}
	args := []interface{}{id}
	argIdx := 1

	if levelFilter != "" && levelFilter != "all" {
		argIdx++
		whereParts = append(whereParts, fmt.Sprintf("level=$%d", argIdx))
		args = append(args, levelFilter)
	}
	if dateFilter != "" {
		argIdx++
		whereParts = append(whereParts, fmt.Sprintf("DATE(created_at)=$%d", argIdx))
		args = append(args, dateFilter)
	}

	whereSQL := strings.Join(whereParts, " AND ")

	// total with filters
	var total int
	_ = s.pool.QueryRow(r.Context(),
		fmt.Sprintf("SELECT COUNT(*) FROM strategy_events WHERE %s", whereSQL),
		args...,
	).Scan(&total)

	// fetch events
	queryArgs := append([]interface{}{}, args...)
	queryArgs = append(queryArgs, limit, offset)
	rows, err := s.pool.Query(r.Context(),
		fmt.Sprintf(`SELECT message, level, source, created_at
			FROM strategy_events
			WHERE %s
			ORDER BY created_at DESC LIMIT $%d OFFSET $%d`, whereSQL, argIdx+1, argIdx+2),
		queryArgs...,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	type eventRow struct {
		Message   string    `json:"message"`
		Level     string    `json:"level"`
		Source    *string   `json:"source"`
		CreatedAt time.Time `json:"created_at"`
	}
	var events []eventRow
	for rows.Next() {
		var e eventRow
		if rows.Scan(&e.Message, &e.Level, &e.Source, &e.CreatedAt) == nil {
			events = append(events, e)
		}
	}
	if events == nil {
		events = []eventRow{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"total": total, "events": events})
}

// GetRecentEvents returns strategy events across ALL of the user's strategies
// for the last N minutes (default 30). Each row includes strategy symbol and name
// so the frontend can group/filter without extra requests.
// GET /events/recent?minutes=30&level=warn
func (s *Server) GetRecentEvents(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())

	minutes := 30
	if v, _ := strconv.Atoi(r.URL.Query().Get("minutes")); v > 0 && v <= 1440 {
		minutes = v
	}
	levelFilter := r.URL.Query().Get("level")

	args := []interface{}{userID, minutes}
	levelClause := ""
	if levelFilter != "" && levelFilter != "all" {
		args = append(args, levelFilter)
		levelClause = fmt.Sprintf("AND se.level = $%d", len(args))
	}

	rows, err := s.pool.Query(r.Context(), fmt.Sprintf(`
		SELECT se.created_at, se.level, se.source, se.message,
		       s.symbol, s.strategy_type,
		       COALESCE(b.name, s.id::text) AS strategy_name
		FROM strategy_events se
		JOIN strategies s ON s.id = se.strategy_id
		LEFT JOIN bots b ON b.id = s.bot_id
		WHERE s.owner_id = $1
		  AND se.created_at >= NOW() - ($2 * INTERVAL '1 minute')
		  %s
		ORDER BY se.created_at DESC
		LIMIT 500`, levelClause),
		args...,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	type recentEvent struct {
		CreatedAt    time.Time `json:"created_at"`
		Level        string    `json:"level"`
		Source       *string   `json:"source"`
		Message      string    `json:"message"`
		Symbol       string    `json:"symbol"`
		StrategyType string    `json:"strategy_type"`
		StrategyName string    `json:"strategy_name"`
	}

	var events []recentEvent
	for rows.Next() {
		var e recentEvent
		if err := rows.Scan(&e.CreatedAt, &e.Level, &e.Source, &e.Message,
			&e.Symbol, &e.StrategyType, &e.StrategyName); err == nil {
			events = append(events, e)
		}
	}
	if events == nil {
		events = []recentEvent{}
	}
	writeJSON(w, http.StatusOK, events)
}

// GetStrategyState returns the active cycle's levels plus computed volume and avg entry.
// GET /strategies/{id}/state
func (s *Server) GetStrategyState(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	if strings.HasPrefix(id, structureStrategyPrefix) {
		s.writeStructureStrategyState(w, r, id)
		return
	}
	started := time.Now()
	databaseElapsed := time.Duration(0)
	engineElapsed := time.Duration(0)
	defer func() {
		if elapsed := time.Since(started); elapsed > 2*time.Second {
			log.Printf("strategy state slow: strategy=%s duration=%s database=%s engine=%s", id, elapsed.Round(time.Millisecond), databaseElapsed.Round(time.Millisecond), engineElapsed.Round(time.Millisecond))
		}
	}()

	// Verify ownership and read strategy_type in one query.
	var strategyType, strategyStatus string
	var hasAdoptPosition bool
	if err := s.pool.QueryRow(r.Context(),
		`SELECT COALESCE(strategy_type,'grid'), status, adopt_position_data IS NOT NULL FROM strategies WHERE id=$1 AND owner_id=$2`, id, userID,
	).Scan(&strategyType, &strategyStatus, &hasAdoptPosition); err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	// Get latest cycle
	type cycleInfo struct {
		CycleNum   int       `json:"cycle_num"`
		StartPrice float64   `json:"start_price"`
		TPOrderID  string    `json:"tp_order_id"`
		SLOrderID  string    `json:"sl_order_id"`
		StartedAt  time.Time `json:"started_at"`
	}
	var cycleID string
	var cycle cycleInfo
	var cycleEnded, cutoverCycle bool
	err := s.pool.QueryRow(r.Context(), `
		SELECT id, cycle_num, COALESCE(start_price,0),
		       COALESCE(tp_order_id,''), COALESCE(sl_order_id,''), started_at,
		       ended_at IS NOT NULL, COALESCE(result='legacy_import_cutover',false)
		FROM strategy_cycles
		WHERE strategy_id=$1
		ORDER BY (ended_at IS NULL) DESC, cycle_num DESC LIMIT 1`, id,
	).Scan(&cycleID, &cycle.CycleNum, &cycle.StartPrice,
		&cycle.TPOrderID, &cycle.SLOrderID, &cycle.StartedAt, &cycleEnded, &cutoverCycle)
	// Legacy cutover cycles are ended from the engine's perspective so resuming the
	// strategy consumes adopt_position_data and starts a clean SIS cycle. While it
	// remains paused with that adopted position, expose only this final imported cycle
	// to the chart so its confirmed entry levels remain visible.
	showLegacyCutover := err == nil && cycleEnded && cutoverCycle && strategyStatus == "paused" && hasAdoptPosition
	if cycleEnded {
		cycle.TPOrderID = ""
		cycle.SLOrderID = ""
		cycle.StartPrice = 0
	}

	type levelInfo struct {
		LevelIdx        int     `json:"level_idx"`
		Side            string  `json:"side"`
		TargetPrice     float64 `json:"target_price"`
		SizeUSDT        float64 `json:"size_usdt"`
		Status          string  `json:"status"`
		FilledPrice     float64 `json:"filled_price"`
		ExchangeOrderID string  `json:"exchange_order_id"`
		Slot            *int16  `json:"slot,omitempty"`
		SLOrderID       string  `json:"sl_order_id,omitempty"`
		SLPrice         float64 `json:"sl_price,omitempty"`
		SLReplaced      bool    `json:"sl_replaced,omitempty"`
		ForceVirtual    bool    `json:"force_virtual,omitempty"`
		RelativeSlot    int     `json:"relative_slot,omitempty"`
	}
	var levels []levelInfo
	var volumeUSDT, totalCost, totalCoins float64

	// Ended trade cycles stay off the live chart. The final imported legacy cutover is
	// the sole exception while paused: it represents the still-adopted exchange position
	// and is read-only for the engine.
	if err == nil && (!cycleEnded || showLegacyCutover) {
		lrows, lErr := s.pool.Query(r.Context(), `
			SELECT level_idx, side, target_price, size_usdt, status, COALESCE(filled_price,0), COALESCE(exchange_order_id,''),
			       slot, COALESCE(sl_order_id,''), COALESCE(sl_price,0), COALESCE(sl_replaced,false), COALESCE(force_virtual,false)
			FROM strategy_levels WHERE cycle_id=$1 ORDER BY level_idx`, cycleID)
		if lErr == nil && lrows != nil {
			defer lrows.Close()
			for lrows.Next() {
				var l levelInfo
				if lrows.Scan(&l.LevelIdx, &l.Side, &l.TargetPrice,
					&l.SizeUSDT, &l.Status, &l.FilledPrice, &l.ExchangeOrderID,
					&l.Slot, &l.SLOrderID, &l.SLPrice, &l.SLReplaced, &l.ForceVirtual) == nil {
					levels = append(levels, l)
					if l.Status == "filled" && l.FilledPrice > 0 {
						volumeUSDT += l.SizeUSDT
						totalCost += l.SizeUSDT
						totalCoins += l.SizeUSDT / l.FilledPrice
					}
				}
			}
		}
	}
	if levels == nil {
		levels = []levelInfo{}
	}
	var avgEntry float64
	if totalCoins > 0 && !cycleEnded {
		avgEntry = totalCost / totalCoins
	}

	// Relative slot labels (Novabot relative_slots mode): rank filled accumulation
	// slots by distance from entry (closest = 1), separately per side — positive-slot
	// fills rank as L(1), L(2)... and negative-slot fills as L(-1), L(-2)..., matching
	// the sign convention the engine assigns new relative slots (matrixPlaceRelativeSlot:
	// "above" side → positive, "below" side → negative). Ranking both sides together
	// (as a single always-negative list) was only correct while relative-slots only ever
	// expanded one side; now that the counter/against-direction side expands too (see
	// matrixRelativeExpand), fills on both sides need independent ranks. Additive and
	// harmless in absolute mode; the frontend renders it only when the strategy is in
	// relative mode.
	{
		entryPrice := 0.0
		for i := range levels {
			if levels[i].Slot != nil && *levels[i].Slot == 0 && levels[i].FilledPrice > 0 {
				entryPrice = levels[i].FilledPrice
			}
		}
		type rl struct {
			i    int
			dist float64
		}
		var pos, neg []rl
		for i := range levels {
			l := &levels[i]
			if l.Slot == nil || *l.Slot == 0 || l.Status != "filled" {
				continue
			}
			price := l.FilledPrice
			if price == 0 {
				price = l.TargetPrice
			}
			if price <= 0 {
				continue
			}
			d := price - entryPrice
			if d < 0 {
				d = -d
			}
			if *l.Slot > 0 {
				pos = append(pos, rl{i, d})
			} else {
				neg = append(neg, rl{i, d})
			}
		}
		sort.Slice(pos, func(a, b int) bool { return pos[a].dist < pos[b].dist })
		sort.Slice(neg, func(a, b int) bool { return neg[a].dist < neg[b].dist })
		for r, a := range pos {
			levels[a.i].RelativeSlot = r + 1
		}
		for r, a := range neg {
			levels[a.i].RelativeSlot = -(r + 1)
		}
	}

	// Compute safe zone from the engine's in-memory state (matrix only).
	// Reading from memory (not DB) ensures the zone disappears the moment the price
	// exits it — DB sl_closed rows persist forever and would keep the zone visible.
	type safeZoneInfo struct {
		Low  float64 `json:"low"`
		High float64 `json:"high"`
	}
	databaseElapsed = time.Since(started)
	var safeZone *safeZoneInfo
	var relativePreviewAccum, relativePreviewCounter *strategy.MatrixRelativePreview
	if strategyType == "als" && !cycleEnded {
		if sz := s.engine.GetAlsSafeZone(id); sz != nil {
			safeZone = &safeZoneInfo{Low: sz.Low, High: sz.High}
		}
	}
	if strategyType == "matrix" {
		if sz := s.engine.GetMatrixSafeZone(id); sz != nil {
			safeZone = &safeZoneInfo{Low: sz.Low, High: sz.High}
		}
		// Same rule as `levels` above: once the DB-tracked cycle has ended, nothing from
		// this strategy should keep rendering on the chart. GetMatrixRelativePreview reads
		// the engine's live in-memory runner state, which isn't guaranteed to have reset
		// yet in the brief window between a cycle ending and the next one starting — found
		// live (2026-07-17) as a ghost preview line lingering on a 0/8, cycle-ended card.
		if !cycleEnded {
			relativePreviewAccum, relativePreviewCounter = s.engine.GetMatrixRelativePreview(id)
		}
	}

	signalState := s.engine.GetSignalState(id)
	signalValues := s.engine.GetSignalValues(id)
	haltReason := s.engine.GetTradingHaltReason(id)
	engineElapsed = time.Since(started) - databaseElapsed
	writeJSON(w, http.StatusOK, map[string]any{
		"cycle_num":                cycle.CycleNum,
		"start_price":              cycle.StartPrice,
		"tp_order_id":              cycle.TPOrderID,
		"sl_order_id":              cycle.SLOrderID,
		"started_at":               cycle.StartedAt,
		"legacy_import_cutover":    showLegacyCutover,
		"levels":                   levels,
		"volume_usdt":              volumeUSDT,
		"avg_entry":                avgEntry,
		"safe_zone":                safeZone,
		"signal_state":             signalState,
		"signal_values":            signalValues,
		"tp_halted":                haltReason != "",
		"trading_halt_reason":      haltReason,
		"relative_preview_accum":   relativePreviewAccum,
		"relative_preview_counter": relativePreviewCounter,
	})
}

func computeTPSLFlag(orderID string, live, inIndex bool) string {
	if orderID == "" {
		return "not_placed"
	}
	if live && inIndex {
		return "ok"
	}
	if !live {
		return "missing"
	}
	return "orphan"
}

// RestartCycle force-restarts the active cycle for a strategy: cancels placed orders,
// closes the current cycle in DB, and starts a fresh one.
// POST /strategies/{id}/cycle-restart
func (s *Server) RestartCycle(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")

	var exists bool
	if err := s.pool.QueryRow(r.Context(),
		`SELECT true FROM strategies WHERE id=$1 AND owner_id=$2`, id, userID,
	).Scan(&exists); err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	s.pool.Exec(r.Context(), //nolint:errcheck
		`UPDATE strategies SET manual_alert=NULL WHERE id=$1 AND owner_id=$2`, id, userID)
	s.engine.RestartCycle(r.Context(), id)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// DetachFromBot removes bot management from a strategy.
// POST /strategies/{id}/detach
//
// Body (JSON, optional):
//
//	{
//	  "action":       "adopt" | "close" | "leave",  // default: "leave"
//	  "add_blacklist": true | false,
//	  "position": {       // required for "adopt" and "close"
//	    "size":         "35",
//	    "side":         "Buy",
//	    "entry_price":  "0.4647",
//	    "position_idx": 2
//	  }
//	}
//
// Actions:
//
//	adopt — stop old strategy, create new copy with adopt_position_data set;
//	        startMatrixCycle absorbs existing position without placing market L(0)
//	close — place market reduce-only close for hedge position, stop strategy
//	leave — set bot_id=NULL, keep status=active; strategy runs independently,
//	        bot finds slot occupied via resolveHedgeSlotConflict
func (s *Server) DetachFromBot(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")

	type posBody struct {
		Size        string `json:"size"`
		Side        string `json:"side"`
		EntryPrice  string `json:"entry_price"`
		PositionIdx int    `json:"position_idx"`
	}
	var body struct {
		Action       string   `json:"action"`
		AddBlacklist bool     `json:"add_blacklist"`
		Position     *posBody `json:"position"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.Action == "" {
		body.Action = "leave"
	}

	// Read strategy context before any mutation.
	var botID *string
	var symbol, category, accountID string
	if err := s.pool.QueryRow(r.Context(),
		`SELECT bot_id, symbol, category, account_id
		 FROM strategies WHERE id=$1 AND owner_id=$2`,
		id, userID,
	).Scan(&botID, &symbol, &category, &accountID); err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	// Optional blacklist (applied regardless of action).
	if body.AddBlacklist && botID != nil {
		s.pool.Exec(r.Context(), //nolint:errcheck
			`UPDATE bots SET symbol_blacklist = array_append(symbol_blacklist, $1)
			 WHERE id=$2 AND owner_id=$3 AND NOT ($1 = ANY(symbol_blacklist))`,
			symbol, *botID, userID)
	}

	switch body.Action {
	case "adopt":
		adoptSize, adoptEntry := "", ""
		if body.Position != nil {
			adoptSize = body.Position.Size
			adoptEntry = body.Position.EntryPrice
		}
		adoptJSON := fmt.Sprintf(`{"size":%q,"entry_price":%q}`, adoptSize, adoptEntry)

		tag, err := s.pool.Exec(r.Context(),
			`UPDATE strategies SET bot_id=NULL, status='stopped', updated_at=NOW()
			 WHERE id=$1 AND owner_id=$2`, id, userID)
		if err != nil || tag.RowsAffected() == 0 {
			writeError(w, http.StatusNotFound, "strategy not found")
			return
		}
		go s.engine.Notify(context.Background(), id)

		var newID string
		if err := s.pool.QueryRow(r.Context(), `
			INSERT INTO strategies (
				owner_id, account_id, bot_id, symbol, category, direction, status,
				grid_levels, grid_active, max_stop_active, grid_step_pct, grid_size_usdt,
				tp_mode, tp_pct, sl_type, sl_pct, signal_filter, hedge_mode,
				leverage, margin_type, entry_order_type, steps, signal_configs,
				max_cycles, matrix_levels, safe_zone_pct, matrix_entry_level,
				protected_build, matrix_rebuild_on_sl, matrix_rebuild_from_entry,
				strategy_type, size_as_main, hedged_strategy_id,
				adopt_position_data, origin_bot_id
			)
			SELECT
				owner_id, account_id, $2, symbol, category, direction, 'active',
				grid_levels, grid_active, COALESCE(max_stop_active,0), grid_step_pct, grid_size_usdt,
				tp_mode, tp_pct, sl_type, sl_pct, signal_filter, hedge_mode,
				leverage, COALESCE(margin_type,'isolated'), entry_order_type, steps, signal_configs,
				max_cycles, matrix_levels, COALESCE(safe_zone_pct,0), matrix_entry_level,
				COALESCE(protected_build,false), COALESCE(matrix_rebuild_on_sl,false),
				COALESCE(matrix_rebuild_from_entry,false),
				COALESCE(strategy_type,'grid'), COALESCE(size_as_main,false), hedged_strategy_id,
				$3::jsonb, origin_bot_id
			FROM strategies WHERE id=$1
			RETURNING id`,
			id, botIDOrNull(botID), adoptJSON,
		).Scan(&newID); err == nil {
			go s.engine.Notify(context.Background(), newID)
			s.pool.Exec(r.Context(), //nolint:errcheck
				`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'api')`,
				newID, fmt.Sprintf("Создана в режиме adopt — поглощение позиции @ %s", adoptEntry))
			if botID != nil {
				s.logBotEvent(r.Context(), *botID,
					fmt.Sprintf("Стратегия %s: adopt detach — новая стратегия %s поглощает позицию @ %s",
						symbol, newID[:8], adoptEntry), "info", "hedge")
			}
		} else if botID != nil {
			s.logBotEvent(r.Context(), *botID,
				fmt.Sprintf("Хедж: не удалось создать adopt-стратегию для %s: %v", symbol, err),
				"error", "hedge")
		}

	case "close":
		tag, err := s.pool.Exec(r.Context(),
			`UPDATE strategies SET bot_id=NULL, hedged_strategy_id=NULL, status='stopped', updated_at=NOW()
			 WHERE id=$1 AND owner_id=$2`, id, userID)
		if err != nil || tag.RowsAffected() == 0 {
			writeError(w, http.StatusNotFound, "strategy not found")
			return
		}
		go s.engine.Notify(context.Background(), id)

		if body.Position != nil && body.Position.Size != "" && body.Position.Size != "0" {
			if ex, credsErr := s.loadExchange(r, accountID, userID); credsErr == nil {
				closeSide := "Sell"
				if body.Position.Side == "Sell" {
					closeSide = "Buy"
				}
				closeReq := trader.OrderRequest{
					Category:    category,
					Symbol:      symbol,
					Side:        closeSide,
					OrderType:   "Market",
					Qty:         body.Position.Size,
					ReduceOnly:  true,
					PositionIdx: body.Position.PositionIdx,
					// Was "SIS_DTH_{ms}" — no embedded strategy id, so ClosedPnlSyncer's
					// linkId-based attribution (step 1b) could never recognize this order and
					// it always fell through to the old time-window zombie heuristics — same
					// class of bug as stopMatrixPair's old SIS_MPC_ linkId (see that fix's
					// comment for the exact failure mode: a fast reopen for the same
					// symbol+direction can get its brand-new cycle force-closed instead).
					OrderLinkId: fmt.Sprintf("SIS_STR-%s-scl-%d", id[:8], time.Now().UnixMilli()),
				}
				if _, placeErr := ex.PlaceOrderREST(r.Context(), closeReq); placeErr != nil && botID != nil {
					s.logBotEvent(r.Context(), *botID,
						fmt.Sprintf("Хедж: ошибка закрытия позиции %s при detach: %v", symbol, placeErr),
						"error", "hedge")
				}
			}
		}
		closeMsg := fmt.Sprintf("Стратегия %s откреплена (close)", symbol)
		if body.Position != nil && body.Position.Size != "" && body.Position.Size != "0" {
			closeMsg = fmt.Sprintf("Стратегия %s откреплена (close) — позиция закрыта", symbol)
		}
		if botID != nil {
			s.logBotEvent(r.Context(), *botID, closeMsg, "info", "user")
		}
		s.pool.Exec(r.Context(), //nolint:errcheck
			`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'api')`,
			id, "Откреплена от бота (close) — позиция закрыта рыночным ордером")

	default: // "leave"
		tag, err := s.pool.Exec(r.Context(),
			`UPDATE strategies SET bot_id=NULL, hedged_strategy_id=NULL, updated_at=NOW() WHERE id=$1 AND owner_id=$2`,
			id, userID)
		if err != nil || tag.RowsAffected() == 0 {
			writeError(w, http.StatusNotFound, "strategy not found")
			return
		}
		if botID != nil {
			s.logBotEvent(r.Context(), *botID,
				fmt.Sprintf("Стратегия %s откреплена (leave) — продолжает работу независимо", symbol),
				"info", "user")
		}
		s.pool.Exec(r.Context(), //nolint:errcheck
			`INSERT INTO strategy_events (strategy_id, message, level, source) VALUES ($1, $2, 'info', 'api')`,
			id, "Откреплена от бота (leave) — продолжает работу независимо")
		go s.engine.Notify(context.Background(), id)
	}

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// botIDOrNull converts *string to interface{} for pgx $N binding (nil → SQL NULL).
func botIDOrNull(botID *string) interface{} {
	if botID == nil {
		return nil
	}
	return *botID
}

// DismissManualAlert clears the manual intervention alert on a strategy.
// POST /strategies/{id}/dismiss-alert
func (s *Server) DismissManualAlert(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	tag, err := s.pool.Exec(r.Context(),
		`UPDATE strategies SET manual_alert=NULL WHERE id=$1 AND owner_id=$2`,
		id, userID,
	)
	if err != nil || tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// GetCycleAudit returns a real-time audit snapshot of the active cycle:
// DB levels, live exchange orders, in-memory orderIndex, and computed flags.
// GET /strategies/{id}/cycle-audit
func (s *Server) GetCycleAudit(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	id := chi.URLParam(r, "id")

	// 1. Verify ownership + load strategy meta.
	var accountID, symbol, category, direction, strategyType string
	err := s.pool.QueryRow(r.Context(),
		`SELECT account_id, symbol, category, direction, COALESCE(strategy_type,'grid') FROM strategies WHERE id=$1 AND owner_id=$2`,
		id, userID,
	).Scan(&accountID, &symbol, &category, &direction, &strategyType)
	if err != nil {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}

	// 2. Load the active cycle.
	var cycleID, tpOrderID, slOrderID string
	var cycleNum int
	var startedAt time.Time
	err = s.pool.QueryRow(r.Context(),
		`SELECT id, cycle_num, started_at, COALESCE(tp_order_id,''), COALESCE(sl_order_id,'')
		 FROM strategy_cycles WHERE strategy_id=$1 AND ended_at IS NULL
		 ORDER BY cycle_num DESC LIMIT 1`,
		id,
	).Scan(&cycleID, &cycleNum, &startedAt, &tpOrderID, &slOrderID)
	if err != nil {
		// No active cycle.
		writeJSON(w, http.StatusOK, map[string]any{"no_active_cycle": true})
		return
	}

	// 3. Load DB levels.
	type levelRow struct {
		Idx              int     `json:"idx"`
		Slot             *int    `json:"slot"`
		Side             string  `json:"side"`
		TargetPrice      float64 `json:"target_price"`
		SizeUSDT         float64 `json:"size_usdt"`
		Qty              string  `json:"qty"`
		DbStatus         string  `json:"db_status"`
		FilledPrice      float64 `json:"filled_price"`
		ExchangeOrderID  string  `json:"exchange_order_id"`
		SlOrderID        string  `json:"sl_order_id"`
		SlPrice          float64 `json:"sl_price"`
		SlReplaced       bool    `json:"sl_replaced"`
		ForceVirtual     bool    `json:"force_virtual"`
		LiveOnExchange   bool    `json:"live_on_exchange"`
		SlLiveOnExchange bool    `json:"sl_live_on_exchange"`
		InOrderIndex     bool    `json:"in_order_index"`
		SlInOrderIndex   bool    `json:"sl_in_order_index"`
		Flag             string  `json:"flag"`
	}
	lrows, err := s.pool.Query(r.Context(),
		`SELECT level_idx, slot, side, target_price, size_usdt, qty, status,
		        COALESCE(filled_price,0), COALESCE(exchange_order_id,''),
		        COALESCE(sl_order_id,''), COALESCE(sl_price,0), COALESCE(sl_replaced,false), COALESCE(force_virtual,false)
		 FROM strategy_levels WHERE cycle_id=$1 ORDER BY level_idx`,
		cycleID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	var levels []levelRow
	for lrows.Next() {
		var l levelRow
		if lrows.Scan(&l.Idx, &l.Slot, &l.Side, &l.TargetPrice, &l.SizeUSDT, &l.Qty,
			&l.DbStatus, &l.FilledPrice, &l.ExchangeOrderID,
			&l.SlOrderID, &l.SlPrice, &l.SlReplaced, &l.ForceVirtual) == nil {
			levels = append(levels, l)
		}
	}
	lrows.Close()
	if lrows.Err() != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	if levels == nil {
		levels = []levelRow{}
	}

	// 4. Load exchange credentials.
	ex, err := s.loadExchange(r, accountID, userID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "creds error")
		return
	}

	// 5. Fetch live open orders.
	exchangeOrders, err := ex.FetchOpenOrdersForSymbolAll(r.Context(), category, symbol)
	if err != nil {
		writeError(w, http.StatusBadGateway, "exchange error: "+err.Error())
		return
	}
	liveOrders := make(map[string]bool, len(exchangeOrders))
	for _, o := range exchangeOrders {
		liveOrders[o.OrderId] = true
	}

	// 6. Fetch current position.
	positions, err := ex.FetchPositions(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, "exchange error: "+err.Error())
		return
	}
	wantSide := "Buy"
	if direction == "short" {
		wantSide = "Sell"
	}
	var matchedPos *trader.Position
	for i := range positions {
		p := &positions[i]
		if p.Symbol == symbol && p.Side == wantSide {
			sz, _ := strconv.ParseFloat(p.Size, 64)
			if sz > 0 {
				matchedPos = p
				break
			}
		}
	}

	// 7. Snapshot in-memory orderIndex.
	var orderIndex map[string]bool
	if runner := s.engine.GetAccountRunner(accountID); runner != nil {
		orderIndex = runner.SnapshotOrderIndex()
	} else {
		orderIndex = map[string]bool{}
	}

	// 8. Compute qty discrepancy.
	var posSize float64
	if matchedPos != nil {
		posSize, _ = strconv.ParseFloat(matchedPos.Size, 64)
	}
	var filledQtySum float64
	for _, l := range levels {
		// For matrix strategies, sl_closed means the level entered AND was subsequently
		// closed by its per-level SL (net-zero effect on open position). Only "filled"
		// levels still hold an open position contribution. For grid both statuses count.
		if l.DbStatus == "filled" || (l.DbStatus == "sl_closed" && strategyType != "matrix") {
			q, _ := strconv.ParseFloat(l.Qty, 64)
			filledQtySum += q
		}
	}
	qtyDiscrepancy := posSize - filledQtySum

	// 9. Compute per-level flags.
	for i := range levels {
		l := &levels[i]
		if l.ExchangeOrderID != "" {
			l.LiveOnExchange = liveOrders[l.ExchangeOrderID]
			l.InOrderIndex = orderIndex[l.ExchangeOrderID]
		}
		if l.SlOrderID != "" {
			l.SlLiveOnExchange = liveOrders[l.SlOrderID]
			l.SlInOrderIndex = orderIndex[l.SlOrderID]
		}
		switch l.DbStatus {
		case "filled", "sl_closed":
			l.Flag = "ok"
		case "pending":
			l.Flag = "pending"
		case "cancelled":
			l.Flag = "cancelled"
		case "placed":
			if l.LiveOnExchange && l.InOrderIndex {
				l.Flag = "ok"
			} else if l.LiveOnExchange && !l.InOrderIndex {
				l.Flag = "orphan"
			} else { // !l.LiveOnExchange
				if qtyDiscrepancy > 0.000001 {
					l.Flag = "missing_fill"
				} else {
					l.Flag = "cancelled"
				}
			}
		default:
			l.Flag = "ok"
		}
	}

	// 10. Build position output.
	type tpslOut struct {
		OrderID        string `json:"order_id"`
		LiveOnExchange bool   `json:"live_on_exchange"`
		InOrderIndex   bool   `json:"in_order_index"`
		Flag           string `json:"flag"`
	}
	var posOut any
	if matchedPos != nil {
		posOut = map[string]any{
			"size":           matchedPos.Size,
			"avg_entry":      matchedPos.EntryPrice,
			"side":           matchedPos.Side,
			"unrealised_pnl": matchedPos.UnrealisedPnl,
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"no_active_cycle":         false,
		"strategy_type":           strategyType,
		"cycle_num":               cycleNum,
		"started_at":              startedAt,
		"position":                posOut,
		"expected_qty_from_fills": fmt.Sprintf("%.6f", filledQtySum),
		"qty_discrepancy":         fmt.Sprintf("%.6f", qtyDiscrepancy),
		"levels":                  levels,
		"tp": tpslOut{
			OrderID:        tpOrderID,
			LiveOnExchange: liveOrders[tpOrderID],
			InOrderIndex:   orderIndex[tpOrderID],
			Flag:           computeTPSLFlag(tpOrderID, liveOrders[tpOrderID], orderIndex[tpOrderID]),
		},
		"sl": tpslOut{
			OrderID:        slOrderID,
			LiveOnExchange: liveOrders[slOrderID],
			InOrderIndex:   orderIndex[slOrderID],
			Flag:           computeTPSLFlag(slOrderID, liveOrders[slOrderID], orderIndex[slOrderID]),
		},
	})
}

// GetHedgeSession returns the most recent hedge session for a strategy.
// The strategy ID can be either the main_strategy_id or hedge_strategy_id.
// GET /strategies/{id}/hedge-session
func (s *Server) GetHedgeSession(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	stratID := chi.URLParam(r, "id")

	type sessionResp struct {
		ActivationCheck    *hedgeActivationCheck `json:"activation_check,omitempty"`
		ID                 string                `json:"id"`
		BotID              string                `json:"bot_id"`
		MainStrategyID     *string               `json:"main_strategy_id"`
		HedgeStrategyID    string                `json:"hedge_strategy_id"`
		MainEntryAtStart   *float64              `json:"main_entry_at_start"`
		HedgeEntryAtStart  *float64              `json:"hedge_entry_at_start"`
		GapAtStart         *float64              `json:"gap_at_start"`
		StartedAt          time.Time             `json:"started_at"`
		EndedAt            *time.Time            `json:"ended_at"`
		CumulativeHedgePnl float64               `json:"cumulative_hedge_pnl"`
		CloseType          int                   `json:"close_type"`      // 0=pnl$, 1=roi%, 2=breakeven
		CloseThreshold     float64               `json:"close_threshold"` // cfg value for the active close_type
		// RescueBot stats
		MainReducedCoin    float64    `json:"main_reduced_coin"`
		MainReducedUsdt    float64    `json:"main_reduced_usdt"`
		LastPartialCloseAt *time.Time `json:"last_partial_close_at"`
	}

	// accumulated_pnl is incremented directly by the code that realizes each PnL
	// event (RecordStrategyTrade on cycle close, handleMatrixSLFill on a per-level
	// SL) — see AccumulateHedgeSessionPnl. It already covers both legs together and
	// already resets correctly on a new session (each row starts at 0), so no
	// separate floor_time/reset computation is needed here anymore.
	var resp sessionResp
	err := s.pool.QueryRow(r.Context(), `
		SELECT
			hs.id::text,
			hs.bot_id::text,
			hs.main_strategy_id::text,
			hs.hedge_strategy_id::text,
			hs.main_entry_at_start,
			hs.hedge_entry_at_start,
			hs.gap_at_start,
			hs.started_at,
			hs.ended_at,
			hs.accumulated_pnl::float8,
			hs.main_reduced_coin::float8,
			hs.main_reduced_usdt::float8,
			hs.last_partial_close_at,
			hs.activation_check
		FROM hedge_sessions hs
		WHERE (hs.main_strategy_id = $1 OR hs.hedge_strategy_id = $1)
		  AND hs.bot_id IN (SELECT id FROM bots WHERE owner_id = $2)
		ORDER BY COALESCE(hs.main_strategy_id = NULLIF($3, '')::uuid AND hs.hedge_strategy_id = $1, false) DESC, hs.started_at DESC
		LIMIT 1`,
		stratID, userID, r.URL.Query().Get("main_id"),
	).Scan(
		&resp.ID, &resp.BotID, &resp.MainStrategyID, &resp.HedgeStrategyID,
		&resp.MainEntryAtStart, &resp.HedgeEntryAtStart, &resp.GapAtStart,
		&resp.StartedAt, &resp.EndedAt, &resp.CumulativeHedgePnl,
		&resp.MainReducedCoin, &resp.MainReducedUsdt, &resp.LastPartialCloseAt, &resp.ActivationCheck,
	)
	if err != nil {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}

	var stratCfg []byte
	if err := s.pool.QueryRow(r.Context(),
		`SELECT strategy_config FROM bots WHERE id=$1`, resp.BotID,
	).Scan(&stratCfg); err == nil {
		var cfg botCfgJSON
		if json.Unmarshal(stratCfg, &cfg) == nil {
			resp.CloseType = cfg.HedgeDeactCloseType
			switch cfg.HedgeDeactCloseType {
			case 1:
				resp.CloseThreshold = cfg.HedgeDeactCloseValue
			case 2:
				resp.CloseThreshold = cfg.HedgeBreakevenProfit
			default:
				resp.CloseThreshold = cfg.HedgeDeactCloseValue
			}
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

// GetPairTradeSummary returns aggregated trade_history stats (count by result,
// fees, funding, gross/net PnL) across both legs of a pair (hedge main+hedge or
// matrix long+short) — the finished-pair equivalent of PairedCloseProgress's
// live view. GET /strategies/{id}/pair-trade-summary?other_id=
func (s *Server) GetPairTradeSummary(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	stratID := chi.URLParam(r, "id")
	otherID := r.URL.Query().Get("other_id")

	ids := []string{stratID}
	if otherID != "" && otherID != stratID {
		ids = append(ids, otherID)
	}

	type pairTradeSummary struct {
		Total    int            `json:"total"`
		ByResult map[string]int `json:"by_result"`
		Fees     float64        `json:"fees"`
		Funding  float64        `json:"funding"`
		GrossPnl float64        `json:"gross_pnl"`
		NetPnl   float64        `json:"net_pnl"`
	}
	resp := pairTradeSummary{ByResult: map[string]int{}}

	rows, err := s.pool.Query(r.Context(), `
		SELECT th.result, COUNT(*)::int,
		       COALESCE(SUM(th.fees), 0), COALESCE(SUM(th.funding), 0),
		       COALESCE(SUM(th.pnl), 0), COALESCE(SUM(th.net_pnl), 0)
		FROM trade_history th
		WHERE th.owner_id = $1 AND th.strategy_id = ANY($2)
		GROUP BY th.result`,
		userID, ids,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "db error")
		return
	}
	defer rows.Close()

	for rows.Next() {
		var result string
		var count int
		var fees, funding, gross, net float64
		if err := rows.Scan(&result, &count, &fees, &funding, &gross, &net); err != nil {
			continue
		}
		resp.ByResult[result] = count
		resp.Total += count
		resp.Fees += fees
		resp.Funding += funding
		resp.GrossPnl += gross
		resp.NetPnl += net
	}

	writeJSON(w, http.StatusOK, resp)
}

// GetStrategyCumulativePnl returns the total net PnL from trade_history for a strategy.
// GET /strategies/{id}/cumulative-pnl
func (s *Server) GetStrategyCumulativePnl(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	stratID := chi.URLParam(r, "id")

	var pnl float64
	err := s.pool.QueryRow(r.Context(), `
		SELECT
		    COALESCE(
		        (SELECT SUM(th.net_pnl)
		         FROM trade_history th
		         JOIN strategies st ON st.id = th.strategy_id
		         WHERE th.strategy_id = $1 AND st.owner_id = $2),
		        0
		    )
		    +
		    COALESCE(
		        (SELECT SUM(sl.realized_pnl)
		         FROM strategy_levels sl
		         JOIN strategy_cycles sc ON sc.id = sl.cycle_id
		         JOIN strategies st ON st.id = sc.strategy_id
		         WHERE st.id = $1 AND st.owner_id = $2
		           AND sl.realized_pnl IS NOT NULL),
		        0
		    )
		    +
		    COALESCE(
		        (SELECT SUM(mtp.net_pnl)
		         FROM matrix_tp_profits mtp
		         JOIN strategies st ON st.id = mtp.strategy_id
		         WHERE mtp.strategy_id = $1 AND st.owner_id = $2),
		        0
		    )`,
		stratID, userID,
	).Scan(&pnl)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}

	writeJSON(w, http.StatusOK, map[string]float64{"cumulative_pnl": pnl})
}

// GetPositionSourceLog returns the most recent position_source_log entry per
// (symbol, direction) for the requesting user's accounts.
// Used by the frontend to show bot/strategy origin for positions that have no
// live strategy (e.g. after the strategy was deleted).
func (s *Server) GetPositionSourceLog(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())

	type LogEntry struct {
		Symbol     string    `json:"symbol"`
		Direction  string    `json:"direction"`
		AccountID  string    `json:"account_id"`
		StrategyID *string   `json:"strategy_id"`
		BotID      *string   `json:"bot_id"`
		BotName    *string   `json:"bot_name"`
		CycleID    string    `json:"cycle_id"`
		CycleNum   int       `json:"cycle_num"`
		StartPrice *float64  `json:"start_price"`
		CreatedAt  time.Time `json:"created_at"`
	}

	// Latest entry per (account_id, symbol, direction) across all user's accounts.
	rows, err := s.pool.Query(r.Context(), `
		SELECT DISTINCT ON (psl.account_id, psl.symbol, psl.direction)
			psl.symbol,
			psl.direction,
			psl.account_id::text,
			psl.strategy_id::text,
			psl.bot_id::text,
			psl.bot_name,
			psl.cycle_id::text,
			psl.cycle_num,
			psl.start_price,
			psl.created_at
		FROM position_source_log psl
		JOIN exchange_accounts ea ON ea.id = psl.account_id
		WHERE ea.owner_id = $1
		ORDER BY psl.account_id, psl.symbol, psl.direction, psl.created_at DESC`,
		userID,
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer rows.Close()

	var results []LogEntry
	for rows.Next() {
		var e LogEntry
		if err := rows.Scan(
			&e.Symbol, &e.Direction, &e.AccountID,
			&e.StrategyID, &e.BotID, &e.BotName,
			&e.CycleID, &e.CycleNum, &e.StartPrice, &e.CreatedAt,
		); err != nil {
			continue
		}
		results = append(results, e)
	}
	if results == nil {
		results = []LogEntry{}
	}
	writeJSON(w, http.StatusOK, results)
}

// BindStrategiesToBot attaches two standalone strategies (same symbol+account, opposite
// direction) to a hedge/matrix bot as a pair: applies the bot's config to both, sets
// bot_id, and for a hedge bot links hedged_strategy_id (hedge→main by position size).
// POST /strategies/bind  { strategy_a_id, strategy_b_id, bot_id }
func (s *Server) BindStrategiesToBot(w http.ResponseWriter, r *http.Request) {
	userID := UserIDFromCtx(r.Context())
	var req struct {
		StrategyAID string `json:"strategy_a_id"`
		StrategyBID string `json:"strategy_b_id"`
		BotID       string `json:"bot_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	ctx := r.Context()

	type legRow struct{ id, symbol, dir, accountID, botID string }
	loadLeg := func(id string) (legRow, bool) {
		var l legRow
		err := s.pool.QueryRow(ctx,
			`SELECT id, symbol, direction, account_id, COALESCE(bot_id::text,'')
			 FROM strategies WHERE id=$1 AND owner_id=$2`,
			id, userID).Scan(&l.id, &l.symbol, &l.dir, &l.accountID, &l.botID)
		return l, err == nil
	}
	a, okA := loadLeg(req.StrategyAID)
	b, okB := loadLeg(req.StrategyBID)
	if !okA || !okB {
		writeError(w, http.StatusNotFound, "strategy not found")
		return
	}
	if a.symbol != b.symbol || a.accountID != b.accountID {
		writeError(w, http.StatusBadRequest, "стратегии должны быть по одному символу и аккаунту")
		return
	}
	if a.dir == b.dir {
		writeError(w, http.StatusBadRequest, "нужны противоположные направления (long и short)")
		return
	}
	// Только одиночные/detached леги (bot_id IS NULL) или уже привязанные к ЭТОМУ же боту.
	// Иначе bind молча увёл бы легу у чужого бота, осиротив его учёт.
	if (a.botID != "" && a.botID != req.BotID) || (b.botID != "" && b.botID != req.BotID) {
		writeError(w, http.StatusBadRequest, "одна из стратегий уже привязана к другому боту — сначала открепите её")
		return
	}

	var botAccount, botKind string
	var stratCfgBytes []byte
	if err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(account_id::text,''), COALESCE(strategy_config->>'bot_kind',''), strategy_config
		 FROM bots WHERE id=$1 AND owner_id=$2`, req.BotID, userID,
	).Scan(&botAccount, &botKind, &stratCfgBytes); err != nil {
		writeError(w, http.StatusNotFound, "бот не найден")
		return
	}
	if botAccount != a.accountID {
		writeError(w, http.StatusBadRequest, "бот привязан к другому аккаунту")
		return
	}
	if botKind != "hedge" && botKind != "matrix" {
		writeError(w, http.StatusBadRequest, "бот должен быть hedge или matrix")
		return
	}
	var conflict int
	if err := s.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM strategies
		 WHERE bot_id=$1 AND symbol=$2 AND status IN ('active','finishing')`,
		req.BotID, a.symbol).Scan(&conflict); err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось проверить конфликт пары")
		return
	}
	if conflict > 0 {
		writeError(w, http.StatusConflict, "у бота уже есть пара по этому символу")
		return
	}

	var cfg botCfgJSON
	if err := json.Unmarshal(stratCfgBytes, &cfg); err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось прочитать конфиг бота")
		return
	}
	cols, colsErr := s.computeBotStrategyCols(ctx, cfg, a.symbol, a.accountID, 0)
	if colsErr != nil {
		writeError(w, http.StatusBadRequest, colsErr.Error())
		return
	}

	// Fetch open positions once — used both to decide hedge roles by notional AND to adopt
	// any live position on bind, so a bound leg re-configures its existing position instead
	// of placing a fresh L0 entry on top of it. On any error, proceed with an empty map:
	// roles fall back to direction (long=main), adopt to nil.
	posMap := map[string]map[string]hedgePosInfo{}
	if ex, cErr := s.loadBotAccountExchange(ctx, a.accountID); cErr != nil {
		s.logBotEvent(ctx, req.BotID, fmt.Sprintf("%s — привязка: не удалось получить ключи для позиций (роли по направлению, без adopt): %v", a.symbol, cErr), "warn", "user")
	} else if positions, pErr := ex.FetchPositions(ctx); pErr != nil {
		s.logBotEvent(ctx, req.BotID, fmt.Sprintf("%s — привязка: не удалось получить позиции (роли по направлению, без adopt): %v", a.symbol, pErr), "warn", "user")
	} else {
		posMap, _ = buildHedgePosMap(positions)
	}

	// Roles. Matrix: long=main, short=hedge. Hedge: bigger position (notional) = main.
	mainLeg, hedgeLeg := a, b
	if a.dir == "short" {
		mainLeg, hedgeLeg = b, a
	}
	if botKind == "hedge" {
		// sz returns the position's notional (Size*MarkPrice in USDT), not the raw contract
		// count, so legs are compared by value regardless of price.
		sz := func(dir string) float64 {
			side := "Buy"
			if dir == "short" {
				side = "Sell"
			}
			if bySym, ok := posMap[a.symbol]; ok {
				if p, ok := bySym[side]; ok {
					return p.Size * p.MarkPrice
				}
			}
			return 0
		}
		if sz(hedgeLeg.dir) > sz(mainLeg.dir) {
			mainLeg, hedgeLeg = hedgeLeg, mainLeg
		}
	}

	// Adopt any live position on each leg (nil when flat) so the engine reuses the existing
	// position instead of entering again.
	adoptMain := buildAdoptData(posMap, a.symbol, mainLeg.dir)
	adoptHedge := buildAdoptData(posMap, a.symbol, hedgeLeg.dir)

	// Attach both legs atomically: a partial failure would leave a half-bound pair
	// (main active, hedge not) that the conflict check would then block from retry.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось начать транзакцию")
		return
	}
	defer tx.Rollback(ctx)
	if err := s.applyBotConfigToStrategy(ctx, tx, mainLeg.id, req.BotID, cols, "", adoptMain); err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось привязать main-легу")
		return
	}
	hedgedLink := ""
	if botKind == "hedge" {
		hedgedLink = mainLeg.id
	}
	if err := s.applyBotConfigToStrategy(ctx, tx, hedgeLeg.id, req.BotID, cols, hedgedLink, adoptHedge); err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось привязать hedge-легу")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "не удалось зафиксировать привязку")
		return
	}

	go s.engine.Notify(context.Background(), mainLeg.id)
	go s.engine.Notify(context.Background(), hedgeLeg.id)
	s.logBotEvent(ctx, req.BotID,
		fmt.Sprintf("%s — стратегии объединены в пару привязкой к боту", a.symbol), "info", "user")

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
