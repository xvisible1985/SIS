package legacyimport

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"sis/pkg/crypto"
)

type ApplyResult struct {
	AlreadyApplied bool
	AccountID      string
	MainID         string
	HedgeID        string
	Orders         int
	Matches        int
}

type rollbackBackup struct {
	Version       int     `json:"version"`
	Email         string  `json:"email"`
	OwnerID       string  `json:"owner_id"`
	PriorUsername *string `json:"prior_username"`
	PriorPassword string  `json:"prior_password_hash"`
	AccountID     string  `json:"account_id"`
	MainID        string  `json:"main_strategy_id"`
	HedgeID       string  `json:"hedge_strategy_id"`
}

func Apply(ctx context.Context, pool *pgxpool.Pool, plan Plan, encryptionKey, backupPath string) (ApplyResult, error) {
	if pool == nil {
		return ApplyResult{}, fmt.Errorf("database pool is required")
	}
	if plan.OrderTotal != 1376 || plan.MatchTotal != 252 {
		return ApplyResult{}, fmt.Errorf("source snapshot counts differ from the approved pilot report")
	}
	if backupPath == "" {
		return ApplyResult{}, fmt.Errorf("backup path is required")
	}
	apiKeyEnc, err := crypto.Encrypt(plan.account.APIKey, encryptionKey)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("encrypt source API key: invalid encryption configuration")
	}
	secretEnc, err := crypto.Encrypt(plan.account.APISecret, encryptionKey)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("encrypt source API secret: invalid encryption configuration")
	}

	accountID := stableUUID("legacy-bybit-account-299")
	mainID := stableUUID("legacy-strategy-299-13193")
	hedgeID := stableUUID("legacy-strategy-299-13192")
	tx, err := pool.Begin(ctx)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("begin migration transaction: %w", err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	var ownerID, priorPassword string
	var priorUsername *string
	if err := tx.QueryRow(ctx, `SELECT id, username, password_hash FROM users WHERE lower(email)=lower($1) FOR UPDATE`, plan.user.Email).Scan(&ownerID, &priorUsername, &priorPassword); err != nil {
		return ApplyResult{}, fmt.Errorf("target SIS user was not found")
	}
	if priorUsername != nil && *priorUsername != "" && *priorUsername != plan.user.Username {
		return ApplyResult{}, fmt.Errorf("target SIS username conflicts with the approved legacy username")
	}

	var existingAccountID string
	var existingAPIEnc, existingSecretEnc string
	err = tx.QueryRow(ctx, `SELECT id, api_key_enc, secret_enc FROM exchange_accounts WHERE owner_id=$1 AND exchange='bybit' AND label='Bybit' FOR UPDATE`, ownerID).Scan(&existingAccountID, &existingAPIEnc, &existingSecretEnc)
	if err == nil {
		if existingAccountID != accountID {
			return ApplyResult{}, fmt.Errorf("a different SIS account already uses the Bybit label")
		}
		oldAPI, e1 := crypto.Decrypt(existingAPIEnc, encryptionKey)
		oldSecret, e2 := crypto.Decrypt(existingSecretEnc, encryptionKey)
		if e1 != nil || e2 != nil || oldAPI != plan.account.APIKey || oldSecret != plan.account.APISecret {
			return ApplyResult{}, fmt.Errorf("deterministic SIS account credentials do not match the legacy source")
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return ApplyResult{}, fmt.Errorf("check target Bybit account: %w", err)
	}

	var priorMain, priorHedge bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM strategies WHERE id=$1), EXISTS(SELECT 1 FROM strategies WHERE id=$2)`, mainID, hedgeID).Scan(&priorMain, &priorHedge); err != nil {
		return ApplyResult{}, fmt.Errorf("check pilot strategy IDs: %w", err)
	}
	if priorMain && priorHedge {
		var orderCount, matchCount int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE 'LEGACY-299-%'`, accountID).Scan(&orderCount); err != nil {
			return ApplyResult{}, err
		}
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE 'LEGACY-MATCH-299-%'`, accountID).Scan(&matchCount); err != nil {
			return ApplyResult{}, err
		}
		if orderCount != plan.OrderTotal || matchCount != plan.MatchTotal {
			return ApplyResult{}, fmt.Errorf("existing pilot is incomplete; refusing to re-run over partial or changed data")
		}
		return ApplyResult{AlreadyApplied: true, AccountID: accountID, MainID: mainID, HedgeID: hedgeID, Orders: orderCount, Matches: matchCount}, nil
	}
	if priorMain || priorHedge {
		return ApplyResult{}, fmt.Errorf("only one pilot strategy exists; refusing a partial pair")
	}

	backup := rollbackBackup{Version: 1, Email: plan.user.Email, OwnerID: ownerID, PriorUsername: priorUsername, PriorPassword: priorPassword, AccountID: accountID, MainID: mainID, HedgeID: hedgeID}
	if err := writeBackup(backupPath, backup); err != nil {
		return ApplyResult{}, fmt.Errorf("write protected rollback backup: %w", err)
	}

	if _, err := tx.Exec(ctx, `UPDATE users SET username=$1,password_hash=$2 WHERE id=$3`, plan.user.Username, plan.user.PasswordHash, ownerID); err != nil {
		return ApplyResult{}, fmt.Errorf("update existing SIS user's approved identity: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO exchange_accounts (id,owner_id,exchange,label,api_key_enc,secret_enc,is_active) VALUES ($1,$2,'bybit','Bybit',$3,$4,true) ON CONFLICT (owner_id,exchange,label) DO NOTHING`, accountID, ownerID, apiKeyEnc, secretEnc); err != nil {
		return ApplyResult{}, fmt.Errorf("insert SIS exchange account: %w", err)
	}
	if err := insertStrategies(ctx, tx, ownerID, accountID, mainID, hedgeID, plan); err != nil {
		return ApplyResult{}, err
	}
	if err := insertOrders(ctx, tx, ownerID, accountID, plan.orders); err != nil {
		return ApplyResult{}, err
	}
	if err := insertMatches(ctx, tx, ownerID, accountID, plan.matches); err != nil {
		return ApplyResult{}, err
	}

	var orderCount, matchCount int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE 'LEGACY-299-%'`, accountID).Scan(&orderCount); err != nil {
		return ApplyResult{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE 'LEGACY-MATCH-299-%'`, accountID).Scan(&matchCount); err != nil {
		return ApplyResult{}, err
	}
	if orderCount != plan.OrderTotal || matchCount != plan.MatchTotal {
		return ApplyResult{}, fmt.Errorf("post-write row count mismatch: orders=%d/%d history=%d/%d", orderCount, plan.OrderTotal, matchCount, plan.MatchTotal)
	}
	if err := tx.Commit(ctx); err != nil {
		return ApplyResult{}, fmt.Errorf("commit pilot transaction: %w", err)
	}
	return ApplyResult{AccountID: accountID, MainID: mainID, HedgeID: hedgeID, Orders: orderCount, Matches: matchCount}, nil
}

func insertStrategies(ctx context.Context, tx pgx.Tx, ownerID, accountID, mainID, hedgeID string, plan Plan) error {
	mainSteps, _ := json.Marshal(plan.Main.Steps)
	hedgeLevels, _ := json.Marshal(plan.Hedge.MatrixLevels)
	entry, _ := json.Marshal(plan.Hedge.MatrixEntry)
	mainAdopt, _ := json.Marshal(plan.Main.AdoptPositionData)
	hedgeAdopt, _ := json.Marshal(plan.Hedge.AdoptPositionData)
	query := `INSERT INTO strategies
		(id,owner_id,account_id,bot_id,symbol,category,direction,status,grid_levels,grid_active,max_stop_active,grid_step_pct,grid_size_usdt,
		tp_mode,tp_pct,sl_type,sl_pct,signal_filter,leverage,margin_type,hedge_mode,strategy_type,entry_order_type,signal_configs,steps,
		trailing_stop_enabled,trailing_activation_pct,trailing_callback_pct,matrix_levels,safe_zone_pct,matrix_entry_level,protected_build,
		matrix_rebuild_on_sl,matrix_rebuild_from_entry,size_as_main,adopt_position_data,hedged_strategy_id)
		VALUES ($1,$2,$3,NULL,'AVAXUSDT','linear',$4,'paused',$5,3,0,1.5,$6,'total',0,'conditional',0,false,$7,'cross',true,$8,'market','[]'::jsonb,$9::jsonb,
		$10,$11,$12,$13::jsonb,0,$14::jsonb,false,false,false,$15,$16::jsonb,$17) ON CONFLICT (id) DO NOTHING`
	if _, err := tx.Exec(ctx, query, mainID, ownerID, accountID, "long", plan.Main.GridLevels, plan.Main.GridSizeUSDT, plan.Main.Leverage, plan.Main.StrategyType, string(mainSteps), plan.Main.TrailingStopEnabled, plan.Main.TrailingActivationPct, plan.Main.TrailingCallbackPct, nil, nil, false, string(mainAdopt), nil); err != nil {
		return fmt.Errorf("insert paused Main Grid: %w", err)
	}
	if _, err := tx.Exec(ctx, query, hedgeID, ownerID, accountID, "short", plan.Hedge.GridLevels, plan.Hedge.GridSizeUSDT, plan.Hedge.Leverage, plan.Hedge.StrategyType, "[]", false, nil, nil, string(hedgeLevels), string(entry), true, string(hedgeAdopt), mainID); err != nil {
		return fmt.Errorf("insert paused Hedge Matrix: %w", err)
	}
	return nil
}

func insertOrders(ctx context.Context, tx pgx.Tx, ownerID, accountID string, orders []LegacyOrder) error {
	for _, o := range orders {
		created, updated := nullableTime(o.CreatedAt), nullableTime(o.UpdatedAt)
		if _, err := tx.Exec(ctx, `INSERT INTO trader_orders
			(owner_id,account_id,order_link_id,order_id,exchange,symbol,category,side,order_type,qty,price,trigger_price,status,cum_exec_qty,cum_exec_value,cum_exec_fee,created_at,updated_at)
			VALUES ($1,$2,$3,NULLIF($4,''),'bybit',$5,'linear',$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15,NOW()),COALESCE($16,NOW())) ON CONFLICT DO NOTHING`,
			ownerID, accountID, fmt.Sprintf("LEGACY-299-%d-%d", o.ParamID, o.ID), o.OrderID, pilotSymbol, titleSide(o.Side), titleType(o.OrderType), o.OrigQty, zeroToNil(o.Price), zeroToNil(o.TriggerPrice), normalizedStatus(o.Status), o.ExecutedQty, o.ExecutedValue, o.ExecutedFee, created, updated); err != nil {
			return fmt.Errorf("import legacy order %d: %w", o.ID, err)
		}
	}
	return nil
}

func insertMatches(ctx context.Context, tx pgx.Tx, ownerID, accountID string, matches []LegacyMatch) error {
	for _, m := range matches {
		direction, entry, exit := strings.ToLower(m.Side), m.BuyAvgPrice, m.SellAvgPrice
		if direction == "short" {
			entry, exit = m.SellAvgPrice, m.BuyAvgPrice
		}
		volume := m.VolumeUSD
		if volume <= 0 {
			volume = m.Qty * entry
		}
		if _, err := tx.Exec(ctx, `INSERT INTO trade_history
			(strategy_id,bot_id,account_id,owner_id,symbol,category,direction,cycle_num,result,avg_entry,exit_price,qty,volume_usdt,pnl,pnl_pct,opened_at,closed_at,bybit_close_order_id,source,fees,funding,net_pnl)
			VALUES (NULL,NULL,$1,$2,$3,'linear',$4,$5,'legacy',$6,$7,$8,$9,$10,$11,$12,$13,$14,'legacy',$15,0,$16) ON CONFLICT DO NOTHING`,
			accountID, ownerID, pilotSymbol, direction, m.ID, entry, exit, m.Qty, volume, m.ProfitUSD, m.ProfitPct, m.OpenedAt, m.ClosedAt, fmt.Sprintf("LEGACY-MATCH-299-%d", m.ID), m.Fees, m.ProfitUSD-m.Fees); err != nil {
			return fmt.Errorf("import legacy account-level match %d: %w", m.ID, err)
		}
	}
	return nil
}

func stableUUID(name string) string {
	// UUIDv5-compatible deterministic identifier in an SIS-specific namespace.
	namespace, _ := hex.DecodeString("7cbf1cd956b245d5a5d322adc4bde0a1")
	h := sha1.New()
	_, _ = h.Write(namespace)
	_, _ = h.Write([]byte(name))
	sum := h.Sum(nil)[:16]
	sum[6] = (sum[6] & 0x0f) | 0x50
	sum[8] = (sum[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(sum)
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:]
}

func writeBackup(path string, backup rollbackBackup) error {
	if existing, err := os.ReadFile(path); err == nil {
		var prior rollbackBackup
		if json.Unmarshal(existing, &prior) != nil || prior.Version != backup.Version || prior.OwnerID != backup.OwnerID || prior.AccountID != backup.AccountID {
			return fmt.Errorf("a different protected backup already exists")
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	data, err := json.MarshalIndent(backup, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		return err
	}
	return os.Chmod(path, 0600)
}

func nullableTime(v *time.Time) any {
	if v == nil {
		return nil
	}
	return *v
}
func zeroToNil(v *float64) any {
	if v == nil || *v == 0 || math.IsNaN(*v) {
		return nil
	}
	return *v
}
func titleSide(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "BUY":
		return "Buy"
	case "SELL":
		return "Sell"
	default:
		return strings.TrimSpace(raw)
	}
}
func titleType(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return "Unknown"
	}
	parts := strings.Split(s, "_")
	for i := range parts {
		if len(parts[i]) > 0 {
			parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
		}
	}
	return strings.Join(parts, "")
}

func Rollback(ctx context.Context, pool *pgxpool.Pool, backupPath string) error {
	if pool == nil {
		return fmt.Errorf("database pool is required")
	}
	data, err := os.ReadFile(backupPath)
	if err != nil {
		return fmt.Errorf("read protected rollback backup: %w", err)
	}
	var backup rollbackBackup
	if err := json.Unmarshal(data, &backup); err != nil || backup.Version != 1 || backup.OwnerID == "" || backup.AccountID == "" {
		return fmt.Errorf("rollback backup is invalid")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin rollback transaction: %w", err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	var strategyCount, unsafeCount int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*),COUNT(*) FILTER (WHERE status<>'paused' OR bot_id IS NOT NULL) FROM strategies WHERE id IN ($1,$2)`, backup.MainID, backup.HedgeID).Scan(&strategyCount, &unsafeCount); err != nil {
		return err
	}
	if strategyCount != 2 || unsafeCount != 0 {
		return fmt.Errorf("pilot strategies are missing or no longer safely paused; rollback refused")
	}
	if _, err := tx.Exec(ctx, `DELETE FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE 'LEGACY-MATCH-299-%'`, backup.AccountID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE 'LEGACY-299-%'`, backup.AccountID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM strategies WHERE id IN ($1,$2)`, backup.MainID, backup.HedgeID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM exchange_accounts WHERE id=$1 AND owner_id=$2 AND exchange='bybit' AND label='Bybit'`, backup.AccountID, backup.OwnerID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET username=$1,password_hash=$2 WHERE id=$3 AND lower(email)=lower($4)`, backup.PriorUsername, backup.PriorPassword, backup.OwnerID, backup.Email); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit rollback transaction: %w", err)
	}
	return nil
}
