package trader

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PaperBroker is bound to a virtual account and has no exchange credentials.
type PaperBroker struct {
	pool               *pgxpool.Pool
	ownerID, accountID string
}

func NewPaperBroker(pool *pgxpool.Pool, ownerID, accountID string) *PaperBroker {
	return &PaperBroker{pool: pool, ownerID: ownerID, accountID: accountID}
}

var ErrPaperOrderConflict = errors.New("paper order identifier already used")

func (b *PaperBroker) Submit(ctx context.Context, req OrderRequest) (string, error) {
	if req.Symbol == "" || req.Category != "linear" || req.OrderLinkId == "" ||
		len(req.OrderLinkId) > 64 || req.PositionIdx < 0 || req.PositionIdx > 2 ||
		req.TriggerBy != "" || req.TimeInForce != "" || req.OrderFilter != "" {
		return "", ErrInvalidPaperOrder
	}
	if _, err := MatchPaperOrder(req, PaperQuote{Bid: 1, Ask: 1}, 1, false); err != nil {
		return "", err
	}
	status := "New"
	if req.TriggerPrice != "" {
		status = "Untriggered"
	}
	var id string
	err := b.pool.QueryRow(ctx, `
		INSERT INTO paper_orders(account_id,client_order_id,symbol,category,request,status)
		SELECT a.id,$3,$4,$5,$6,$7 FROM paper_accounts a WHERE a.id::text=$1 AND a.owner_id=$2
		ON CONFLICT(account_id,client_order_id) DO UPDATE SET client_order_id=EXCLUDED.client_order_id
		WHERE paper_orders.request=EXCLUDED.request RETURNING id`,
		b.accountID, b.ownerID, req.OrderLinkId, req.Symbol, req.Category, req, status).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		var owned bool
		check := b.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM paper_accounts WHERE id::text=$1 AND owner_id=$2)`, b.accountID, b.ownerID).Scan(&owned)
		if check != nil {
			return "", check
		}
		if owned {
			return "", ErrPaperOrderConflict
		}
	}
	return id, err
}

func (b *PaperBroker) Cancel(ctx context.Context, orderID string) (bool, error) {
	tag, err := b.pool.Exec(ctx, `
		UPDATE paper_orders o SET status='Cancelled',updated_at=now()
		FROM paper_accounts a WHERE o.account_id=a.id AND a.id::text=$1 AND a.owner_id=$2 AND o.id::text=$3
		AND o.status IN ('New','Untriggered')`, b.accountID, b.ownerID, orderID)
	return tag.RowsAffected() > 0, err
}

// Match commits a fill and the associated position change atomically.
func (b *PaperBroker) Match(ctx context.Context, orderID string, quote PaperQuote, reference float64) error {
	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var deposit float64
	var aiInUse bool
	if err = tx.QueryRow(ctx, `SELECT initial_balance+COALESCE((bot_state->>'realized')::numeric,0),
		bot_enabled OR COALESCE((bot_state->>'main_qty')::numeric,0)<>0 FROM paper_accounts WHERE id=$1 AND owner_id=$2 FOR UPDATE`, b.accountID, b.ownerID).Scan(&deposit, &aiInUse); err != nil {
		return err
	}
	var req OrderRequest
	var status string
	var triggered bool
	if err = tx.QueryRow(ctx, `SELECT request,status,triggered FROM paper_orders WHERE id=$1 AND account_id=$2 FOR UPDATE`, orderID, b.accountID).Scan(&req, &status, &triggered); err != nil {
		return err
	}
	if status != "New" && status != "Untriggered" {
		return tx.Commit(ctx)
	}
	match, err := MatchPaperOrder(req, quote, reference, triggered)
	if err != nil {
		return err
	}
	if match.Price == 0 {
		if match.Triggered && !triggered {
			if _, err = tx.Exec(ctx, `UPDATE paper_orders SET status='New',triggered=true,updated_at=now() WHERE id=$1`, orderID); err != nil {
				return err
			}
		}
		return tx.Commit(ctx)
	}
	reject := func() error {
		if _, err := tx.Exec(ctx, `UPDATE paper_orders SET status='Rejected',updated_at=now() WHERE id=$1`, orderID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var pos PaperPosition
	err = tx.QueryRow(ctx, `SELECT quantity,entry_price FROM paper_positions WHERE account_id=$1 AND category=$2 AND symbol=$3 AND position_idx=$4`, b.accountID, req.Category, req.Symbol, req.PositionIdx).Scan(&pos.Quantity, &pos.EntryPrice)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	fill, err := ApplyPaperFill(pos, req, match.Price, 0.0006)
	if errors.Is(err, ErrInvalidPaperOrder) {
		return reject()
	}
	if err != nil {
		return err
	}
	next := fill.Position
	if req.PositionIdx < 0 || req.PositionIdx > 2 || (req.PositionIdx == 1 && next.Quantity < 0) || (req.PositionIdx == 2 && next.Quantity > 0) {
		return reject()
	}
	reserve := func(p PaperPosition) float64 { return max(p.Quantity, -p.Quantity) * p.EntryPrice }
	if reserve(next) > reserve(pos) {
		if aiInUse {
			return reject()
		}
		var realized, committed float64
		if err = tx.QueryRow(ctx, `SELECT
   (SELECT COALESCE(sum(realized_pnl-fee),0) FROM paper_fills WHERE account_id=$1),
   (SELECT COALESCE(sum(abs(quantity)*entry_price),0) FROM paper_positions WHERE account_id=$1)`, b.accountID).Scan(&realized, &committed); err != nil {
			return err
		}
		if committed-reserve(pos)+reserve(next)+fill.Fee > deposit+realized+fill.RealizedPnL {
			return reject()
		}
	}
	if next.Quantity == 0 {
		_, err = tx.Exec(ctx, `DELETE FROM paper_positions WHERE account_id=$1 AND category=$2 AND symbol=$3 AND position_idx=$4`, b.accountID, req.Category, req.Symbol, req.PositionIdx)
	} else {
		_, err = tx.Exec(ctx, `INSERT INTO paper_positions(account_id,category,symbol,position_idx,quantity,entry_price)
   VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id,category,symbol,position_idx) DO UPDATE
   SET quantity=EXCLUDED.quantity,entry_price=EXCLUDED.entry_price,updated_at=now()`, b.accountID, req.Category, req.Symbol, req.PositionIdx, next.Quantity, next.EntryPrice)
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO paper_fills(account_id,order_id,quantity,price,fee,realized_pnl)
  VALUES ($1,$2,$3,$4,$5,$6)`, b.accountID, orderID, fill.Quantity, match.Price, fill.Fee, fill.RealizedPnL); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `UPDATE paper_orders SET status='Filled',triggered=true,updated_at=now() WHERE id=$1`, orderID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
