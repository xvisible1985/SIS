//go:build integration

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func createTestCustomSignal(t *testing.T, s *Server, userID, name string, cardStyle ...string) string {
	t.Helper()
	payload := map[string]any{
		"name":  name,
		"badge": "TEST",
		"components": []map[string]any{
			{"signal_id": "rsi-os", "params": map[string]any{"period": 14, "threshold": 30, "kind": "cross"}},
			{"signal_id": "macd-x", "params": map[string]any{"fast": 12, "slow": 26, "signal": 9, "dir": "up"}},
		},
	}
	if len(cardStyle) > 0 {
		payload["card_style"] = cardStyle[0]
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/custom-signals", bytes.NewReader(body))
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.CreateCustomSignal(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("CreateCustomSignal: got %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	t.Cleanup(func() { s.pool.Exec(context.Background(), "DELETE FROM custom_signals WHERE id=$1", out.ID) })
	return out.ID
}

// TestCreateCustomSignal_RejectsFewerThanTwoComponents pins that a "combo" of a single
// signal is rejected — the whole point of custom_signals is combining more than one.
func TestCreateCustomSignal_RejectsFewerThanTwoComponents(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "cs_one1")

	body, _ := json.Marshal(map[string]any{
		"name":       "Just RSI",
		"badge":      "TEST",
		"components": []map[string]any{{"signal_id": "rsi-os", "params": map[string]any{}}},
	})
	req := httptest.NewRequest(http.MethodPost, "/custom-signals", bytes.NewReader(body))
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.CreateCustomSignal(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400: %s", rec.Code, rec.Body.String())
	}
}

// TestCreateCustomSignal_RejectsUncomputableComponent mirrors
// TestCreateWebhook_RejectsNonComputableCatalogSignal for combo legs — a component id that
// isn't a real pkg/signal registry entry must fail at combo-creation time, not silently
// save and only break later when something tries to subscribe to it.
func TestCreateCustomSignal_RejectsUncomputableComponent(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "cs_bad1")

	body, _ := json.Marshal(map[string]any{
		"name":  "Bad combo",
		"badge": "TEST",
		"components": []map[string]any{
			{"signal_id": "rsi-os", "params": map[string]any{}},
			{"signal_id": "not-a-real-signal", "params": map[string]any{}},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/custom-signals", bytes.NewReader(body))
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.CreateCustomSignal(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400: %s", rec.Code, rec.Body.String())
	}
}

// TestCreateCustomSignal_SavesAndListsComponents: the round trip a saved combo must
// survive — components come back in the order they were saved, with their own params, and
// resolved names (not bare ids) via the signal_types join.
func TestCreateCustomSignal_SavesAndListsComponents(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "cs_list1")
	csID := createTestCustomSignal(t, s, userID, "RSI + MACD combo", "accent")
	standardID := createTestCustomSignal(t, s, userID, "Default card")

	req := httptest.NewRequest(http.MethodGet, "/custom-signals", nil)
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.ListCustomSignals(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("ListCustomSignals: got %d: %s", rec.Code, rec.Body.String())
	}
	var list []customSignalRow
	if err := json.NewDecoder(rec.Body).Decode(&list); err != nil {
		t.Fatalf("decode: %v", err)
	}
	var found *customSignalRow
	var defaultStyle string
	for i := range list {
		if list[i].ID == csID {
			found = &list[i]
		}
		if list[i].ID == standardID {
			defaultStyle = list[i].CardStyle
		}
	}
	if found == nil {
		t.Fatalf("created custom signal %s not found in list: %+v", csID, list)
	}
	if found.Name != "RSI + MACD combo" {
		t.Errorf("Name = %q, want %q", found.Name, "RSI + MACD combo")
	}
	if found.CardStyle != "accent" || defaultStyle != "standard" {
		t.Errorf("accent card style = %q, default = %q; want accent/standard", found.CardStyle, defaultStyle)
	}
	if len(found.Components) != 2 {
		t.Fatalf("len(Components) = %d, want 2", len(found.Components))
	}
	if found.Components[0].SignalID != "rsi-os" || found.Components[1].SignalID != "macd-x" {
		t.Errorf("component order/ids wrong: %+v", found.Components)
	}
	if found.Components[0].SignalName == "" || found.Components[0].SignalName == "rsi-os" {
		t.Errorf("expected a resolved signal_types name for rsi-os, got %q", found.Components[0].SignalName)
	}
}

// TestCreateWebhook_RejectsBothOrNeitherSignalSource pins the webhooks_signal_source_xor
// invariant at the API layer, not just the DB constraint.
func TestCreateWebhook_RejectsBothOrNeitherSignalSource(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "wh_xor1")
	csID := createTestCustomSignal(t, s, userID, "combo for xor test")

	cases := []map[string]any{
		{"symbol": "BTCUSDT"}, // neither
		{"catalog_signal_id": "rsi-os", "custom_signal_id": csID, "symbol": "BTCUSDT"}, // both
	}
	for _, body := range cases {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/webhooks", bytes.NewReader(raw))
		req = withUserID(req, userID)
		rec := httptest.NewRecorder()
		s.CreateWebhook(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("body=%v: got %d, want 400: %s", body, rec.Code, rec.Body.String())
		}
	}
}

// TestCreateWebhook_WithCustomSignalID_SubscribesAndResolvesName: a webhook built on a
// saved combo must come back with custom_signal_id set, catalog_signal_id nil, and its
// display name resolved from custom_signals (not empty/id).
func TestCreateWebhook_WithCustomSignalID_SubscribesAndResolvesName(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "wh_combo1")
	csID := createTestCustomSignal(t, s, userID, "My RSI+MACD alert signal")

	body, _ := json.Marshal(map[string]any{
		"custom_signal_id": csID,
		"symbol":           "BTCUSDT",
		"timeframe":        "15m",
	})
	req := httptest.NewRequest(http.MethodPost, "/webhooks", bytes.NewReader(body))
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.CreateWebhook(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("CreateWebhook: got %d: %s", rec.Code, rec.Body.String())
	}
	var row webhookRow
	if err := json.NewDecoder(rec.Body).Decode(&row); err != nil {
		t.Fatalf("decode: %v", err)
	}
	t.Cleanup(func() {
		s.signalEngine.Unsubscribe(row.ID)
		s.pool.Exec(context.Background(), "DELETE FROM webhooks WHERE id=$1", row.ID)
	})
	if row.CustomSignalID == nil || *row.CustomSignalID != csID {
		t.Errorf("CustomSignalID = %v, want %s", row.CustomSignalID, csID)
	}
	if row.CatalogSignalID != nil {
		t.Errorf("CatalogSignalID = %v, want nil", row.CatalogSignalID)
	}
	if row.CatalogSignalName != "My RSI+MACD alert signal" {
		t.Errorf("CatalogSignalName = %q, want the custom signal's own name", row.CatalogSignalName)
	}
}

// A saved signal cannot be removed while a webhook still uses it.
func TestDeleteCustomSignal_BlocksWhenWebhookUsesSignal(t *testing.T) {
	s := newTestServer(t)
	userID := createWHUser(t, s, "wh_cascade1")
	csID := createTestCustomSignal(t, s, userID, "combo to delete")

	body, _ := json.Marshal(map[string]any{
		"custom_signal_id": csID, "symbol": "ETHUSDT", "timeframe": "1h",
	})
	req := httptest.NewRequest(http.MethodPost, "/webhooks", bytes.NewReader(body))
	req = withUserID(req, userID)
	rec := httptest.NewRecorder()
	s.CreateWebhook(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("CreateWebhook: got %d: %s", rec.Code, rec.Body.String())
	}
	var row webhookRow
	json.NewDecoder(rec.Body).Decode(&row)

	delReq := httptest.NewRequest(http.MethodDelete, "/custom-signals/"+csID, nil)
	delReq = withUserID(delReq, userID)
	delReq = withChiParams(delReq, map[string]string{"id": csID})
	delRec := httptest.NewRecorder()
	s.DeleteCustomSignal(delRec, delReq)
	if delRec.Code != http.StatusConflict {
		t.Fatalf("DeleteCustomSignal: got %d: %s", delRec.Code, delRec.Body.String())
	}

	var exists bool
	s.pool.QueryRow(context.Background(), "SELECT EXISTS(SELECT 1 FROM webhooks WHERE id=$1)", row.ID).Scan(&exists)
	if !exists {
		t.Error("webhook was deleted despite the protected reference")
	}
}

// TestSignalComboPreview_RequiresAtLeastTwoComponents mirrors the same rule at the
// preview endpoint — previewing a single signal already has /signals/chart-history.
func TestSignalComboPreview_RequiresAtLeastTwoComponents(t *testing.T) {
	s := newTestServer(t)
	body, _ := json.Marshal(map[string]any{
		"symbol": "BTCUSDT", "interval": "1h",
		"components": []map[string]any{{"signal_id": "rsi-os", "params": map[string]any{}}},
	})
	req := httptest.NewRequest(http.MethodPost, "/signals/combo-preview", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	s.SignalComboPreview(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400: %s", rec.Code, rec.Body.String())
	}
}

// TestSignalComboPreview_RejectsUncomputableComponent: same computability guard as create,
// applied before any Bybit call is made.
func TestSignalComboPreview_RejectsUncomputableComponent(t *testing.T) {
	s := newTestServer(t)
	body, _ := json.Marshal(map[string]any{
		"symbol": "BTCUSDT", "interval": "1h",
		"components": []map[string]any{
			{"signal_id": "rsi-os", "params": map[string]any{}},
			{"signal_id": "not-a-real-signal", "params": map[string]any{}},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/signals/combo-preview", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	s.SignalComboPreview(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400: %s", rec.Code, rec.Body.String())
	}
}

func TestCustomSignalPinIsPrivateAndDeleteHidesIt(t *testing.T) {
	s := newTestServer(t)
	owner := createWHUser(t, s, "pool_owner")
	other := createWHUser(t, s, "pool_other")
	id := createTestCustomSignal(t, s, owner, "Pinned combo")

	mutate := func(user, method, body string) *httptest.ResponseRecorder {
		path := "/custom-signals/" + id
		if method == http.MethodPatch {
			path += "/pin"
		}
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req = withChiParams(withUserID(req, user), map[string]string{"id": id})
		rec := httptest.NewRecorder()
		if method == http.MethodPatch {
			s.SetCustomSignalPinned(rec, req)
		} else {
			s.DeleteCustomSignal(rec, req)
		}
		return rec
	}
	list := func(user string) []customSignalRow {
		t.Helper()
		rec := httptest.NewRecorder()
		s.ListCustomSignals(rec, withUserID(httptest.NewRequest(http.MethodGet, "/custom-signals", nil), user))
		var results []customSignalRow
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &results) != nil {
			t.Fatalf("list custom signals: %d %s", rec.Code, rec.Body.String())
		}
		return results
	}
	if rec := mutate(other, http.MethodPatch, `{"pinned":true}`); rec.Code != http.StatusNotFound {
		t.Fatalf("another user pinned the signal: %d %s", rec.Code, rec.Body.String())
	}
	if rec := mutate(other, http.MethodDelete, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("another user deleted the signal: %d %s", rec.Code, rec.Body.String())
	}
	for range 2 {
		if rec := mutate(owner, http.MethodPatch, `{"pinned":true}`); rec.Code != http.StatusNoContent {
			t.Fatalf("pin: %d %s", rec.Code, rec.Body.String())
		}
	}
	if rows := list(owner); len(rows) != 1 || rows[0].ID != id || !rows[0].Pinned {
		t.Fatalf("owner list after pin: %+v", rows)
	}
	if rows := list(other); len(rows) != 0 {
		t.Fatalf("other user sees private signal: %+v", rows)
	}
	if rec := mutate(owner, http.MethodPatch, `{"pinned":false}`); rec.Code != http.StatusNoContent {
		t.Fatalf("unpin: %d %s", rec.Code, rec.Body.String())
	}
	if rows := list(owner); len(rows) != 1 || rows[0].Pinned {
		t.Fatalf("removing from the pool should keep the signal: %+v", rows)
	}
	if rec := mutate(owner, http.MethodDelete, ""); rec.Code != http.StatusNoContent {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
	if rows := list(owner); len(rows) != 0 {
		t.Fatalf("deleted signal still listed: %+v", rows)
	}
	if rec := mutate(owner, http.MethodPatch, `{"pinned":true}`); rec.Code != http.StatusNotFound {
		t.Fatalf("pinning deleted signal: %d %s", rec.Code, rec.Body.String())
	}
	body, _ := json.Marshal(map[string]string{"custom_signal_id": id, "symbol": "ETHUSDT", "timeframe": "1h"})
	rec := httptest.NewRecorder()
	s.CreateWebhook(rec, withUserID(httptest.NewRequest(http.MethodPost, "/webhooks", bytes.NewReader(body)), owner))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("new webhook referencing deleted signal: %d %s", rec.Code, rec.Body.String())
	}
}

func TestDeleteCustomSignal_BlocksBotAndStrategyDependencies(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	owner := createWHUser(t, s, "pool_trading")
	id := createTestCustomSignal(t, s, owner, "Trading combo")
	_, err := s.pool.Exec(ctx, `
		INSERT INTO bots (owner_id,name,strategy_config)
		VALUES ($1,'Combo bot',jsonb_build_object('activation_signals',jsonb_build_array(jsonb_build_object('custom_signal_id',$2::text))))`,
		owner, id)
	if err != nil {
		t.Fatal(err)
	}
	var accountID string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO exchange_accounts (owner_id, exchange, label, api_key_enc, secret_enc)
		VALUES ($1, 'bybit', 'Test account', '', '') RETURNING id`, owner).Scan(&accountID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO strategies (owner_id,account_id,symbol,sl_signal_configs)
		VALUES ($1,$2,'ETHUSDT',jsonb_build_array(jsonb_build_object('custom_signal_id',$3::text)))`, owner, accountID, id)
	if err != nil {
		t.Fatal(err)
	}
	req := withChiParams(withUserID(httptest.NewRequest(http.MethodDelete, "/custom-signals/"+id, nil), owner),
		map[string]string{"id": id})
	rec := httptest.NewRecorder()
	s.DeleteCustomSignal(rec, req)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "боты, стратегии") {
		t.Fatalf("delete used signal: %d %s", rec.Code, rec.Body.String())
	}
}
