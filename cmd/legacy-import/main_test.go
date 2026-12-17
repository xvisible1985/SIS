package main

import (
	"strings"
	"testing"
)

func TestMergeLiveSnapshotAddsReconciledPositionsWithoutTouchingSecrets(t *testing.T) {
	raw := `{"account":{"api_key":"never-print","api_secret":"also-secret"},"positions":[],"open_orders":[]}`
	positions := `[{"symbol":"AVAXUSDT","side":"Buy","size":"12.7","entry_price":"8.21","position_idx":1}]`
	got, err := mergeLiveSnapshot([]byte(raw), positions, `[]`)
	if err != nil {
		t.Fatalf("mergeLiveSnapshot: %v", err)
	}
	if strings.Contains(string(got), "never-print") == false || strings.Contains(string(got), "also-secret") == false {
		t.Fatal("internal snapshot unexpectedly lost source credentials before import processing")
	}
	if !strings.Contains(string(got), `"position_idx":1`) {
		t.Fatalf("merged snapshot missing live position: %s", got)
	}
}

func TestMergeLiveSnapshotRejectsInvalidExchangeResponse(t *testing.T) {
	if _, err := mergeLiveSnapshot([]byte(`{"positions":[],"open_orders":[]}`), `{"error":true}`, `[]`); err == nil {
		t.Fatal("mergeLiveSnapshot accepted an invalid positions payload")
	}
}
