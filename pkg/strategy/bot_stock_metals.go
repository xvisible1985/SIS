package strategy

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"sis/pkg/trader"
)

// Closing an explicitly indexed hedge leg reduces its exposure even when
// the existing order uses Bybit's positionIdx instead of reduceOnly.
func bybitPositionClosing(req trader.OrderRequest) bool {
	return req.ReduceOnly ||
		req.PositionIdx == 1 && strings.EqualFold(req.Side, "Sell") ||
		req.PositionIdx == 2 && strings.EqualFold(req.Side, "Buy")
}

func (sr *StrategyRunner) stockMetalsAccess(ctx context.Context, ex trader.Exchange, category, symbol string) (func(bool) error, error) {
	botID := sr.strategy.BotID
	runner := sr.runner
	if category != "linear" || runner.exchangeName != "bybit" || botID == nil ||
		runner.engine == nil || runner.engine.BotStockMetalsAccess == nil {
		return nil, nil
	}
	info, err := ex.GetInstrumentInfo(ctx, category, symbol)
	if err != nil {
		return nil, fmt.Errorf("проверка типа контракта Bybit: %w", err)
	}
	if !trader.IsBybitStockMetals(info.SymbolType, info.BaseCoin) {
		return nil, nil
	}
	access := func(sign bool) error {
		return runner.engine.BotStockMetalsAccess(ctx, *botID, runner.accountID, ex, sign)
	}
	return access, access(false)
}

func (sr *StrategyRunner) placeOrder(ctx context.Context, req trader.OrderRequest) (trader.OrderResult, error) {
	ex := sr.runner.Exchange()
	if bybitPositionClosing(req) {
		return ex.PlaceOrder(ctx, req)
	}
	access, err := sr.stockMetalsAccess(ctx, ex, req.Category, req.Symbol)
	if err != nil {
		return trader.OrderResult{}, err
	}
	result, err := ex.PlaceOrder(ctx, req)
	if access == nil || !bybitStockAgreementError(err) {
		return result, err
	}
	if err := authorizeStockMetalsRetry(access); err != nil {
		return result, err
	}
	return ex.PlaceOrder(ctx, req)
}

// Grid batches contain entry orders for the strategy's single symbol.
func (sr *StrategyRunner) placeOpeningBatch(ctx context.Context, req trader.BatchPlaceRequest) ([]trader.BatchPlaceResult, error) {
	ex := sr.runner.Exchange()
	access, err := sr.stockMetalsAccess(ctx, ex, req.Category, sr.strategy.Symbol)
	if err != nil {
		return nil, err
	}
	results, err := ex.PlaceOrderBatch(ctx, req)
	if access == nil {
		return results, err
	}
	if bybitStockAgreementError(err) {
		if err := authorizeStockMetalsRetry(access); err != nil {
			return nil, err
		}
		return ex.PlaceOrderBatch(ctx, req)
	}
	if err != nil || len(results) != len(req.Request) {
		return results, err
	}
	retry := trader.BatchPlaceRequest{Category: req.Category}
	var rejected []int
	for i, result := range results {
		if trader.BybitStockMetalsAgreementRequired(result.Code) {
			rejected = append(rejected, i)
			retry.Request = append(retry.Request, req.Request[i])
		}
	}
	if len(rejected) == 0 {
		return results, nil
	}
	retryErr := authorizeStockMetalsRetry(access)
	if retryErr == nil {
		var retried []trader.BatchPlaceResult
		retried, retryErr = ex.PlaceOrderBatch(ctx, retry)
		if retryErr == nil && len(retried) == len(rejected) {
			for j, i := range rejected {
				results[i] = retried[j]
			}
			return results, nil
		}
	}
	if retryErr != nil {
		for _, i := range rejected {
			results[i].Msg = retryErr.Error()
		}
	}
	return results, nil
}

func bybitStockAgreementError(err error) bool {
	var rejection *trader.BybitAPIError
	return errors.As(err, &rejection) && trader.BybitStockMetalsAgreementRequired(rejection.Code)
}

func authorizeStockMetalsRetry(access func(bool) error) error {
	if err := access(true); err != nil {
		return err
	}
	return access(false)
}
