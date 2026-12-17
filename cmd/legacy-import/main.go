package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"

	"github.com/jackc/pgx/v5/pgxpool"
	"sis/pkg/legacyimport"
	"sis/pkg/proxy"
	"sis/pkg/trader"
)

func main() {
	mode := flag.String("mode", "dry-run", "dry-run or apply")
	positionsJSON := flag.String("positions", "[]", "redacted JSON array from read-only Bybit position reconciliation")
	positionsBase64 := flag.String("positions-base64", "", "base64-encoded redacted Bybit positions JSON (for shell-safe argument passing)")
	openOrdersJSON := flag.String("open-orders", "[]", "redacted JSON array from read-only Bybit open-order reconciliation")
	backupPath := flag.String("backup", "/tmp/kilmani-avax-pilot-backup.json", "protected rollback backup path (apply mode)")
	flag.Parse()
	if *mode != "dry-run" && *mode != "apply" && *mode != "rollback" && *mode != "batch-dry-run" && *mode != "batch-apply" && *mode != "batch-rollback" && *mode != "batch-reconcile" {
		fatal("unsupported import mode")
	}
	if *mode == "rollback" || *mode == "batch-rollback" {
		dsn := os.Getenv("DATABASE_URL")
		if dsn == "" {
			fatal("rollback requires SIS DATABASE_URL environment")
		}
		pool, err := pgxpool.New(context.Background(), dsn)
		if err != nil {
			fatal("could not connect to SIS database")
		}
		defer pool.Close()
		var rollbackErr error
		if *mode == "batch-rollback" {
			rollbackErr = legacyimport.RollbackBatch(context.Background(), pool, *backupPath)
		} else {
			rollbackErr = legacyimport.Rollback(context.Background(), pool, *backupPath)
		}
		if rollbackErr != nil {
			fatal("transactional rollback failed: " + rollbackErr.Error())
		}
		_, _ = fmt.Fprintln(os.Stdout, "rolled_back=true exchange_positions_untouched=true")
		return
	}
	input, err := io.ReadAll(io.LimitReader(os.Stdin, 32<<20))
	if err != nil {
		fatal("could not read scoped migration snapshot")
	}
	if *mode == "batch-reconcile" {
		output, err := reconcileBatch(context.Background(), input)
		if err != nil {
			fatal("read-only Bybit reconciliation failed: " + err.Error())
		}
		_, _ = os.Stdout.Write(output)
		_, _ = fmt.Fprintln(os.Stdout)
		return
	}
	if *mode == "batch-dry-run" || *mode == "batch-apply" {
		var snapshot legacyimport.BatchSnapshot
		if err := json.Unmarshal(input, &snapshot); err != nil {
			fatal("invalid batch snapshot")
		}
		plan, err := legacyimport.BuildBatchPlan(snapshot)
		if err != nil {
			fatal("batch migration preflight validation failed: " + err.Error())
		}
		if *mode == "batch-dry-run" {
			_, _ = fmt.Fprintln(os.Stdout, plan.ReportJSON())
			return
		}
		dsn, key := os.Getenv("DATABASE_URL"), os.Getenv("ENCRYPTION_KEY")
		if dsn == "" || key == "" {
			fatal("batch apply requires SIS DATABASE_URL and ENCRYPTION_KEY environment")
		}
		pool, err := pgxpool.New(context.Background(), dsn)
		if err != nil {
			fatal("could not connect to SIS database")
		}
		defer pool.Close()
		result, err := legacyimport.ApplyBatch(context.Background(), pool, plan, key, *backupPath)
		if err != nil {
			fatal("transactional batch import failed: " + err.Error())
		}
		_, _ = fmt.Fprintf(os.Stdout, "applied=%t already_applied=%t account=%s strategies=%d orders=%d matches=%d backup=%s\n", !result.AlreadyApplied, result.AlreadyApplied, result.AccountID, result.StrategyCount, result.OrderCount, result.MatchCount, *backupPath)
		return
	}
	if *positionsBase64 != "" {
		decoded, err := base64.StdEncoding.DecodeString(*positionsBase64)
		if err != nil {
			fatal("invalid base64 live position snapshot")
		}
		*positionsJSON = string(decoded)
	}
	merged, err := mergeLiveSnapshot(input, *positionsJSON, *openOrdersJSON)
	if err != nil {
		fatal("invalid live exchange reconciliation snapshot")
	}
	var snapshot legacyimport.Snapshot
	if err := json.Unmarshal(merged, &snapshot); err != nil {
		fatal("invalid scoped migration snapshot")
	}
	plan, err := legacyimport.BuildPlan(snapshot)
	if err != nil {
		fatal("migration preflight validation failed: " + err.Error())
	}
	if *mode == "apply" {
		dsn, key := os.Getenv("DATABASE_URL"), os.Getenv("ENCRYPTION_KEY")
		if dsn == "" || key == "" {
			fatal("apply requires SIS DATABASE_URL and ENCRYPTION_KEY environment")
		}
		pool, err := pgxpool.New(context.Background(), dsn)
		if err != nil {
			fatal("could not connect to SIS database")
		}
		defer pool.Close()
		result, err := legacyimport.Apply(context.Background(), pool, plan, key, *backupPath)
		if err != nil {
			fatal("transactional import failed: " + err.Error())
		}
		if result.AlreadyApplied {
			_, _ = fmt.Fprintf(os.Stdout, "already_applied=true account=%s main=%s hedge=%s orders=%d matches=%d\n", result.AccountID, result.MainID, result.HedgeID, result.Orders, result.Matches)
			return
		}
		_, _ = fmt.Fprintf(os.Stdout, "applied=true account=%s main=%s hedge=%s orders=%d matches=%d backup=%s\n", result.AccountID, result.MainID, result.HedgeID, result.Orders, result.Matches, *backupPath)
		return
	}
	if err := dryRun(bytes.NewReader(merged), os.Stdout); err != nil {
		fatal(err.Error())
	}
}

func reconcileBatch(ctx context.Context, raw []byte) ([]byte, error) {
	var snapshot legacyimport.BatchSnapshot
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		return nil, fmt.Errorf("decode source batch snapshot")
	}
	if snapshot.User.ID != 145 || snapshot.Account.ID != 299 || snapshot.Account.APIKey == "" || snapshot.Account.APISecret == "" || len(snapshot.Pairs) != 7 {
		return nil, fmt.Errorf("source account or pair scope is invalid")
	}
	dsn, key := os.Getenv("DATABASE_URL"), os.Getenv("ENCRYPTION_KEY")
	if dsn == "" || key == "" {
		return nil, fmt.Errorf("reconciliation requires SIS DATABASE_URL and ENCRYPTION_KEY environment")
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("open SIS database")
	}
	defer pool.Close()
	manager, err := proxy.NewReadOnlyManager(ctx, pool, key)
	if err != nil {
		return nil, fmt.Errorf("load configured SIS exchange proxies: %w", err)
	}
	proxy.InitGlobalManager(manager)
	creds := trader.Credentials{APIKey: snapshot.Account.APIKey, SecretKey: snapshot.Account.APISecret}
	positions, err := trader.FetchPositions(ctx, creds)
	if err != nil {
		return nil, err
	}
	selected := make(map[string]bool, len(snapshot.Pairs))
	for _, pair := range snapshot.Pairs {
		selected[pair.Main.Symbol] = true
	}
	var result struct {
		Positions  []legacyimport.LivePosition `json:"positions"`
		OpenOrders []legacyimport.LiveOrder    `json:"open_orders"`
	}
	for _, position := range positions {
		if !selected[position.Symbol] {
			continue
		}
		size, parseErr := strconv.ParseFloat(position.Size, 64)
		if parseErr != nil || size <= 0 {
			continue
		}
		result.Positions = append(result.Positions, legacyimport.LivePosition{
			Symbol: position.Symbol, Side: position.Side, Size: position.Size,
			EntryPrice: position.EntryPrice, PositionIdx: position.PositionIdx,
		})
	}
	for symbol := range selected {
		orders, err := trader.FetchOpenOrdersForSymbolAll(ctx, creds, "linear", symbol)
		if err != nil {
			return nil, fmt.Errorf("fetch live open orders for %s: %w", symbol, err)
		}
		for _, order := range orders {
			result.OpenOrders = append(result.OpenOrders, legacyimport.LiveOrder{OrderID: order.OrderId, Symbol: order.Symbol, Status: order.OrderStatus})
		}
	}
	return json.Marshal(result)
}

func mergeLiveSnapshot(raw []byte, positionsJSON, openOrdersJSON string) ([]byte, error) {
	var snapshot map[string]json.RawMessage
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		return nil, err
	}
	var positions []legacyimport.LivePosition
	if err := json.Unmarshal([]byte(positionsJSON), &positions); err != nil {
		return nil, err
	}
	var orders []legacyimport.LiveOrder
	if err := json.Unmarshal([]byte(openOrdersJSON), &orders); err != nil {
		return nil, err
	}
	p, err := json.Marshal(positions)
	if err != nil {
		return nil, err
	}
	o, err := json.Marshal(orders)
	if err != nil {
		return nil, err
	}
	snapshot["positions"], snapshot["open_orders"] = p, o
	return json.Marshal(snapshot)
}

func dryRun(input io.Reader, output io.Writer) error {
	var snapshot legacyimport.Snapshot
	decoder := json.NewDecoder(io.LimitReader(input, 32<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&snapshot); err != nil {
		return fmt.Errorf("read scoped migration snapshot: %w", err)
	}
	plan, err := legacyimport.BuildPlan(snapshot)
	if err != nil {
		return fmt.Errorf("validate migration snapshot: %w", err)
	}
	if _, err := io.WriteString(output, plan.ReportJSON()+"\n"); err != nil {
		return fmt.Errorf("write redacted dry-run report: %w", err)
	}
	return nil
}

func fatal(message string) {
	_, _ = fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
