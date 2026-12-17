package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"sis/pkg/signal"
	"sis/pkg/strategy"
	"sis/pkg/trader"
)

const structureTradingUnavailable = "Торговля по слому структуры доступна на Bybit. Для этого аккаунта доступно сканирование."

var errStructureConflict = errors.New("по монете уже есть позиция или заявка, либо достигнут лимит бота")
var errStructureNoSignal = errors.New("на последней закрытой свече нет подходящего пробоя")

func structureQuantity(budget, mark, stop float64, info trader.PubInstrumentInfo) (string, float64, error) {
	if budget <= 0 || !finiteStructureValue(budget) || mark <= 0 || !finiteStructureValue(mark) ||
		stop <= mark || !finiteStructureValue(stop) || info.QtyStep <= 0 {
		return "", 0, errors.New("недопустимая цена, размер или шаг количества")
	}
	formatted := trader.FormatQty(budget/mark, info.QtyStep, 0)
	qty, _ := strconv.ParseFloat(formatted, 64)
	notional := qty * mark
	if qty <= 0 || !finiteStructureValue(notional) || qty < info.MinQty || notional < info.MinNotionalValue {
		return "", 0, errors.New("объём ниже биржевого минимума")
	}
	return formatted, notional, nil
}

func (s *Server) prepareStructureTrade(ctx context.Context, b botEngineRow, cfg botCfgJSON, symbol string, manual bool) error {
	if b.exchange != "bybit" {
		return errors.New(structureTradingUnavailable)
	}
	if err := cfg.validateStructureSignal(); err != nil {
		return err
	}
	sc, _ := cfg.structureSignal()
	levels, info, ok := s.structureSignalLevels(ctx, b.exchange, symbol, sc)
	if !ok {
		return errStructureNoSignal
	}
	stockMetals := info.RequiresBybitStockMetalsAgreement()
	if stockMetals && !cfg.allowsBybitStockMetals(b.accountID) {
		if manual {
			return errors.New("в настройках бота отключены контракты Bybit на акции и металлы")
		}
		return errStructureNoSignal
	}
	ex, err := s.loadBotAccountExchange(ctx, b.accountID)
	if err != nil {
		return fmt.Errorf("load trade account: %w", err)
	}
	if _, ok := ex.(strategy.StructureExchange); !ok {
		return errors.New(structureTradingUnavailable)
	}
	mark, err := ex.GetMarkPrice(ctx, "linear", symbol)
	if err != nil {
		return fmt.Errorf("load current mark price: %w", err)
	}
	plan := strategy.StructureEntryPlan{
		SignalCandleAt: time.UnixMilli(levels.SignalCandleTime).UTC(),
		StopPrice:      levels.StopPrice, RiskReward: 1, TickSize: info.TickSize,
	}
	if _, err := plan.ConfirmFill(strategy.DirectionShort, mark, 1); err != nil {
		return fmt.Errorf("цена уже вышла за допустимый диапазон входа: %w", err)
	}
	sizeUSDT := cfg.structureSizing(sc)
	qty, notional, err := structureQuantity(sizeUSDT, mark, plan.StopPrice, info)
	if err != nil {
		return err
	}
	leverage := max(cfg.Leverage, 1)
	if info.MaxLeverage >= 1 {
		leverage = min(leverage, int(info.MaxLeverage))
	}
	var nonce [14]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	trade := strategy.StructureTrade{
		BybitStockMetals: stockMetals, Symbol: symbol, EntryLink: fmt.Sprintf("SIS-SB-%x", nonce), Qty: qty,
		Leverage: leverage,
		Plan:     plan, CreatedAt: time.Now().UTC(), State: "queued",
	}
	if cfg.HedgeMode {
		trade.PositionIdx = 2
	}
	if err := s.reserveStructureTrade(ctx, b, cfg, trade, notional, manual); err != nil {
		return err
	}
	s.logBotEvent(ctx, b.id, fmt.Sprintf("%s SHORT: вход поставлен в очередь, SL %g", symbol, plan.StopPrice), "info", "strategy")
	return nil
}

func (s *Server) reserveStructureTrade(ctx context.Context, b botEngineRow, cfg botCfgJSON, trade strategy.StructureTrade, notional float64, manual bool) error {
	raw, err := json.Marshal(trade)
	if err != nil {
		return err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var status, exchange string
	var autoMode, isPaired bool
	var config []byte
	var maxTotal, maxShort, maxConsecutive int
	var maxMargin float64
	err = tx.QueryRow(ctx, `
		SELECT b.status, b.auto_mode, b.strategy_config, b.max_strategies, b.max_short_strategies, b.max_margin_usdt,
		       b.max_sym_consecutive_runs, a.exchange, b.paired_bot_id IS NOT NULL
		FROM bots b JOIN exchange_accounts a ON a.id=b.account_id AND a.owner_id=b.owner_id
		WHERE b.id=$1 AND b.owner_id=$2 AND a.id=$3 FOR UPDATE OF b
	`, b.id, b.ownerID, b.accountID).Scan(&status, &autoMode, &config, &maxTotal, &maxShort, &maxMargin,
		&maxConsecutive, &exchange, &isPaired)
	if errors.Is(err, pgx.ErrNoRows) {
		return errors.New("аккаунт или бот недоступен")
	}
	if err != nil {
		return err
	}
	if exchange != "bybit" || isPaired {
		return errors.New(structureTradingUnavailable)
	}
	if !manual && (status != "active" || !autoMode) {
		return errStructureConflict
	}
	var fresh botCfgJSON
	if json.Unmarshal(config, &fresh) != nil || fresh.validateStructureSignal() != nil ||
		(trade.BybitStockMetals && !fresh.allowsBybitStockMetals(b.accountID)) {
		return errStructureConflict
	}
	want, _ := cfg.structureSignal()
	got, ok := fresh.structureSignal()
	wantSizeUSDT := cfg.structureSizing(want)
	gotSizeUSDT := fresh.structureSizing(got)
	if !ok || fresh.HedgeMode != cfg.HedgeMode || fresh.Leverage != cfg.Leverage ||
		gotSizeUSDT != wantSizeUSDT ||
		signal.HashConfigs("", "", []signal.Config{want}) != signal.HashConfigs("", "", []signal.Config{got}) {
		return errStructureConflict
	}

	var total, shorts int
	var used float64
	var occupied bool
	err = tx.QueryRow(ctx, `
		SELECT count(*), count(*) FILTER (WHERE direction='short'), COALESCE(sum(exposure),0),
		       EXISTS (SELECT 1 FROM strategies WHERE account_id=$2 AND symbol=$3
		               AND status IN ('active','finishing'))
		FROM (
		    SELECT direction, grid_size_usdt / GREATEST(leverage,1) AS exposure
		      FROM strategies WHERE bot_id=$1 AND status IN ('active','finishing')
		    UNION ALL
		    SELECT 'short', notional
		      FROM bot_structure_trades WHERE bot_id=$1 AND state IN ('queued','submitting','live')
		) t
	`, b.id, b.accountID, trade.Symbol).Scan(&total, &shorts, &used, &occupied)
	if err != nil {
		return err
	}
	if occupied || (maxTotal > 0 && total >= maxTotal) || (maxShort > 0 && shorts >= maxShort) ||
		(maxMargin > 0 && used+notional > maxMargin) {
		return errStructureConflict
	}
	if maxConsecutive > 0 {
		var count int
		err := tx.QueryRow(ctx, `
			SELECT count(*) FILTER (WHERE symbol=$2) FROM (
			    SELECT symbol FROM bot_structure_trades WHERE bot_id=$1 AND state='closed'
			    ORDER BY updated_at DESC LIMIT $3
			) recent`, b.id, trade.Symbol, maxConsecutive).Scan(&count)
		if err != nil {
			return err
		}
		if count >= maxConsecutive {
			return errStructureConflict
		}
	}

	result, err := tx.Exec(ctx, `
		INSERT INTO bot_structure_trades (entry_link, bot_id, account_id, symbol, candle_open, notional, manual, state, trade)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT DO NOTHING
	`, trade.EntryLink, b.id, b.accountID, trade.Symbol, trade.Plan.SignalCandleAt, notional, manual, trade.State, raw)
	if err != nil {
		return err
	}
	if result.RowsAffected() == 0 {
		return errStructureConflict
	}
	return tx.Commit(ctx)
}

func (s *Server) runStructureTrades(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		s.pollStructureTrades(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

type leasedStructureTrade struct {
	link, botID, accountID string
	raw                    []byte
	leaseUntil             time.Time
	maySubmit              bool
	manual                 bool
	closeRequested         bool
}

func (s *Server) pollStructureTrades(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	rows, err := s.pool.Query(ctx, `
		WITH pending AS (
		    SELECT entry_link FROM bot_structure_trades
		     WHERE state IN ('queued','submitting','live') AND lease_until <= NOW()
		       AND next_check_at <= NOW()
		     ORDER BY next_check_at, entry_link
		     LIMIT 4 FOR UPDATE SKIP LOCKED
		)
		UPDATE bot_structure_trades t SET lease_until=NOW()+interval '30 seconds'
		FROM pending p WHERE t.entry_link=p.entry_link
		RETURNING t.entry_link, t.bot_id, t.account_id, t.trade, t.lease_until,
		  EXISTS (SELECT 1 FROM bots b WHERE b.id=t.bot_id AND b.account_id=t.account_id
		    AND (t.manual OR (b.status='active' AND b.auto_mode))
		    AND b.strategy_config @> '{"activation_signals":[{"name":"structure-break-short"}]}'
		    AND (t.trade->>'BybitStockMetals' IS DISTINCT FROM 'true'
		         OR (b.strategy_config @> '{"auto_agree_bybit_stock_metals":true}' AND b.strategy_config->>'bybit_stock_metals_account_id' = b.account_id::text))),
		  t.close_requested_at IS NOT NULL, t.manual
	`)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("structure trade worker: %v", err)
		}
		return
	}
	var leased []leasedStructureTrade
	for rows.Next() {
		var p leasedStructureTrade
		if err := rows.Scan(&p.link, &p.botID, &p.accountID, &p.raw, &p.leaseUntil, &p.maySubmit, &p.closeRequested, &p.manual); err != nil {
			log.Printf("structure trade lease: %v", err)
			continue
		}
		leased = append(leased, p)
	}
	rows.Close()
	var wg sync.WaitGroup
	for _, p := range leased {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.advanceLeasedStructureTrade(ctx, p)
		}()
	}
	wg.Wait()
}

func (s *Server) advanceLeasedStructureTrade(ctx context.Context, p leasedStructureTrade) {
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		_, _ = s.pool.Exec(cleanup, `
			UPDATE bot_structure_trades SET lease_until='-infinity',
			  next_check_at=NOW() + CASE WHEN state='live' AND close_requested_at IS NULL THEN interval '8 seconds' ELSE interval '2 seconds' END
			WHERE entry_link=$1 AND lease_until=$2`, p.link, p.leaseUntil)
	}()

	var trade strategy.StructureTrade
	if err := json.Unmarshal(p.raw, &trade); err != nil {
		log.Printf("structure trade %s decode: %v", p.link, err)
		return
	}
	trade.CloseRequested = p.closeRequested
	save := func(next strategy.StructureTrade) error {
		out, err := json.Marshal(next)
		if err != nil {
			return err
		}
		result, err := s.pool.Exec(ctx, `
			UPDATE bot_structure_trades SET state=$3, trade=$4, updated_at=NOW()
			WHERE entry_link=$1 AND lease_until=$2 AND lease_until > NOW()
			AND ($3 != 'submitting' OR state != 'queued' OR EXISTS (
			    SELECT 1 FROM bots b WHERE b.id=bot_structure_trades.bot_id AND b.account_id=bot_structure_trades.account_id
			      AND (bot_structure_trades.manual OR (b.status='active' AND b.auto_mode))
			      AND b.strategy_config @> '{"activation_signals":[{"name":"structure-break-short"}]}'
			      AND (bot_structure_trades.trade->>'BybitStockMetals' IS DISTINCT FROM 'true'
			           OR (b.strategy_config @> '{"auto_agree_bybit_stock_metals":true}' AND b.strategy_config->>'bybit_stock_metals_account_id' = b.account_id::text))
			))
		`, p.link, p.leaseUntil, next.State, out)
		if err != nil {
			return err
		}
		if result.RowsAffected() != 1 {
			return errors.New("structure trade lease expired or bot stopped")
		}
		if trade.State != next.State {
			msg := fmt.Sprintf("%s SHORT: %s", next.Symbol, next.State)
			if next.State == "live" && next.Plan.FillPrice != nil && next.Plan.TakeProfitPrice != nil {
				msg = fmt.Sprintf("%s SHORT исполнен по %g, SL %g, TP %g", next.Symbol, *next.Plan.FillPrice, next.Plan.StopPrice, *next.Plan.TakeProfitPrice)
			}
			level := "info"
			if next.State == "failed" {
				level = "warn"
			}
			if next.FailureReason != "" {
				msg += " · " + next.FailureReason
			}
			s.logBotEvent(ctx, p.botID, msg, level, "strategy")
		}
		if next.ExitReason == strategy.StructureExitManual && trade.ExitLink != "" && next.ExitLink == "" && next.ExitedQty > trade.ExitedQty {
			msg := fmt.Sprintf("%s SHORT: ручное закрытие, исполнено %g", next.Symbol, next.ExitedQty-trade.ExitedQty)
			s.logBotEvent(ctx, p.botID, msg, "info", "strategy")
		}
		trade = next
		return nil
	}
	if trade.State == "queued" && !p.maySubmit {
		trade.State = "failed"
		if trade.BybitStockMetals {
			trade.FailureReason = "вход отменён: настройки бота больше не разрешают торговлю этой группой"
		}
		if err := save(trade); err != nil {
			log.Printf("structure trade %s cancel queued entry: %v", p.link, err)
		}
		return
	}
	rawExchange, err := s.loadBotAccountExchange(ctx, p.accountID)
	if err == nil {
		ex, ok := rawExchange.(strategy.StructureExchange)
		if !ok {
			err = errors.New("account cannot restore native SL/TP")
		} else {
			if trade.State == strategy.StructureTradeQueued && trade.BybitStockMetals {
				ex = s.withStructureAgreement(ex, p, trade)
			}
			err = strategy.AdvanceStructureTrade(ctx, ex, trade, save)
		}
	}
	if err != nil && ctx.Err() == nil {
		log.Printf("structure trade %s %s: %v", p.link, trade.Symbol, err)
	}
}
