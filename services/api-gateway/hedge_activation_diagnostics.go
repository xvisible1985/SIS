package main

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"time"

	"github.com/go-chi/chi/v5"

	"sis/pkg/signal"
)

type hedgeActivationSignal struct {
	Name      string `json:"name"`
	Timeframe string `json:"timeframe,omitempty"`
}

type hedgeActivationCheck struct {
	Symbol          string                  `json:"symbol"`
	MainDirection   string                  `json:"main_direction"`
	HedgeDirection  string                  `json:"hedge_direction"`
	CheckedAt       time.Time               `json:"checked_at"`
	Result          string                  `json:"result"`
	ThresholdResult string                  `json:"threshold_result"`
	ThresholdType   int                     `json:"threshold_type"`
	Threshold       *float64                `json:"threshold,omitempty"`
	Actual          *float64                `json:"actual,omitempty"`
	Unit            string                  `json:"unit,omitempty"`
	Signals         []hedgeActivationSignal `json:"signals,omitempty"`
	SignalState     signal.State            `json:"signal_state,omitempty"`
	SignalTimeframe string                  `json:"signal_timeframe,omitempty"`
	RequiredSignal  signal.State            `json:"required_signal,omitempty"`
}

func newHedgeActivationCheck(symbol, mainDirection string, cfg botCfgJSON) *hedgeActivationCheck {
	check := &hedgeActivationCheck{
		Symbol: symbol, MainDirection: mainDirection, HedgeDirection: oppositeHedgeDir(mainDirection),
		CheckedAt: time.Now(), Result: "filtered", ThresholdType: cfg.HedgeActType,
	}
	for _, ref := range cfg.ActivationSignals {
		tf, _ := ref.Params["tf"].(string)
		check.Signals = append(check.Signals, hedgeActivationSignal{Name: ref.Name, Timeframe: tf})
	}
	if len(check.Signals) != 0 {
		check.RequiredSignal = signal.Buy
		if check.HedgeDirection == "short" {
			check.RequiredSignal = signal.Sell
		}
	}
	return check
}

func (c *hedgeActivationCheck) recordThreshold(pos hedgePosInfo, cfg botCfgJSON, met bool) {
	if cfg.HedgeForceActivation {
		c.ThresholdResult = "forced"
		return
	}
	threshold := cfg.HedgeActValue
	if !math.IsNaN(threshold) && !math.IsInf(threshold, 0) {
		c.Threshold = &threshold
	}
	var actual float64
	switch cfg.HedgeActType {
	case 0, 1:
		actual, c.Unit = -hedgeDrawdown(pos), "%"
	case 2:
		actual, c.Unit = pos.UnrealisedPnl, "USDT"
	case 3:
		actual, c.Unit = hedgeROI(pos), "%"
	}
	if !math.IsNaN(actual) && !math.IsInf(actual, 0) {
		c.Actual = &actual
	}
	c.ThresholdResult = "not_met"
	if met {
		c.ThresholdResult = "met"
	}
}

func (s *Server) GetHedgeActivationChecks(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var status string
	err := s.pool.QueryRow(r.Context(), `
		SELECT status FROM bots WHERE id=$1 AND owner_id=$2
		  AND strategy_config->>'bot_kind' = 'hedge'`,
		id, UserIDFromCtx(r.Context()),
	).Scan(&status)
	if err != nil {
		writeError(w, http.StatusNotFound, "hedge bot not found")
		return
	}
	snapshot := hedgeActivationSnapshot{Checks: []*hedgeActivationCheck{}}
	if cached, ok := s.hedgeActivationChecks.Load(id); ok {
		snapshot = cached.(hedgeActivationSnapshot)
	}
	if s.rdb != nil {
		cacheCtx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		if raw, err := s.rdb.Get(cacheCtx, hedgeActivationRedisKey(id)).Bytes(); err == nil {
			var shared hedgeActivationSnapshot
			if json.Unmarshal(raw, &shared) == nil && !shared.CheckedAt.Before(snapshot.CheckedAt) {
				snapshot = shared
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"bot_status": status, "check_status": snapshot.Status, "checks": snapshot.Checks,
	})
}

type hedgeActivationSnapshot struct {
	Status    string                  `json:"status"`
	CheckedAt time.Time               `json:"checked_at"`
	Checks    []*hedgeActivationCheck `json:"checks"`
}

func hedgeActivationRedisKey(botID string) string {
	return "sis:hedge-activation:" + botID
}

func (s *Server) publishHedgeActivationChecks(ctx context.Context, botID, status string, checks []*hedgeActivationCheck) {
	if checks == nil {
		checks = []*hedgeActivationCheck{}
	}
	sort.Slice(checks, func(i, j int) bool {
		if checks[i].Symbol == checks[j].Symbol {
			return checks[i].MainDirection < checks[j].MainDirection
		}
		return checks[i].Symbol < checks[j].Symbol
	})
	snapshot := hedgeActivationSnapshot{Status: status, CheckedAt: time.Now(), Checks: checks}
	s.hedgeActivationChecks.Store(botID, snapshot)
	if s.rdb != nil {
		raw, err := json.Marshal(snapshot)
		if err == nil {
			cacheCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
			defer cancel()
			_ = s.rdb.Set(cacheCtx, hedgeActivationRedisKey(botID), raw, 10*time.Minute).Err()
		}
	}
}
