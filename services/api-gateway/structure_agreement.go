package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"sis/pkg/strategy"
	"sis/pkg/trader"
)

func (cfg botCfgJSON) allowsBybitStockMetals(accountID string) bool {
	return accountID != "" && cfg.AutoAgreeBybitStockMetals && cfg.BybitStockMetalsAccountID == accountID
}

type structureAgreementExchange struct {
	strategy.StructureExchange
	canEnter      func(context.Context) (bool, error)
	sign          func(context.Context) error
	validateRetry func(context.Context) error
	place         func(context.Context, trader.OrderRequest) (trader.OrderResult, error)
}

func (e structureAgreementExchange) PlaceOrderREST(ctx context.Context, req trader.OrderRequest) (trader.OrderResult, error) {
	check := func() error {
		allowed, err := e.canEnter(ctx)
		if err != nil {
			return &trader.BybitAPIError{Code: 110126, Message: fmt.Sprintf("вход отменён: проверка настройки: %v", err)}
		}
		if !allowed {
			return &trader.BybitAPIError{Code: 110126, Message: "вход отменён: акции и металлы отключены или сигнал устарел"}
		}
		return nil
	}
	if err := check(); err != nil {
		return trader.OrderResult{}, err
	}
	result, err := e.place(ctx, req)
	var rejection *trader.BybitAPIError
	if !errors.As(err, &rejection) || !trader.BybitStockMetalsAgreementRequired(rejection.Code) {
		return result, err
	}
	if err := check(); err != nil {
		return trader.OrderResult{}, err
	}
	if err := e.sign(ctx); err != nil {
		return trader.OrderResult{}, &trader.BybitAPIError{Code: rejection.Code, Message: fmt.Sprintf("соглашение по акциям и металлам: %v", err)}
	}
	if err := check(); err != nil {
		return trader.OrderResult{}, err
	}
	if e.validateRetry != nil {
		if err := e.validateRetry(ctx); err != nil {
			return trader.OrderResult{}, &trader.BybitAPIError{Code: rejection.Code, Message: err.Error()}
		}
	}
	if err := check(); err != nil {
		return trader.OrderResult{}, err
	}
	// Bybit explicitly rejected the first request. Keep the original link
	// for reconciliation if the one retry loses its acknowledgement.
	return e.place(ctx, req)
}

func (s *Server) withStructureAgreement(ex strategy.StructureExchange, p leasedStructureTrade, trade strategy.StructureTrade) strategy.StructureExchange {
	return structureAgreementExchange{
		StructureExchange: ex,
		place:             ex.PlaceOrderREST,
		canEnter: func(ctx context.Context) (bool, error) {
			if time.Since(trade.CreatedAt) >= 2*time.Minute {
				return false, nil
			}
			var allowed bool
			err := s.pool.QueryRow(ctx, `
				SELECT EXISTS(SELECT 1 FROM bots
				    WHERE id=$1 AND account_id=$2
				      AND ($3 OR (status='active' AND auto_mode))
				      AND strategy_config->>'bybit_stock_metals_account_id' = account_id::text
				      AND strategy_config @> '{"auto_agree_bybit_stock_metals":true,"activation_signals":[{"name":"structure-break-short"}]}')
			`, p.botID, p.accountID, p.manual).Scan(&allowed)
			return allowed, err
		},
		validateRetry: func(ctx context.Context) error {
			var raw []byte
			if err := s.pool.QueryRow(ctx, "SELECT strategy_config FROM bots WHERE id=$1 AND account_id=$2", p.botID, p.accountID).Scan(&raw); err != nil {
				return fmt.Errorf("повторный вход отменён: настройки бота недоступны: %w", err)
			}
			var cfg botCfgJSON
			if err := json.Unmarshal(raw, &cfg); err != nil {
				return err
			}
			sc, ok := cfg.structureSignal()
			if !ok {
				return errors.New("повторный вход отменён: сигнал изменился")
			}
			levels, _, found := s.structureSignalLevels(ctx, "bybit", trade.Symbol, sc)
			if !found || levels.SignalCandleTime != trade.Plan.SignalCandleAt.UnixMilli() || levels.StopPrice != trade.Plan.StopPrice {
				return errors.New("повторный вход отменён: сигнал или уровень стопа изменился")
			}
			mark, err := ex.GetMarkPrice(ctx, "linear", trade.Symbol)
			if err != nil {
				return fmt.Errorf("повторный вход отменён: рыночная цена недоступна: %w", err)
			}
			if _, err := trade.Plan.ConfirmFill(strategy.DirectionShort, mark, 1); err != nil {
				return fmt.Errorf("повторный вход отменён: %w", err)
			}
			return nil
		},
		sign: func(ctx context.Context) error {
			return s.signBotStockMetalsAgreement(ctx, p.botID, p.accountID, ex)
		},
	}
}

var errBotStockMetalsDisabled = errors.New("в настройках бота отключена торговля контрактами Bybit на акции и металлы")

func (s *Server) botStockMetalsAccess(ctx context.Context, botID, accountID string, ex trader.Exchange, sign bool) error {
	var allowed bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM bots
			WHERE id=$1 AND account_id=$2
			  AND strategy_config @> '{"auto_agree_bybit_stock_metals":true}'
			  AND strategy_config->>'bybit_stock_metals_account_id'=account_id::text
		)
	`, botID, accountID).Scan(&allowed)
	if err != nil {
		return fmt.Errorf("проверка разрешения на торговлю акциями и металлами: %w", err)
	}
	if !allowed {
		return errBotStockMetalsDisabled
	}
	if sign {
		return s.signBotStockMetalsAgreement(ctx, botID, accountID, ex)
	}
	return nil
}

func (s *Server) signBotStockMetalsAgreement(ctx context.Context, botID, accountID string, ex any) error {
	signer, ok := ex.(interface{ SignStockMetalsAgreement(context.Context) error })
	if !ok {
		return errors.New("аккаунт не поддерживает принятие соглашения через API")
	}
	now := time.Now()
	old, loaded := s.structureAgreementAttempts.LoadOrStore(accountID, now)
	if loaded && (now.Sub(old.(time.Time)) < 5*time.Minute ||
		!s.structureAgreementAttempts.CompareAndSwap(accountID, old, now)) {
		return errors.New("запрос на соглашение уже выполнялся за последние 5 минут")
	}
	if err := signer.SignStockMetalsAgreement(ctx); err != nil {
		var rejected *trader.BybitAPIError
		if errors.As(err, &rejected) && rejected.Code == 10005 {
			return errors.New("ключу не хватает прав. Владелец может принять соглашение в Bybit")
		}
		return err
	}
	s.logBotEvent(ctx, botID, "Принято соглашение Bybit для акций и металлов", "info", "strategy")
	return nil
}

func (s *Server) allowHedgeActivationByInstrument(ctx context.Context, botID, accountID, symbol string, cfg botCfgJSON, ex trader.Exchange) bool {
	if _, ok := ex.(*trader.BybitExchange); !ok || (cfg.Category != "" && cfg.Category != "linear") {
		return true
	}
	info, err := ex.GetInstrumentInfo(ctx, "linear", symbol)
	if err != nil {
		return false
	}
	return !trader.IsBybitStockMetals(info.SymbolType, info.BaseCoin) ||
		s.botStockMetalsAccess(ctx, botID, accountID, ex, false) == nil
}
