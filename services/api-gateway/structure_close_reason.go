package main

import (
	"context"
	"log"
	"sync"
	"time"

	"sis/pkg/trader"
)

// Keep retries bounded per account. Unknown exchange reasons are checked again
// after a day, and transient errors after ten minutes.
type structureReasonProgress struct {
	mu         sync.Mutex
	cursors    map[string]string
	retryAfter map[string]time.Time
}

type closeReasonLookup func(context.Context, trader.Credentials, string, string, string, time.Time) (string, error)

func (s *ClosedPnlSyncer) resolveStructureCloseReasons(ctx context.Context, a closedPnlAccount, creds trader.Credentials, lookup closeReasonLookup) {
	if a.exchange != "bybit" {
		return
	}
	p := &s.reasonProgress
	p.mu.Lock()
	if p.cursors == nil {
		p.cursors = make(map[string]string)
		p.retryAfter = make(map[string]time.Time)
	}
	cursor := p.cursors[a.id]
	p.mu.Unlock()
	rows, err := s.pool.Query(ctx, `SELECT id::text,symbol,category,bybit_close_order_id,closed_at FROM trade_history
		WHERE account_id=$1 AND owner_id=$2 AND source='strategy' AND result='closed'
		  AND structure_entry_link IS NOT NULL AND bybit_close_order_id IS NOT NULL
		  AND NOT is_partial AND id::text>$3 ORDER BY id::text LIMIT 50`, a.id, a.ownerID, cursor)
	if err != nil {
		log.Printf("structure close reason candidates account=%s: %v", a.id, err)
		return
	}
	type candidate struct {
		id, symbol, category, order string
		closedAt                    time.Time
	}
	var candidates []candidate
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.id, &c.symbol, &c.category, &c.order, &c.closedAt); err != nil {
			break
		}
		candidates = append(candidates, c)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		log.Printf("structure close reason scan account=%s: %v", a.id, err)
		return
	}
	if len(candidates) == 0 {
		p.mu.Lock()
		p.cursors[a.id] = ""
		p.mu.Unlock()
		return
	}
	attempts := 0
	for _, c := range candidates {
		if ctx.Err() != nil {
			break
		}
		key := a.id + ":" + c.order
		p.mu.Lock()
		due := !time.Now().Before(p.retryAfter[key])
		p.mu.Unlock()
		if due {
			if attempts >= 5 {
				break
			}
			attempts++
			requestCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			reason, err := lookup(requestCtx, creds, c.category, c.symbol, c.order, c.closedAt)
			cancel()
			if err == nil && (reason == "tp" || reason == "sl") {
				_, err = s.pool.Exec(ctx, `UPDATE trade_history SET result=$1 WHERE id=$2::uuid AND account_id=$3
				  AND owner_id=$4 AND bybit_close_order_id=$5 AND result='closed' AND source='strategy'`, reason, c.id, a.id, a.ownerID, c.order)
				if err != nil {
					log.Printf("structure close reason update account=%s: %v", a.id, err)
				}
			}
			delay := 24 * time.Hour
			if err != nil {
				delay = 10 * time.Minute
			}
			p.mu.Lock()
			if len(p.retryAfter) > 20000 {
				clear(p.retryAfter)
			}
			p.retryAfter[key] = time.Now().Add(delay)
			p.mu.Unlock()
		}
		cursor = c.id
	}
	p.mu.Lock()
	p.cursors[a.id] = cursor
	p.mu.Unlock()
}
