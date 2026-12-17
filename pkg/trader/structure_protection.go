package trader

import (
	"context"
	"fmt"
	"math"
	"strconv"
)

// SetStructureProtection applies full-position market exits for a Bybit linear
// position. An omitted leg is preserved; zero prices never reach the exchange.
func (e *BybitExchange) SetStructureProtection(ctx context.Context, symbol string, positionIdx int, stopLoss, takeProfit string) error {
	if symbol == "" || positionIdx < 0 || positionIdx > 2 {
		return fmt.Errorf("bybit: invalid symbol or position index for structure protection")
	}
	if stopLoss == "" && takeProfit == "" {
		return fmt.Errorf("bybit: structure protection requires a stop or take-profit price")
	}
	for _, price := range []string{stopLoss, takeProfit} {
		if price == "" {
			continue
		}
		value, err := strconv.ParseFloat(price, 64)
		if err != nil || !(value > 0) || math.IsInf(value, 0) {
			return fmt.Errorf("bybit: structure protection requires positive finite stop and take-profit prices")
		}
	}
	payload := map[string]any{
		"category": "linear", "symbol": symbol, "positionIdx": positionIdx,
		"tpslMode": "Full",
	}
	if stopLoss != "" {
		payload["stopLoss"] = stopLoss
		payload["slTriggerBy"] = "MarkPrice"
		payload["slOrderType"] = "Market"
	}
	if takeProfit != "" {
		payload["takeProfit"] = takeProfit
		payload["tpTriggerBy"] = "MarkPrice"
		payload["tpOrderType"] = "Market"
	}
	data, err := doSignedPOST(ctx, e.creds, "/v5/position/trading-stop", payload)
	if err != nil {
		return err
	}
	return checkRetCode(data)
}

// FetchPositionBySymbol fetches Bybit positions for one symbol and category,
// including the position-level stop-loss and take-profit prices.
func (e *BybitExchange) FetchPositionBySymbol(ctx context.Context, category, symbol string) ([]Position, error) {
	return FetchPositionBySymbol(ctx, e.creds, category, symbol)
}
