package main

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

func (s *Server) GetPaperBotEvents(w http.ResponseWriter, r *http.Request) {
	var data []byte
	err := s.pool.QueryRow(r.Context(), `
		SELECT COALESCE((SELECT jsonb_agg(to_jsonb(event) ORDER BY event.id DESC) FROM (
			SELECT id,created_at,kind,message,symbol,candle_open_time
			FROM paper_bot_events WHERE account_id=a.id ORDER BY id DESC LIMIT 100
		) event),'[]'::jsonb)
		FROM paper_accounts a WHERE a.id::text=$1 AND a.owner_id=$2`,
		chi.URLParam(r, "id"), UserIDFromCtx(r.Context())).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "Виртуальный аккаунт не найден")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Лог AI-Bot временно недоступен")
		return
	}
	writeJSON(w, http.StatusOK, json.RawMessage(data))
}
