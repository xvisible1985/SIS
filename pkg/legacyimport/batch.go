package legacyimport

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"sis/pkg/crypto"
)

var remainingPairOrderCounts = map[string]int{
	"ADAUSDT": 661, "ATOMUSDT": 523, "HYPEUSDT": 683, "LTCUSDT": 299,
	"UNIUSDT": 905, "XLMUSDT": 538, "XRPUSDT": 461,
}

var remainingPairMatchCounts = map[string]int{
	"ADAUSDT": 257, "ATOMUSDT": 179, "HYPEUSDT": 238, "LTCUSDT": 122,
	"UNIUSDT": 708, "XLMUSDT": 170, "XRPUSDT": 292,
}

type BatchPlan struct {
	Pairs      []Plan
	OrderTotal int
	MatchTotal int
	user       LegacyUser
	account    LegacyAccount
	orders     []LegacyOrder
	matches    []LegacyMatch
}

type BatchApplyResult struct {
	AlreadyApplied bool
	AccountID      string
	StrategyCount  int
	OrderCount     int
	MatchCount     int
}

type batchRollbackBackup struct {
	Version       int      `json:"version"`
	OwnerID       string   `json:"owner_id"`
	AccountID     string   `json:"account_id"`
	StrategyIDs   []string `json:"strategy_ids"`
	OrderPrefixes []string `json:"order_prefixes"`
	MatchPrefixes []string `json:"match_prefixes"`
}

func BuildBatchPlan(snapshot BatchSnapshot) (BatchPlan, error) {
	if len(snapshot.Pairs) != len(remainingPairOrderCounts) {
		return BatchPlan{}, fmt.Errorf("batch must contain the seven approved Kilmani pairs")
	}

	pairBySymbol := make(map[string]PairSnapshot, len(snapshot.Pairs))
	for _, pair := range snapshot.Pairs {
		symbol := strings.ToUpper(strings.TrimSpace(pair.Main.Symbol))
		if _, ok := remainingPairOrderCounts[symbol]; !ok {
			return BatchPlan{}, fmt.Errorf("symbol %s is outside the approved remaining batch", symbol)
		}
		if _, exists := pairBySymbol[symbol]; exists {
			return BatchPlan{}, fmt.Errorf("duplicate pair for %s", symbol)
		}
		pairBySymbol[symbol] = pair
	}

	for symbol := range remainingPairOrderCounts {
		if _, ok := pairBySymbol[symbol]; !ok {
			return BatchPlan{}, fmt.Errorf("approved pair %s is missing", symbol)
		}
	}

	ordersBySymbol := make(map[string][]LegacyOrder, len(pairBySymbol))
	orderIDs := make(map[string]struct{}, len(snapshot.Orders))
	for _, order := range snapshot.Orders {
		symbol := strings.ToUpper(strings.TrimSpace(order.Symbol))
		pair, ok := pairBySymbol[symbol]
		if !ok || (order.ParamID != pair.Main.ID && order.ParamID != pair.Hedge.ID) {
			return BatchPlan{}, fmt.Errorf("legacy order falls outside the exact selected symbol/parameter pairs")
		}
		key := fmt.Sprintf("%s:%d:%d", symbol, order.ParamID, order.ID)
		if order.ID <= 0 {
			return BatchPlan{}, fmt.Errorf("legacy order has an invalid source ID")
		}
		if _, duplicate := orderIDs[key]; duplicate {
			return BatchPlan{}, fmt.Errorf("duplicate legacy order row")
		}
		orderIDs[key] = struct{}{}
		ordersBySymbol[symbol] = append(ordersBySymbol[symbol], order)
	}

	matchesBySymbol := make(map[string][]LegacyMatch, len(pairBySymbol))
	matchIDs := make(map[int64]struct{}, len(snapshot.Matches))
	for _, match := range snapshot.Matches {
		symbol := strings.ToUpper(strings.TrimSpace(match.Symbol))
		if _, ok := pairBySymbol[symbol]; !ok || match.ParamID != 0 || match.ID <= 0 {
			return BatchPlan{}, fmt.Errorf("legacy match falls outside selected account-level symbol scope")
		}
		if _, duplicate := matchIDs[match.ID]; duplicate {
			return BatchPlan{}, fmt.Errorf("duplicate legacy match row")
		}
		matchIDs[match.ID] = struct{}{}
		matchesBySymbol[symbol] = append(matchesBySymbol[symbol], match)
	}

	positionsBySymbol := make(map[string][]LivePosition, len(pairBySymbol))
	for _, position := range snapshot.Positions {
		symbol := strings.ToUpper(strings.TrimSpace(position.Symbol))
		if _, selected := pairBySymbol[symbol]; selected {
			positionsBySymbol[symbol] = append(positionsBySymbol[symbol], position)
		}
	}
	ordersLiveBySymbol := make(map[string][]LiveOrder, len(pairBySymbol))
	for _, order := range snapshot.OpenOrders {
		symbol := strings.ToUpper(strings.TrimSpace(order.Symbol))
		if _, selected := pairBySymbol[symbol]; selected {
			ordersLiveBySymbol[symbol] = append(ordersLiveBySymbol[symbol], order)
		}
	}

	plan := BatchPlan{Pairs: make([]Plan, 0, len(pairBySymbol)), user: snapshot.User, account: snapshot.Account, orders: snapshot.Orders, matches: snapshot.Matches}
	for _, symbol := range []string{"ADAUSDT", "ATOMUSDT", "HYPEUSDT", "LTCUSDT", "UNIUSDT", "XLMUSDT", "XRPUSDT"} {
		pair := pairBySymbol[symbol]
		one, err := BuildPlan(Snapshot{
			User: snapshot.User, Account: snapshot.Account, Main: pair.Main, Hedge: pair.Hedge, SafeMode: pair.SafeMode,
			Orders: ordersBySymbol[symbol], Matches: matchesBySymbol[symbol], Positions: positionsBySymbol[symbol], OpenOrders: ordersLiveBySymbol[symbol],
		})
		if err != nil {
			return BatchPlan{}, fmt.Errorf("validate %s pair: %w", symbol, err)
		}
		if one.OrderTotal != remainingPairOrderCounts[symbol] || one.MatchTotal != remainingPairMatchCounts[symbol] {
			return BatchPlan{}, fmt.Errorf("%s source counts changed: orders=%d/%d matches=%d/%d", symbol, one.OrderTotal, remainingPairOrderCounts[symbol], one.MatchTotal, remainingPairMatchCounts[symbol])
		}
		plan.OrderTotal += one.OrderTotal
		plan.MatchTotal += one.MatchTotal
		plan.Pairs = append(plan.Pairs, one)
	}
	if plan.OrderTotal != 4070 || plan.MatchTotal != 1966 {
		return BatchPlan{}, fmt.Errorf("aggregate source counts changed: orders=%d matches=%d", plan.OrderTotal, plan.MatchTotal)
	}
	return plan, nil
}

func (p BatchPlan) ReportJSON() string {
	type pairReport struct {
		Symbol        string         `json:"symbol"`
		Main          StrategyConfig `json:"main"`
		Hedge         StrategyConfig `json:"hedge"`
		LiveAdoptions []Adoption     `json:"live_adoptions"`
		OrderTotal    int            `json:"legacy_orders"`
		OrderCounts   []StatusCount  `json:"legacy_order_status_counts"`
		MatchTotal    int            `json:"legacy_account_level_matches"`
		MatchLong     int            `json:"long_matches"`
		MatchShort    int            `json:"short_matches"`
		Nonterminal   int            `json:"legacy_nonterminal_orders_archived_as_cancelled"`
	}
	rows := make([]pairReport, 0, len(p.Pairs))
	for _, pair := range p.Pairs {
		nonterminal := 0
		for _, order := range pair.orders {
			status := normalizedStatus(order.Status)
			if status == "New" || status == "Untriggered" {
				nonterminal++
			}
		}
		rows = append(rows, pairReport{
			Symbol: pair.Main.Symbol, Main: pair.Main, Hedge: pair.Hedge,
			LiveAdoptions: pair.LiveAdoptions, OrderTotal: pair.OrderTotal, OrderCounts: pair.OrderCounts,
			MatchTotal: pair.MatchTotal, MatchLong: pair.MatchLong, MatchShort: pair.MatchShort, Nonterminal: nonterminal,
		})
	}
	report := struct {
		Source            string       `json:"source"`
		Target            string       `json:"target"`
		TargetAccount     string       `json:"target_account_action"`
		UserIdentity      string       `json:"user_identity_action"`
		ExchangeMutations string       `json:"exchange_mutations"`
		Pairs             []pairReport `json:"pairs"`
		OrderTotal        int          `json:"total_legacy_orders"`
		MatchTotal        int          `json:"total_legacy_matches"`
	}{
		Source:            "legacy account 299 / user Kilmani",
		Target:            "existing SIS Kilmani Bybit account; same API credentials must be verified before apply",
		TargetAccount:     "reuse existing active account; no credential or account-state changes",
		UserIdentity:      "reuse existing SIS user; no password or identity changes",
		ExchangeMutations: "none; read-only reconciliation only; all strategies paused and botless",
		Pairs:             rows, OrderTotal: p.OrderTotal, MatchTotal: p.MatchTotal,
	}
	b, _ := json.MarshalIndent(report, "", "  ")
	return string(b)
}

func ApplyBatch(ctx context.Context, pool *pgxpool.Pool, plan BatchPlan, encryptionKey, backupPath string) (BatchApplyResult, error) {
	if pool == nil || encryptionKey == "" || backupPath == "" {
		return BatchApplyResult{}, fmt.Errorf("database, encryption key, and protected rollback path are required")
	}
	if len(plan.Pairs) != 7 || plan.OrderTotal != 4070 || plan.MatchTotal != 1966 {
		return BatchApplyResult{}, fmt.Errorf("batch no longer matches the fully preflighted seven-pair source snapshot")
	}
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return BatchApplyResult{}, fmt.Errorf("begin batch import transaction: %w", err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()

	var ownerID string
	if err := tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(email)=lower($1) FOR UPDATE`, plan.user.Email).Scan(&ownerID); err != nil {
		return BatchApplyResult{}, fmt.Errorf("existing target SIS user was not found")
	}

	accountID := stableUUID("legacy-bybit-account-299")
	var existingAccountID, encryptedKey, encryptedSecret string
	if err := tx.QueryRow(ctx, `SELECT id,api_key_enc,secret_enc FROM exchange_accounts
		WHERE owner_id=$1 AND exchange='bybit' AND label='Bybit' AND is_active=true FOR UPDATE`, ownerID).
		Scan(&existingAccountID, &encryptedKey, &encryptedSecret); err != nil {
		return BatchApplyResult{}, fmt.Errorf("active target Bybit account was not found")
	}
	if existingAccountID != accountID {
		return BatchApplyResult{}, fmt.Errorf("active Bybit account ID differs from the verified AVAX pilot account")
	}
	apiKey, e1 := crypto.Decrypt(encryptedKey, encryptionKey)
	apiSecret, e2 := crypto.Decrypt(encryptedSecret, encryptionKey)
	if e1 != nil || e2 != nil || apiKey != plan.account.APIKey || apiSecret != plan.account.APISecret {
		return BatchApplyResult{}, fmt.Errorf("existing SIS Bybit credentials do not match the legacy source; refusing to overwrite")
	}

	strategyIDs, orderPrefixes, matchPrefixes := batchMarkers(plan.Pairs)
	var existingStrategyCount, unsafeStrategyCount int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*), COUNT(*) FILTER (WHERE status<>'paused' OR bot_id IS NOT NULL)
		FROM strategies WHERE id=ANY($1::uuid[])`, strategyIDs).Scan(&existingStrategyCount, &unsafeStrategyCount); err != nil {
		return BatchApplyResult{}, err
	}
	var conflictingRows int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM strategies WHERE account_id=$1 AND symbol=ANY($2::text[])
		AND id<>ALL($3::uuid[])`, accountID, []string{"ADAUSDT", "ATOMUSDT", "HYPEUSDT", "LTCUSDT", "UNIUSDT", "XLMUSDT", "XRPUSDT"}, strategyIDs).Scan(&conflictingRows); err != nil {
		return BatchApplyResult{}, err
	}
	if conflictingRows != 0 {
		return BatchApplyResult{}, fmt.Errorf("target account already has non-batch strategies for a selected symbol")
	}
	if existingStrategyCount == len(strategyIDs) {
		var orderCount, matchCount int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE ANY($2::text[])`, accountID, likePrefixes(orderPrefixes)).Scan(&orderCount); err != nil {
			return BatchApplyResult{}, err
		}
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE ANY($2::text[])`, accountID, likePrefixes(matchPrefixes)).Scan(&matchCount); err != nil {
			return BatchApplyResult{}, err
		}
		if orderCount != plan.OrderTotal || matchCount != plan.MatchTotal || unsafeStrategyCount != 0 {
			return BatchApplyResult{}, fmt.Errorf("existing batch is partial, changed, or no longer safely paused")
		}
		return BatchApplyResult{AlreadyApplied: true, AccountID: accountID, StrategyCount: existingStrategyCount, OrderCount: orderCount, MatchCount: matchCount}, nil
	}
	if existingStrategyCount != 0 {
		return BatchApplyResult{}, fmt.Errorf("partial strategy batch already exists; refusing to continue")
	}

	backup := batchRollbackBackup{Version: 2, OwnerID: ownerID, AccountID: accountID, StrategyIDs: strategyIDs, OrderPrefixes: orderPrefixes, MatchPrefixes: matchPrefixes}
	if err := writeBatchBackup(backupPath, backup); err != nil {
		return BatchApplyResult{}, fmt.Errorf("write protected batch rollback backup: %w", err)
	}

	for _, pair := range plan.Pairs {
		pairMainID := stableUUID(fmt.Sprintf("legacy-strategy-299-%d", pairMainParamID(pair)))
		pairHedgeID := stableUUID(fmt.Sprintf("legacy-strategy-299-%d", pairHedgeParamID(pair)))
		if err := insertBatchStrategies(ctx, tx, ownerID, accountID, pairMainID, pairHedgeID, pair); err != nil {
			return BatchApplyResult{}, err
		}
	}
	if err := insertBatchOrders(ctx, tx, ownerID, accountID, plan.orders); err != nil {
		return BatchApplyResult{}, err
	}
	if err := insertBatchMatches(ctx, tx, ownerID, accountID, plan.matches); err != nil {
		return BatchApplyResult{}, err
	}

	var finalStrategies, finalOrders, finalMatches, unsafe int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*),COUNT(*) FILTER (WHERE status<>'paused' OR bot_id IS NOT NULL)
		FROM strategies WHERE id=ANY($1::uuid[])`, strategyIDs).Scan(&finalStrategies, &unsafe); err != nil {
		return BatchApplyResult{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE ANY($2::text[])`, accountID, likePrefixes(orderPrefixes)).Scan(&finalOrders); err != nil {
		return BatchApplyResult{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE ANY($2::text[])`, accountID, likePrefixes(matchPrefixes)).Scan(&finalMatches); err != nil {
		return BatchApplyResult{}, err
	}
	if finalStrategies != 14 || unsafe != 0 || finalOrders != plan.OrderTotal || finalMatches != plan.MatchTotal {
		return BatchApplyResult{}, fmt.Errorf("post-write validation failed: strategies=%d orders=%d matches=%d", finalStrategies, finalOrders, finalMatches)
	}
	if err := tx.Commit(ctx); err != nil {
		return BatchApplyResult{}, fmt.Errorf("commit strategy batch transaction: %w", err)
	}
	return BatchApplyResult{AccountID: accountID, StrategyCount: finalStrategies, OrderCount: finalOrders, MatchCount: finalMatches}, nil
}

func insertBatchStrategies(ctx context.Context, tx pgx.Tx, ownerID, accountID, mainID, hedgeID string, plan Plan) error {
	mainSteps, _ := json.Marshal(plan.Main.Steps)
	hedgeLevels, _ := json.Marshal(plan.Hedge.MatrixLevels)
	entry, _ := json.Marshal(plan.Hedge.MatrixEntry)
	mainAdopt, _ := json.Marshal(plan.Main.AdoptPositionData)
	hedgeAdopt, _ := json.Marshal(plan.Hedge.AdoptPositionData)
	insert := `INSERT INTO strategies
		(id,owner_id,account_id,bot_id,symbol,category,direction,status,grid_levels,grid_active,max_stop_active,grid_step_pct,grid_size_usdt,
		tp_mode,tp_pct,sl_type,sl_pct,signal_filter,leverage,margin_type,hedge_mode,strategy_type,entry_order_type,signal_configs,steps,
		trailing_stop_enabled,trailing_activation_pct,trailing_callback_pct,matrix_levels,safe_zone_pct,matrix_entry_level,protected_build,
		matrix_rebuild_on_sl,matrix_rebuild_from_entry,size_as_main,adopt_position_data,hedged_strategy_id)
		VALUES ($1,$2,$3,NULL,$4,'linear',$5,'paused',$6,3,0,1.5,$7,'total',0,'conditional',0,false,$8,$9,true,$10,'market','[]'::jsonb,$11::jsonb,
		$12,$13,$14,$15::jsonb,0,$16::jsonb,false,false,false,$17,$18::jsonb,$19) ON CONFLICT (id) DO NOTHING`
	if _, err := tx.Exec(ctx, insert, mainID, ownerID, accountID, plan.Main.Symbol, plan.Main.Direction, plan.Main.GridLevels, plan.Main.GridSizeUSDT, plan.Main.Leverage, plan.Main.MarginType, plan.Main.StrategyType, string(mainSteps), plan.Main.TrailingStopEnabled, plan.Main.TrailingActivationPct, plan.Main.TrailingCallbackPct, nil, nil, false, string(mainAdopt), nil); err != nil {
		return fmt.Errorf("insert paused %s Main Grid: %w", plan.Main.Symbol, err)
	}
	if _, err := tx.Exec(ctx, insert, hedgeID, ownerID, accountID, plan.Hedge.Symbol, plan.Hedge.Direction, plan.Hedge.GridLevels, plan.Hedge.GridSizeUSDT, plan.Hedge.Leverage, plan.Hedge.MarginType, plan.Hedge.StrategyType, "[]", false, nil, nil, string(hedgeLevels), string(entry), true, string(hedgeAdopt), mainID); err != nil {
		return fmt.Errorf("insert paused %s Hedge Matrix: %w", plan.Hedge.Symbol, err)
	}
	return nil
}

func insertBatchOrders(ctx context.Context, tx pgx.Tx, ownerID, accountID string, orders []LegacyOrder) error {
	for _, order := range orders {
		created, updated := nullableTime(order.CreatedAt), nullableTime(order.UpdatedAt)
		status := normalizedStatus(order.Status)
		// Bybit reported no live orders at cutover. Legacy NEW/UNTRIGGERED rows
		// are kept as archived cancellations so they cannot masquerade as working orders.
		if status == "New" || status == "Untriggered" {
			status = "Cancelled"
		}
		linkID := fmt.Sprintf("LEGACY-299-%s-%d-%d", order.Symbol, order.ParamID, order.ID)
		if _, err := tx.Exec(ctx, `INSERT INTO trader_orders
			(owner_id,account_id,order_link_id,order_id,exchange,symbol,category,side,order_type,qty,price,trigger_price,status,cum_exec_qty,cum_exec_value,cum_exec_fee,created_at,updated_at)
			VALUES ($1,$2,$3,NULLIF($4,''),'bybit',$5,'linear',$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15,NOW()),COALESCE($16,NOW())) ON CONFLICT DO NOTHING`,
			ownerID, accountID, linkID, order.OrderID, order.Symbol, titleSide(order.Side), titleType(order.OrderType), order.OrigQty, zeroToNil(order.Price), zeroToNil(order.TriggerPrice), status, order.ExecutedQty, order.ExecutedValue, order.ExecutedFee, created, updated); err != nil {
			return fmt.Errorf("import legacy order %s row %d: %w", order.Symbol, order.ID, err)
		}
	}
	return nil
}

func insertBatchMatches(ctx context.Context, tx pgx.Tx, ownerID, accountID string, matches []LegacyMatch) error {
	for _, match := range matches {
		direction, entry, exit := strings.ToLower(match.Side), match.BuyAvgPrice, match.SellAvgPrice
		if direction == "short" {
			entry, exit = match.SellAvgPrice, match.BuyAvgPrice
		}
		volume := match.VolumeUSD
		if volume <= 0 {
			volume = match.Qty * entry
		}
		marker := fmt.Sprintf("LEGACY-MATCH-299-%s-%d", match.Symbol, match.ID)
		if _, err := tx.Exec(ctx, `INSERT INTO trade_history
			(strategy_id,bot_id,account_id,owner_id,symbol,category,direction,cycle_num,result,avg_entry,exit_price,qty,volume_usdt,pnl,pnl_pct,opened_at,closed_at,bybit_close_order_id,source,fees,funding,net_pnl)
			VALUES (NULL,NULL,$1,$2,$3,'linear',$4,$5,'legacy',$6,$7,$8,$9,$10,$11,$12,$13,$14,'legacy',$15,0,$16) ON CONFLICT DO NOTHING`,
			accountID, ownerID, match.Symbol, direction, match.ID, entry, exit, match.Qty, volume, match.ProfitUSD, match.ProfitPct, match.OpenedAt, match.ClosedAt, marker, match.Fees, match.ProfitUSD-match.Fees); err != nil {
			return fmt.Errorf("import account-level match %s row %d: %w", match.Symbol, match.ID, err)
		}
	}
	return nil
}

func batchMarkers(plans []Plan) (strategyIDs, orderPrefixes, matchPrefixes []string) {
	for _, plan := range plans {
		pair := approvedKilmaniPairs[plan.Main.Symbol]
		strategyIDs = append(strategyIDs,
			stableUUID(fmt.Sprintf("legacy-strategy-299-%d", pair.mainID)),
			stableUUID(fmt.Sprintf("legacy-strategy-299-%d", pair.hedgeID)),
		)
		orderPrefixes = append(orderPrefixes, fmt.Sprintf("LEGACY-299-%s-%%", plan.Main.Symbol))
		matchPrefixes = append(matchPrefixes, fmt.Sprintf("LEGACY-MATCH-299-%s-%%", plan.Main.Symbol))
	}
	return strategyIDs, orderPrefixes, matchPrefixes
}

func pairMainParamID(plan Plan) int           { return approvedKilmaniPairs[plan.Main.Symbol].mainID }
func pairHedgeParamID(plan Plan) int          { return approvedKilmaniPairs[plan.Hedge.Symbol].hedgeID }
func likePrefixes(prefixes []string) []string { return prefixes }

func writeBatchBackup(path string, backup batchRollbackBackup) error {
	if existing, err := os.ReadFile(path); err == nil {
		var previous batchRollbackBackup
		if json.Unmarshal(existing, &previous) != nil || previous.Version != backup.Version || previous.OwnerID != backup.OwnerID || previous.AccountID != backup.AccountID ||
			!sameStrings(previous.StrategyIDs, backup.StrategyIDs) || !sameStrings(previous.OrderPrefixes, backup.OrderPrefixes) || !sameStrings(previous.MatchPrefixes, backup.MatchPrefixes) {
			return fmt.Errorf("a different protected batch rollback artifact already exists")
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

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func RollbackBatch(ctx context.Context, pool *pgxpool.Pool, backupPath string) error {
	if pool == nil {
		return fmt.Errorf("database pool is required")
	}
	data, err := os.ReadFile(backupPath)
	if err != nil {
		return fmt.Errorf("read protected batch rollback backup: %w", err)
	}
	var backup batchRollbackBackup
	if json.Unmarshal(data, &backup) != nil || backup.Version != 2 || backup.OwnerID == "" || backup.AccountID == "" || len(backup.StrategyIDs) != 14 || len(backup.OrderPrefixes) != 7 || len(backup.MatchPrefixes) != 7 {
		return fmt.Errorf("batch rollback backup is invalid")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin batch rollback: %w", err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	var strategyCount, unsafeCount, cycleCount int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*),COUNT(*) FILTER (WHERE status<>'paused' OR bot_id IS NOT NULL)
		FROM strategies WHERE id=ANY($1::uuid[])`, backup.StrategyIDs).Scan(&strategyCount, &unsafeCount); err != nil {
		return err
	}
	if strategyCount != len(backup.StrategyIDs) || unsafeCount != 0 {
		return fmt.Errorf("batch strategies are missing or no longer safely paused; rollback refused")
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM strategy_cycles WHERE strategy_id=ANY($1::uuid[])`, backup.StrategyIDs).Scan(&cycleCount); err != nil {
		return err
	}
	if cycleCount != 0 {
		return fmt.Errorf("batch strategies have cycle history; rollback refused to preserve subsequent work")
	}
	if _, err := tx.Exec(ctx, `DELETE FROM trade_history WHERE account_id=$1 AND bybit_close_order_id LIKE ANY($2::text[])`, backup.AccountID, backup.MatchPrefixes); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM trader_orders WHERE account_id=$1 AND order_link_id LIKE ANY($2::text[])`, backup.AccountID, backup.OrderPrefixes); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM strategies WHERE id=ANY($1::uuid[]) AND status='paused' AND bot_id IS NULL`, backup.StrategyIDs); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit batch rollback: %w", err)
	}
	return nil
}
