package main

import (
	"testing"

	"sis/pkg/trader"
)

func TestStructureQuantityUsesPositionNotionalWithoutBumpingToMinimum(t *testing.T) {
	info := trader.PubInstrumentInfo{QtyStep: 0.1, MinQty: 0.2, MinNotionalValue: 5}
	for _, tc := range []struct {
		budget, mark, stop float64
		want               string
	}{
		{19, 30, 33, "0.6"},
		{1, 30, 33, ""},
		{20, 33, 33, ""},
	} {
		qty, _, err := structureQuantity(tc.budget, tc.mark, tc.stop, info)
		if qty != tc.want || ((err != nil) != (tc.want == "")) {
			t.Errorf("%v %v %v: qty=%q err=%v, want %q", tc.budget, tc.mark, tc.stop, qty, err, tc.want)
		}
	}
}
