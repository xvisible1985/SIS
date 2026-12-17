package trader

import "testing"

func TestBybitStockMetalsAgreementFamily(t *testing.T) {
	for _, tc := range []struct {
		kind, base string
		want       bool
	}{
		{"ETF", "NVD", true}, {"stock", "VRTXSTOCK", true},
		{"commodity", "XAU", true}, {"commodity", "XAG", true},
		{"commodity", "CL", false}, {"", "BTC", false},
	} {
		info := PubInstrumentInfo{SymbolType: tc.kind, BaseCoin: tc.base}
		if got := info.RequiresBybitStockMetalsAgreement(); got != tc.want {
			t.Fatalf("%s/%s: got %v, want %v", tc.kind, tc.base, got, tc.want)
		}
	}
}
