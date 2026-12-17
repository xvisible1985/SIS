package main

import "context"

// Native Bybit exits may have no link to the bot. Attribute only when both
// entry and closing executions prove a unique, full position close.
func (s *ClosedPnlSyncer) attributeStructureClosedPnl(ctx context.Context, a closedPnlAccount) (int64, error) {
	if a.exchange != "bybit" {
		return 0, nil
	}
	result, err := s.pool.Exec(ctx, `
		WITH candidates AS (
		    SELECT th.id, t.bot_id, t.entry_link, en.first_at, cl.last_at,
		           count(*) OVER (PARTITION BY th.id) AS matching_entries,
		           count(*) OVER (PARTITION BY t.entry_link) AS matching_closes
		    FROM trade_history th
		    JOIN bot_structure_trades t ON t.account_id=th.account_id AND t.symbol=th.symbol
		    JOIN bots b ON b.id=t.bot_id AND b.owner_id=th.owner_id
		    JOIN LATERAL (
		        SELECT min(e.exec_time) first_at, max(e.exec_time) last_at,
		               sum(e.qty) qty, sum(e.qty*e.price)/nullif(sum(e.qty),0) price
		        FROM trader_executions e WHERE e.account_id=t.account_id AND e.owner_id=th.owner_id
		          AND e.symbol=t.symbol AND e.category=th.category AND e.exec_type='Trade'
		          AND e.side='Sell' AND e.order_link_id=t.entry_link
		    ) en ON en.qty>0 AND en.qty=th.qty AND round(en.price,8)=th.avg_entry
		        AND en.qty=(t.trade #>> '{Plan,fill_qty}')::numeric
		    JOIN LATERAL (
		        SELECT min(e.exec_time) first_at, max(e.exec_time) last_at,
		               sum(e.qty) qty, sum(e.qty*e.price)/nullif(sum(e.qty),0) price
		        FROM trader_executions e WHERE e.account_id=t.account_id AND e.owner_id=th.owner_id
		          AND e.symbol=t.symbol AND e.category=th.category AND e.exec_type='Trade'
		          AND e.side='Buy' AND e.order_id=th.bybit_close_order_id
		    ) cl ON cl.qty=th.qty AND round(cl.price,8)=th.exit_price AND cl.first_at>=en.last_at
		    WHERE th.account_id=$1 AND th.owner_id=$2 AND th.source='manual'
		      AND th.strategy_id IS NULL AND th.structure_entry_link IS NULL
		      AND (th.bot_id IS NULL OR th.bot_id=t.bot_id) AND NOT th.is_partial
		      AND th.category='linear' AND th.direction='short' AND th.bybit_close_order_id IS NOT NULL
		      AND t.state IN ('live','closed') AND cl.last_at>=NOW()-interval '30 days'
		      AND NOT EXISTS (SELECT 1 FROM trade_history x WHERE x.structure_entry_link=t.entry_link)
		      AND NOT EXISTS (
		          SELECT 1 FROM trader_executions e WHERE e.account_id=t.account_id AND e.symbol=t.symbol
		            AND e.category=th.category AND e.exec_type='Trade' AND e.side='Sell'
		            AND e.exec_time BETWEEN en.first_at AND cl.last_at
		            AND e.order_link_id IS DISTINCT FROM t.entry_link
		      )
		)
		UPDATE trade_history th SET bot_id=c.bot_id, structure_entry_link=c.entry_link,
		    source='strategy', result='closed', opened_at=c.first_at, closed_at=c.last_at
		FROM candidates c WHERE th.id=c.id AND th.structure_entry_link IS NULL
		  AND th.strategy_id IS NULL AND c.matching_entries=1 AND c.matching_closes=1
	`, a.id, a.ownerID)
	if err != nil {
		return 0, err
	}
	n := result.RowsAffected()
	// Older attribution set the link but left the source marked manual.
	result, err = s.pool.Exec(ctx, `
		UPDATE trade_history h SET source='strategy', result='closed'
		FROM bot_structure_trades t JOIN bots b ON b.id=t.bot_id
		WHERE h.account_id=$1 AND h.owner_id=$2 AND b.owner_id=$2
		  AND t.account_id=h.account_id AND t.symbol=h.symbol AND t.bot_id=h.bot_id
		  AND h.structure_entry_link=t.entry_link AND h.strategy_id IS NULL AND h.source='manual'
	`, a.id, a.ownerID)
	if err != nil {
		return n, err
	}
	return n + result.RowsAffected(), nil
}
