package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
)

type paperBotSettings struct {
	Name         string   `json:"name"`
	Whitelist    []string `json:"whitelist"`
	Blacklist    []string `json:"blacklist"`
	EntryPercent float64  `json:"entry_percent"`
	MovePercent  float64  `json:"move_percent"`
	MinTurnover  float64  `json:"min_turnover"`
}

func (s *Server) SavePaperBot(w http.ResponseWriter, r *http.Request) {
	var cfg paperBotSettings
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&cfg); err != nil {
		writeError(w, http.StatusBadRequest, "Проверь настройки AI-Bot")
		return
	}
	cfg.Name = strings.TrimSpace(cfg.Name)
	if cfg.Name == "" || utf8.RuneCountInString(cfg.Name) > 80 ||
		cfg.EntryPercent < 1 || cfg.EntryPercent > 50 ||
		cfg.MovePercent < 0 || cfg.MovePercent > 100 ||
		cfg.MinTurnover < 0 || cfg.MinTurnover > 1e12 ||
		len(cfg.Whitelist) > 300 || len(cfg.Blacklist) > 300 {
		writeError(w, http.StatusBadRequest, "Проверь название, фильтры и размер входа")
		return
	}
	for _, list := range [][]string{cfg.Whitelist, cfg.Blacklist} {
		for i, symbol := range list {
			symbol = strings.ToUpper(strings.TrimSpace(symbol))
			if symbol == "" || len(symbol) > 32 || strings.ContainsAny(symbol, "%_\\") {
				writeError(w, http.StatusBadRequest, "Некорректный фильтр монет")
				return
			}
			list[i] = symbol
		}
	}
	tag, err := s.pool.Exec(r.Context(), `
		UPDATE paper_accounts SET bot_name=$3, bot_settings=$4
		WHERE owner_id=$1 AND id::text=$2`,
		UserIDFromCtx(r.Context()), chi.URLParam(r, "id"), cfg.Name, cfg)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Не удалось сохранить AI-Bot")
		return
	}
	if tag.RowsAffected() == 0 {
		writeError(w, http.StatusNotFound, "Виртуальный аккаунт не найден")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
