package main

import (
	"encoding/json"
	"net/http"
	"time"
)

// Structure trades have one short position per entry link. Project closed runs
// into the usual archive cards without manufacturing live strategies or cycles.
const structureArchiveSource = `
	SELECT 'structure:' || t.bot_id || ':' || t.account_id || ':' || t.symbol AS archive_id,
	       t.entry_link, t.bot_id, t.account_id, a.label AS account_label, a.exchange, b.name AS bot_name, t.symbol,
	       COALESCE(NULLIF(t.trade->>'LiveAt','0001-01-01T00:00:00Z')::timestamptz, t.candle_open) AS started_at,
	       COALESCE(NULLIF(t.trade->>'CreatedAt','0001-01-01T00:00:00Z')::timestamptz, t.candle_open) AS requested_at,
	       COALESCE(th.closed_at, t.updated_at) AS ended_at, t.updated_at AS last_log_at,
	       (t.trade #>> '{Plan,fill_price}')::numeric AS entry_price,
	       (t.trade #>> '{Plan,fill_qty}')::numeric AS entry_qty,
	       NULLIF(t.trade->>'ExitReason','') AS result,
	       th.id AS history_id, th.exit_price, th.qty AS exit_qty, th.net_pnl AS pnl
	FROM bot_structure_trades t
	JOIN exchange_accounts a ON a.id=t.account_id
	LEFT JOIN bots b ON b.id=t.bot_id AND b.owner_id=a.owner_id
	LEFT JOIN trade_history th ON th.structure_entry_link=t.entry_link
	    AND th.account_id=t.account_id AND th.owner_id=a.owner_id
	WHERE a.owner_id=$1 AND t.state='closed'
	  AND (t.trade #>> '{Plan,fill_price}')::numeric > 0
	  AND (t.trade #>> '{Plan,fill_qty}')::numeric > 0
`

const structureArchiveSelected = `
	WITH runs AS (` + structureArchiveSource + `),
	numbered AS (
	    SELECT runs.*, row_number() OVER (ORDER BY started_at, entry_link) AS cycle_num
	    FROM runs WHERE archive_id=$2
	), selected AS (
	    SELECT * FROM numbered WHERE $3::integer IS NULL OR cycle_num=$3
	)`

func (s *Server) listStructureArchiveCycles(w http.ResponseWriter, r *http.Request, id string, offset int) {
	var cycles json.RawMessage
	err := s.pool.QueryRow(r.Context(), structureArchiveSelected+`
		SELECT COALESCE(jsonb_agg(to_jsonb(cycle) ORDER BY cycle.cycle_num DESC),'[]'::jsonb)
		FROM (
		    SELECT cycle_num, started_at, ended_at, result, pnl
		    FROM selected ORDER BY cycle_num DESC LIMIT $4 OFFSET $5
		) cycle
		HAVING EXISTS (SELECT 1 FROM numbered)
	`, UserIDFromCtx(r.Context()), id, nil, archiveListPageSize+1, offset).Scan(&cycles)
	s.writeArchiveQuery(w, err, cycles)
}

func (s *Server) getStructureArchiveCycle(w http.ResponseWriter, r *http.Request, id string, cycle *int32) {
	var symbol, exchange string
	var from, to time.Time
	var cycles, executions json.RawMessage
	err := s.pool.QueryRow(r.Context(), structureArchiveSelected+`
		SELECT p.symbol, p.exchange, p.started_at, p.ended_at,
		       (SELECT jsonb_agg(jsonb_build_object(
		           'cycle_num', cycle_num, 'started_at', started_at, 'ended_at', ended_at
		       ) ORDER BY cycle_num) FROM selected),
		       COALESCE((
		           SELECT jsonb_agg(to_jsonb(event) ORDER BY event.ts, event.kind DESC, event.id)
		           FROM (
		               SELECT 'entry:' || entry_link AS id, 'main' AS leg, 'fill' AS kind,
		                      started_at AS ts, 'Sell' AS side, entry_price AS price,
		                      entry_qty::text AS qty, 1 AS level, NULL::text AS result,
		                      NULL::numeric AS pnl, false AS partial
		               FROM selected
		               UNION ALL
		               SELECT history_id::text, 'main', 'close', ended_at, 'Buy', exit_price,
		                      exit_qty::text, NULL::integer, result, pnl, false
		               FROM selected WHERE history_id IS NOT NULL
		           ) event
		       ),'[]'::jsonb)
		FROM (
		    SELECT symbol, exchange, min(started_at) AS started_at, max(ended_at) AS ended_at
		    FROM selected GROUP BY symbol, exchange
		) p
	`, UserIDFromCtx(r.Context()), id, cycle).Scan(&symbol, &exchange, &from, &to, &cycles, &executions)
	if err != nil {
		s.writeArchiveQuery(w, err, nil)
		return
	}
	s.writeArchiveCycle(w, r, exchange, symbol, "linear", from, to, cycles, executions, false)
}

func (s *Server) getStructureArchiveEvents(w http.ResponseWriter, r *http.Request, id string, cycle *int32, offset int, leg string) {
	var events json.RawMessage
	err := s.pool.QueryRow(r.Context(), structureArchiveSelected+`
		SELECT COALESCE((
		    SELECT jsonb_agg(to_jsonb(event) ORDER BY event.ts DESC, event.id DESC)
		    FROM (
		        SELECT DISTINCT e.id, 'main' AS leg, e.created_at AS ts,
		               e.message, e.level, 'bot' AS source
		        FROM selected p JOIN bot_events e ON e.bot_id=p.bot_id
		        WHERE $6 IN ('','main') AND e.category='strategy'
		          AND e.created_at BETWEEN p.requested_at AND p.last_log_at + interval '5 seconds'
		          AND starts_with(e.message, p.symbol || ' SHORT')
		          AND NOT EXISTS (
		              SELECT 1 FROM bot_structure_trades other
		              WHERE other.bot_id=p.bot_id AND other.symbol=p.symbol AND other.entry_link<>p.entry_link
		                AND e.created_at BETWEEN
		                    COALESCE(NULLIF(other.trade->>'CreatedAt','0001-01-01T00:00:00Z')::timestamptz, other.candle_open)
		                    AND other.updated_at + interval '5 seconds'
		          )
		        ORDER BY ts DESC, id DESC LIMIT $4 OFFSET $5
		    ) event
		),'[]'::jsonb)
		WHERE EXISTS (SELECT 1 FROM selected)
	`, UserIDFromCtx(r.Context()), id, cycle, archiveEventPageSize+1, offset, leg).Scan(&events)
	s.writeArchiveQuery(w, err, events)
}
