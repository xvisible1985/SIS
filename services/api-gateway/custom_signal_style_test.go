package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCreateCustomSignalRejectsInvalidCardStyle(t *testing.T) {
	server := &Server{}
	req := httptest.NewRequest(http.MethodPost, "/custom-signals", strings.NewReader(
		`{"name":"RSI combo","badge":"RSI","card_style":"unknown","components":[{"signal_id":"rsi-os"},{"signal_id":"vol-spike"}]}`,
	))
	rec := httptest.NewRecorder()
	server.CreateCustomSignal(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "card_style") {
		t.Fatalf("got %d: %s; want 400 for card_style", rec.Code, rec.Body.String())
	}
}
