//go:build integration

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStructureBotPersistsIndependentTimeframesAndGatesTrading(t *testing.T) {
	s := newTestServer(t)
	owner := createAdminTestUser(t, s, "structure-bot-tf@example.com", "pass1234", false)
	t.Cleanup(func() { s.pool.Exec(context.Background(), "DELETE FROM users WHERE id=$1", owner) })

	for _, timeframe := range []string{"60", "240"} {
		body := fmt.Sprintf(`{"name":"Structure %s","strategyConfig":{"bot_kind":"signal","direction":"short","activation_signals":[{"name":"structure-break-short","params":{"tf":"%s"}}]}}`, timeframe, timeframe)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/bots", bytes.NewBufferString(body))
		s.CreateBot(rec, withUserID(req, owner))
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s: %d %s", timeframe, rec.Code, rec.Body.String())
		}
		var response struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || response.ID == "" {
			t.Fatalf("read bot ID: %v, %s", err, rec.Body.String())
		}
		var savedTF string
		err := s.pool.QueryRow(context.Background(),
			`SELECT strategy_config #>> '{activation_signals,0,params,tf}' FROM bots WHERE id=$1 AND owner_id=$2`,
			response.ID, owner).Scan(&savedTF)
		if err != nil || savedTF != timeframe {
			t.Fatalf("persisted tf = %q, want %q (err=%v)", savedTF, timeframe, err)
		}
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/bots/"+response.ID+"/start", nil)
		req = addChiParams(withUserID(req, owner), map[string]string{"id": response.ID})
		s.StartBot(rec, req)
		if rec.Code != http.StatusConflict {
			t.Fatalf("start temporarily unavailable: %d %s", rec.Code, rec.Body.String())
		}
	}
}
