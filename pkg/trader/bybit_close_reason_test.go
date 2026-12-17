package trader

import "testing"

func TestParseBybitCloseReason(t *testing.T) {
	for _, tc := range []struct {
		name, body, want string
		wantErr          bool
	}{
		{"take profit", `{"retCode":0,"result":{"list":[{"orderId":"close","symbol":"ACHUSDT","stopOrderType":"TakeProfit"}]}}`, "tp", false},
		{"stop loss", `{"retCode":0,"result":{"list":[{"orderId":"close","symbol":"ACHUSDT","stopOrderType":"StopLoss"}]}}`, "sl", false},
		{"create type", `{"retCode":0,"result":{"list":[{"orderId":"close","symbol":"ACHUSDT","createType":"CreateByTakeProfit"}]}}`, "tp", false},
		{"manual", `{"retCode":0,"result":{"list":[{"orderId":"close","symbol":"ACHUSDT","createType":"CreateByUser"}]}}`, "", false},
		{"wrong order", `{"retCode":0,"result":{"list":[{"orderId":"other","symbol":"ACHUSDT","stopOrderType":"TakeProfit"}]}}`, "", false},
		{"exchange error", `{"retCode":10002,"result":{"list":[]}}`, "", true},
		{"invalid json", `{`, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseBybitCloseReason([]byte(tc.body), "ACHUSDT", "close")
			if (err != nil) != tc.wantErr || got != tc.want {
				t.Fatalf("got %q, %v; want %q, error=%t", got, err, tc.want, tc.wantErr)
			}
		})
	}
}
