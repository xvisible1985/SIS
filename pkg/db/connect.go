// pkg/db/connect.go
package db

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Connect opens a pgxpool connection to TimescaleDB and verifies connectivity.
func Connect(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	return connect(ctx, dsn, 1, 4)
}

// ConnectAPI opens the API gateway pool. Together with four background pools
// the application uses up to 40 of the production database's 50 connections.
func ConnectAPI(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	return connect(ctx, dsn, 2, 24)
}

func connect(ctx context.Context, dsn string, minConns, maxConns int32) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("db: parse config: %w", err)
	}
	cfg.MaxConns = maxConns
	cfg.MinConns = minConns
	// pgBouncer transaction mode не совместим с именованными prepared statements
	// (QueryExecModeCacheStatement). CacheDescribe получает типы колонок через
	// анонимный Describe, кэширует их на стороне клиента и совместим с pgBouncer.
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("db: new pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("db: ping: %w", err)
	}
	return pool, nil
}
