package trader

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"time"
)

// FetchBybitCloseReason looks up the exact closing order. Unknown order types
// remain unclassified. No price-based inference is used.
func FetchBybitCloseReason(ctx context.Context, creds Credentials, category, symbol, orderID string, closedAt time.Time) (string, error) {
	if symbol == "" || orderID == "" || category == "" {
		return "", fmt.Errorf("missing order identity")
	}
	if closedAt.IsZero() {
		return "", fmt.Errorf("missing close time")
	}
	end := closedAt.Add(time.Hour)
	if end.After(time.Now()) {
		end = time.Now()
	}
	query := url.Values{"category": {category}, "symbol": {symbol}, "orderId": {orderID},
		"startTime": {strconv.FormatInt(closedAt.Add(-time.Hour).UnixMilli(), 10)},
		"endTime":   {strconv.FormatInt(end.UnixMilli(), 10)}}.Encode()
	data, err := doSignedGET(ctx, creds, "/v5/order/history", query)
	if err != nil {
		return "", err
	}
	reason, err := parseBybitCloseReason(data, symbol, orderID)
	if err != nil || reason != "" {
		return reason, err
	}
	// A conditional order may have been created days before it executed.
	// Execution history is indexed by execution time and carries the same type.
	data, err = doSignedGET(ctx, creds, "/v5/execution/list", query)
	if err != nil {
		return "", err
	}
	return parseBybitCloseReason(data, symbol, orderID)
}

func parseBybitCloseReason(data []byte, symbol, orderID string) (string, error) {
	if err := checkRetCode(data); err != nil {
		return "", err
	}
	var response struct {
		Result struct {
			List []struct {
				OrderID       string `json:"orderId"`
				Symbol        string `json:"symbol"`
				StopOrderType string `json:"stopOrderType"`
				CreateType    string `json:"createType"`
				Status        string `json:"orderStatus"`
			} `json:"list"`
		} `json:"result"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return "", err
	}
	for _, order := range response.Result.List {
		if order.OrderID != orderID || order.Symbol != symbol {
			continue
		}
		if order.Status != "" && order.Status != "Filled" && order.Status != "PartiallyFilledCanceled" {
			return "", nil
		}
		switch order.StopOrderType {
		case "TakeProfit":
			return "tp", nil
		case "StopLoss":
			return "sl", nil
		}
		switch order.CreateType {
		case "CreateByTakeProfit":
			return "tp", nil
		case "CreateByStopLoss":
			return "sl", nil
		}
	}
	return "", nil
}
