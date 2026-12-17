package trader

import (
	"context"
	"strings"
)

// Bybit shares the categoryV2=1 agreement across stock perpetuals and metals.
func (i PubInstrumentInfo) RequiresBybitStockMetalsAgreement() bool {
	return IsBybitStockMetals(i.SymbolType, i.BaseCoin)
}

func IsBybitStockMetals(symbolType, baseCoin string) bool {
	switch strings.ToLower(symbolType) {
	case "stock", "etf":
		return true
	case "commodity":
		return baseCoin == "XAU" || baseCoin == "XAG"
	default:
		return false
	}
}

func BybitStockMetalsAgreementRequired(code int) bool {
	return code == 110126 || code == 110123
}

// SignStockMetalsAgreement is called only by an explicitly opted-in bot.
func (e *BybitExchange) SignStockMetalsAgreement(ctx context.Context) error {
	data, err := doSignedPOST(ctx, e.creds, "/v5/user/agreement", map[string]any{"agree": true, "categoryV2": 1})
	if err != nil {
		return err
	}
	return checkRetCode(data)
}
