package main

import (
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"unicode/utf8"
)

type paperAccount struct {
	BotName        *string          `json:"bot_name"`
	BotSettings    paperBotSettings `json:"bot_settings"`
	BotEnabled     bool             `json:"bot_enabled"`
	BotState       paperBotState    `json:"bot_state"`
	ID             string           `json:"id"`
	Label          string           `json:"label"`
	Exchange       string           `json:"exchange"`
	InitialBalance float64          `json:"initial_balance"`
}

func (s *Server) ListPaperAccounts(w http.ResponseWriter, r *http.Request) {
	rows, err := s.pool.Query(r.Context(), `
		SELECT id, label, exchange, initial_balance, bot_enabled, bot_state, bot_name, bot_settings FROM paper_accounts
		WHERE owner_id=$1 ORDER BY created_at DESC, id`, UserIDFromCtx(r.Context()))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Виртуальные аккаунты временно недоступны")
		return
	}
	defer rows.Close()
	accounts := []paperAccount{}
	for rows.Next() {
		var account paperAccount
		if err := rows.Scan(&account.ID, &account.Label, &account.Exchange, &account.InitialBalance, &account.BotEnabled, &account.BotState, &account.BotName, &account.BotSettings); err != nil {
			writeError(w, http.StatusServiceUnavailable, "Виртуальные аккаунты временно недоступны")
			return
		}
		accounts = append(accounts, account)
	}
	if rows.Err() != nil {
		writeError(w, http.StatusServiceUnavailable, "Виртуальные аккаунты временно недоступны")
		return
	}
	writeJSON(w, http.StatusOK, accounts)
}

func (s *Server) CreatePaperAccount(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Label          string  `json:"label"`
		Exchange       string  `json:"exchange"`
		InitialBalance float64 `json:"initial_balance"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "Проверь настройки виртуального аккаунта")
		return
	}
	input.Label = strings.TrimSpace(input.Label)
	if input.Label == "" || utf8.RuneCountInString(input.Label) > 80 ||
		(input.Exchange != "bybit" && input.Exchange != "binance") ||
		input.InitialBalance < 1 || input.InitialBalance > 100000000 {
		writeError(w, http.StatusBadRequest, "Укажи название, биржу и депозит от 1 до 100 000 000 USDT")
		return
	}
	account := paperAccount{Label: input.Label, Exchange: input.Exchange, InitialBalance: math.Round(input.InitialBalance*100) / 100}
	err := s.pool.QueryRow(r.Context(), `
		INSERT INTO paper_accounts (owner_id, label, exchange, initial_balance)
		VALUES ($1, $2, $3, $4) RETURNING id`,
		UserIDFromCtx(r.Context()), account.Label, account.Exchange, account.InitialBalance).Scan(&account.ID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Не удалось создать виртуальный аккаунт")
		return
	}
	writeJSON(w, http.StatusCreated, account)
}
