package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"sis/pkg/trader"
)

var paperSymbolRE = regexp.MustCompile("^[A-Z0-9]{2,24}USDT$")

func (s *Server) PaperTradingState(w http.ResponseWriter, r *http.Request) {
	var data []byte
	err := s.pool.QueryRow(r.Context(), `
 WITH account AS (
   SELECT * FROM paper_accounts WHERE id::text=$1 AND owner_id=$2
 ), bot_fills AS (
   SELECT 'ai-' || e.id::text AS id,e.symbol,e.action,e.quantity,e.price,e.fee,e.net_pnl,e.executed_at,
     CASE WHEN e.action IN ('main_open','hedge_close') THEN 'Buy' ELSE 'Sell' END AS side
   FROM paper_bot_executions e JOIN account a ON a.id=e.account_id
   ORDER BY e.id DESC LIMIT 100
 )
 SELECT jsonb_build_object(
 'exchange',a.exchange,'deposit',a.initial_balance,
 'realized',COALESCE((a.bot_state->>'realized')::numeric,0)+COALESCE((SELECT sum(realized_pnl-fee) FROM paper_fills WHERE account_id=a.id),0),
 'positions',COALESCE((SELECT jsonb_agg(to_jsonb(p)) FROM (
   SELECT symbol,position_idx,quantity,entry_price,NULL::text AS source FROM paper_positions WHERE account_id=a.id
   UNION ALL
   SELECT a.bot_state->>'symbol',leg.idx,leg.quantity,leg.entry_price,'AI-Bot'
   FROM (VALUES
     (1,(a.bot_state->>'main_qty')::numeric,(a.bot_state->>'main_entry')::numeric),
     (2,-(a.bot_state->>'hedge_qty')::numeric,(a.bot_state->>'hedge_entry')::numeric)
   ) leg(idx,quantity,entry_price) WHERE leg.quantity<>0
 ) p),'[]'),
 'orders',COALESCE((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.created_at DESC) FROM (
   SELECT o.id::text,o.request,o.status,o.created_at,NULL::text AS source FROM paper_orders o WHERE account_id=a.id
   UNION ALL
   SELECT id,jsonb_build_object('symbol',symbol,'side',side,'orderType','Market','qty',quantity::text,'price',price::text),
     'Filled',executed_at,'AI-Bot' FROM bot_fills
   ORDER BY created_at DESC LIMIT 100
 ) o),'[]'),
 'fills',COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.executed_at DESC) FROM (
   SELECT f.id::text,o.symbol,o.request->>'side' AS side,f.quantity,f.price,f.fee,f.realized_pnl,f.executed_at,
     NULL::text AS source,NULL::numeric AS net_pnl
   FROM paper_fills f JOIN paper_orders o ON o.id=f.order_id WHERE f.account_id=a.id
   UNION ALL
   SELECT id,symbol,side,quantity,price,fee,0,executed_at,'AI-Bot',net_pnl FROM bot_fills
   ORDER BY executed_at DESC LIMIT 50
 ) f),'[]'))
 FROM account a`,
		chi.URLParam(r, "id"), UserIDFromCtx(r.Context())).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, 404, "Виртуальный аккаунт не найден")
		return
	}
	if err != nil {
		writeError(w, 503, "Состояние виртуального аккаунта недоступно")
		return
	}
	writeJSON(w, 200, json.RawMessage(data))
}

func (s *Server) PlacePaperOrder(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	account, owner := chi.URLParam(r, "id"), UserIDFromCtx(ctx)
	var req trader.OrderRequest
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	d.DisallowUnknownFields()
	if err := d.Decode(&req); err != nil {
		writeError(w, 400, "Некорректный ордер")
		return
	}
	req.Symbol = strings.ToUpper(strings.TrimSpace(req.Symbol))
	if !paperSymbolRE.MatchString(req.Symbol) || req.Category != "linear" || len(req.OrderLinkId) > 64 ||
		req.OrderLinkId == "" || req.PositionIdx < 0 || req.PositionIdx > 2 || req.TriggerBy != "" ||
		req.TimeInForce != "" || req.OrderFilter != "" {
		writeError(w, 400, "Поддерживаются виртуальные USDT-фьючерсы и стандартные условия исполнения")
		return
	}
	if _, err := trader.MatchPaperOrder(req, trader.PaperQuote{Bid: 1, Ask: 1}, 1, false); err != nil {
		writeError(w, 400, "Проверь сторону, количество, цену и условие ордера")
		return
	}
	var exchange string
	var aiInUse bool
	err := s.pool.QueryRow(ctx, `SELECT exchange,bot_enabled OR COALESCE((bot_state->>'main_qty')::numeric,0)<>0 FROM paper_accounts WHERE id::text=$1 AND owner_id=$2`, account, owner).Scan(&exchange, &aiInUse)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, 404, "Виртуальный аккаунт не найден")
		return
	}
	if err != nil {
		writeError(w, 503, "Аккаунт недоступен")
		return
	}
	if aiInUse && !req.ReduceOnly {
		writeError(w, 409, "Для ручного входа останови AI-Bot и закрой его виртуальную позицию")
		return
	}
	quote, ref, err := s.paperCandleQuote(ctx, exchange, req.Symbol)
	if err != nil {
		writeError(w, 422, "Нет свежей закрытой минутной свечи для этой монеты")
		return
	}
	broker := trader.NewPaperBroker(s.pool, owner, account)
	orderID, err := broker.Submit(ctx, req)
	if errors.Is(err, trader.ErrPaperOrderConflict) {
		writeError(w, 409, "Идентификатор уже связан с другим ордером")
		return
	}
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, 404, "Виртуальный аккаунт не найден")
		return
	}
	if err != nil {
		writeError(w, 503, "Не удалось сохранить ордер")
		return
	}
	if err = broker.Match(ctx, orderID, quote, ref); err != nil {
		writeError(w, 503, "Ордер сохранён, исполнение ожидает обработки")
		return
	}
	var status string
	if err = s.pool.QueryRow(ctx, `SELECT status FROM paper_orders WHERE id=$1`, orderID).Scan(&status); err != nil {
		writeError(w, 503, "Статус ордера недоступен")
		return
	}
	writeJSON(w, 200, map[string]string{"id": orderID, "status": status})
}

func (s *Server) CancelPaperOrder(w http.ResponseWriter, r *http.Request) {
	broker := trader.NewPaperBroker(s.pool, UserIDFromCtx(r.Context()), chi.URLParam(r, "id"))
	cancelled, err := broker.Cancel(r.Context(), chi.URLParam(r, "order"))
	if err != nil {
		writeError(w, 503, "Не удалось отменить ордер")
		return
	}
	if !cancelled {
		writeError(w, 404, "Активный ордер не найден")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) paperCandleQuote(ctx context.Context, exchange, symbol string) (trader.PaperQuote, float64, error) {
	var price float64
	err := s.pool.QueryRow(ctx, `SELECT close FROM candles
 WHERE exchange=$1 AND symbol=$2 AND market='futures' AND timeframe='1m'
 AND open_time BETWEEN now()-interval '3 minutes' AND now()-interval '1 minute' AND close>0
 ORDER BY open_time DESC LIMIT 1`, exchange, symbol).Scan(&price)
	return trader.PaperQuote{Bid: price * (1 - 0.0005), Ask: price * (1 + 0.0005)}, price, err
}

func (s *Server) runPaperOrders(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			step, cancel := context.WithTimeout(ctx, 8*time.Second)
			s.matchPendingPaperOrders(step)
			cancel()
		}
	}
}

func (s *Server) matchPendingPaperOrders(ctx context.Context) {
	rows, err := s.pool.Query(ctx, `SELECT a.owner_id,a.id,o.id,a.exchange,o.symbol
 FROM paper_orders o JOIN paper_accounts a ON a.id=o.account_id
 WHERE o.status IN ('New','Untriggered') ORDER BY o.updated_at LIMIT 100`)
	if err != nil {
		return
	}
	type pending struct{ owner, account, order, exchange, symbol string }
	var batch []pending
	for rows.Next() {
		var p pending
		if rows.Scan(&p.owner, &p.account, &p.order, &p.exchange, &p.symbol) == nil {
			batch = append(batch, p)
		}
	}
	rows.Close()
	for _, p := range batch {
		if ctx.Err() != nil {
			return
		}
		quote, ref, err := s.paperCandleQuote(ctx, p.exchange, p.symbol)
		if err == nil {
			_ = s.applyPaperOrder(ctx, p.owner, p.account, p.order, quote, ref)
		}
		// Rotate waiting rows so old limits cannot starve newer orders.
		_, _ = s.pool.Exec(ctx, `UPDATE paper_orders SET updated_at=now() WHERE id=$1 AND status IN ('New','Untriggered')`, p.order)
	}
}
