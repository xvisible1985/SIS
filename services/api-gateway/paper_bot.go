package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

type paperBotState struct {
	Symbol     string    `json:"symbol"`
	MainQty    float64   `json:"main_qty"`
	MainEntry  float64   `json:"main_entry"`
	HedgeQty   float64   `json:"hedge_qty"`
	HedgeEntry float64   `json:"hedge_entry"`
	Added      bool      `json:"added"`
	Fees       float64   `json:"fees"`
	Realized   float64   `json:"realized"`
	Unrealized float64   `json:"unrealized"`
	Peak       float64   `json:"peak"`
	Drawdown   float64   `json:"drawdown"`
	Trades     int       `json:"trades"`
	Wins       int       `json:"wins"`
	LastBar    time.Time `json:"last_bar"`
	Decision   string    `json:"decision"`
}

func (s *Server) SetPaperBotEnabled(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&input); err != nil || input.Enabled == nil {
		writeError(w, http.StatusBadRequest, "Укажи состояние AI-Bot")
		return
	}
	tag, err := s.pool.Exec(r.Context(), `
		WITH updated AS (
			UPDATE paper_accounts SET bot_enabled=$3, next_check_at=now()
			WHERE owner_id=$1 AND id::text=$2 AND bot_name IS NOT NULL RETURNING id
		)
		INSERT INTO paper_bot_events(account_id,kind,message)
		SELECT id,'status',CASE WHEN $3 THEN 'AI-Bot запущен' ELSE 'AI-Bot остановлен' END FROM updated`, UserIDFromCtx(r.Context()), chi.URLParam(r, "id"), *input.Enabled)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Не удалось изменить состояние AI-Bot")
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "Виртуальный аккаунт не найден")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) GetPaperBotExecutions(w http.ResponseWriter, r *http.Request) {
	var data []byte
	err := s.pool.QueryRow(r.Context(), `
		SELECT COALESCE((SELECT jsonb_agg(to_jsonb(fill) ORDER BY fill.id DESC) FROM (
			SELECT id, executed_at, symbol, action, price, quantity, fee, net_pnl
			FROM paper_bot_executions WHERE account_id=a.id ORDER BY id DESC LIMIT 50
		) fill), '[]'::jsonb)
		FROM paper_accounts a WHERE a.owner_id=$1 AND a.id::text=$2`,
		UserIDFromCtx(r.Context()), chi.URLParam(r, "id")).Scan(&data)
	if err == pgx.ErrNoRows {
		writeError(w, http.StatusNotFound, "Виртуальный аккаунт не найден")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Журнал AI-Bot временно недоступен")
		return
	}
	writeJSON(w, http.StatusOK, json.RawMessage(data))
}

func (s *Server) runPaperBots(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for range 10 {
				tickCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
				found, err := s.stepPaperBot(tickCtx)
				cancel()
				if err != nil {
					if ctx.Err() == nil {
						log.Printf("paper bot: %v", err)
					}
					break
				}
				if !found {
					break
				}
			}
		}
	}
}

// The row lock serializes evaluation and commits positions and fills atomically.
func (s *Server) stepPaperBot(ctx context.Context) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var id, exchange string
	var deposit float64
	var raw []byte
	cfg := paperBotSettings{}
	err = tx.QueryRow(ctx, `
		SELECT id, exchange, initial_balance+COALESCE((SELECT sum(realized_pnl-fee) FROM paper_fills WHERE account_id=paper_accounts.id),0), bot_state, bot_settings FROM paper_accounts
		WHERE bot_enabled AND bot_name IS NOT NULL AND next_check_at<=now()
		AND NOT EXISTS(SELECT 1 FROM paper_positions WHERE account_id=paper_accounts.id)
		AND NOT EXISTS(SELECT 1 FROM paper_orders WHERE account_id=paper_accounts.id AND status IN ('New','Untriggered')) ORDER BY next_check_at, id
		LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&id, &exchange, &deposit, &raw, &cfg)
	if err == pgx.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var state paperBotState
	if err = json.Unmarshal(raw, &state); err != nil {
		return false, err
	}

	if cfg.EntryPercent == 0 {
		cfg.EntryPercent, cfg.MovePercent, cfg.MinTurnover = 10, 0.5, 100000
	}
	previous := state
	var symbol string
	var price, open float64
	var bar time.Time
	err = tx.QueryRow(ctx, `
		SELECT symbol, close, open, open_time FROM candles
		WHERE exchange=$1 AND market='futures' AND timeframe='1h'
		  AND symbol LIKE '%USDT' AND open_time=date_trunc('hour', now())-interval '1 hour'
		  AND ($2='' OR symbol=$2)
		  AND close>0 AND open>0 AND ($2<>'' OR (close/open>=1+$3::numeric/100 AND volume*close>=$4 AND
 (cardinality($5::text[])=0 OR symbol LIKE ANY($5::text[])) AND NOT(symbol LIKE ANY($6::text[]))))
		ORDER BY close/open DESC, volume*close DESC, symbol LIMIT 1`, exchange, state.Symbol, cfg.MovePercent, cfg.MinTurnover, paperSymbolPatterns(cfg.Whitelist), paperSymbolPatterns(cfg.Blacklist)).Scan(&symbol, &price, &open, &bar)
	if err != nil && err != pgx.ErrNoRows {
		return false, err
	}
	if err == pgx.ErrNoRows {
		state.Decision = "Нет подходящей закрытой часовой свечи"
	} else if bar.After(state.LastBar) {
		state.LastBar = bar
		err = state.evaluateWithSize(deposit, symbol, price, open, cfg.EntryPercent, func(action string, fillPrice, qty, fee float64, pnl *float64) error {
			_, err := tx.Exec(ctx, `
				INSERT INTO paper_bot_executions(account_id,symbol,action,price,quantity,fee,net_pnl)
				VALUES ($1,$2,$3,$4,$5,$6,$7)`, id, symbol, action, fillPrice, qty, fee, pnl)
			return err
		})
		if err != nil {
			return false, err
		}
	}
	if state.Decision != previous.Decision || state.LastBar.After(previous.LastBar) {
		var candleTime *time.Time
		if !bar.IsZero() {
			candleTime = &bar
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO paper_bot_events(account_id,kind,message,symbol,candle_open_time)
			VALUES($1,'decision',$2,NULLIF($3,''),$4)`,
			id, state.Decision, symbol, candleTime); err != nil {
			return false, err
		}
	}
	raw, err = json.Marshal(state)
	if err != nil {
		return false, err
	}
	_, err = tx.Exec(ctx, `UPDATE paper_accounts SET bot_state=$2, next_check_at=now()+interval '1 minute' WHERE id=$1`, id, raw)
	if err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func (p *paperBotState) evaluate(deposit float64, symbol string, price, open float64, fill func(string, float64, float64, float64, *float64) error) error {
	return p.evaluateWithSize(deposit, symbol, price, open, 10, fill)
}

func (p *paperBotState) evaluateWithSize(deposit float64, symbol string, price, open, entryPercent float64, fill func(string, float64, float64, float64, *float64) error) error {
	const feeRate = 0.0006
	const slip = 0.0005
	buy, sell := price*(1+slip), price*(1-slip)
	p.Decision = "Ждать следующую закрытую свечу"
	if p.MainQty == 0 {
		balance := deposit + p.Realized
		if balance < 1 {
			p.Decision = "Недостаточно виртуального баланса"
			return nil
		}
		p.Symbol, p.MainEntry, p.MainQty = symbol, buy, balance*entryPercent/100/buy
		p.Fees = p.MainQty * buy * feeRate
		p.Decision = "Вход MAIN: рост часовой свечи и достаточный оборот"
		if err := fill("main_open", buy, p.MainQty, p.Fees, nil); err != nil {
			return err
		}
	} else {
		gross := p.MainQty*(sell-p.MainEntry) + p.HedgeQty*(p.HedgeEntry-buy)
		closeFees := feeRate * (p.MainQty*sell + p.HedgeQty*buy)
		net := gross - p.Fees - closeFees
		switch {
		case net >= p.MainQty*p.MainEntry*0.02 || net <= -p.MainQty*p.MainEntry*0.05:
			if err := fill("main_close", sell, p.MainQty, p.MainQty*sell*feeRate, &net); err != nil {
				return err
			}
			if p.HedgeQty > 0 {
				if err := fill("hedge_close", buy, p.HedgeQty, p.HedgeQty*buy*feeRate, nil); err != nil {
					return err
				}
			}
			p.Realized += net
			p.Trades++
			if net > 0 {
				p.Wins++
			}
			p.Symbol, p.MainQty, p.MainEntry, p.HedgeQty, p.HedgeEntry, p.Fees = "", 0, 0, 0, 0, 0
			p.Added = false
			p.Decision = "Закрытие пары по порогу P&L"
		case price < open && p.HedgeQty == 0 && price <= p.MainEntry*0.985:
			p.HedgeQty, p.HedgeEntry = p.MainQty*0.5, sell
			fee := p.HedgeQty * sell * feeRate
			p.Fees += fee
			p.Decision = "Хедж: падение ниже порога и нисходящая свеча"
			if err := fill("hedge_open", sell, p.HedgeQty, fee, nil); err != nil {
				return err
			}
		case price < open && p.HedgeQty > 0 && !p.Added && price <= p.HedgeEntry*0.99:
			qty := p.MainQty * 0.25
			fee := qty * sell * feeRate
			p.HedgeEntry = (p.HedgeEntry*p.HedgeQty + sell*qty) / (p.HedgeQty + qty)
			p.HedgeQty += qty
			p.Fees += fee
			p.Added = true
			p.Decision = "Добор хеджа: продолжение падения и достижение уровня"
			if err := fill("hedge_add", sell, qty, fee, nil); err != nil {
				return err
			}
		}
	}
	p.Unrealized = p.MainQty*(price-p.MainEntry) + p.HedgeQty*(p.HedgeEntry-price) - p.Fees
	equity := deposit + p.Realized + p.Unrealized
	p.Peak = max(p.Peak, deposit, equity)
	p.Drawdown = max(p.Drawdown, p.Peak-equity)
	return nil
}

func paperSymbolPatterns(symbols []string) []string {
	patterns := make([]string, 0, len(symbols))
	for _, symbol := range symbols {
		patterns = append(patterns, strings.ReplaceAll(symbol, "*", "%"))
	}
	return patterns
}
