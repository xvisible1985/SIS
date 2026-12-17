package strategy

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"time"

	"sis/pkg/trader"
)

type matrixBalancePause struct {
	RejectedAt     time.Time `json:"rejected_at"`
	InitialBalance *float64  `json:"initial_balance,omitempty"`
	RequiredMargin float64   `json:"required_margin"`
}

func (ar *AccountRunner) matrixEntriesPaused() bool {
	ar.entryBalanceMu.RLock()
	defer ar.entryBalanceMu.RUnlock()
	return ar.matrixBalancePause != nil
}

// pauseMatrixEntriesOnBalanceError shares one rejection across Matrix runners on the account.
func (sr *StrategyRunner) pauseMatrixEntriesOnBalanceError(ctx context.Context, err error, req trader.OrderRequest, price float64) bool {
	if req.ReduceOnly || !isInsufficientBalance(err) {
		return false
	}
	ar := sr.runner
	ar.riskMu.RLock()
	snapshot := ar.risk
	ar.riskMu.RUnlock()
	ar.entryBalanceMu.Lock()
	defer ar.entryBalanceMu.Unlock()
	if ar.matrixBalancePause != nil {
		return true
	}
	now := time.Now()
	pause := &matrixBalancePause{RejectedAt: now}
	if now.Sub(snapshot.updatedAt) <= 2*riskMonitorInterval && (snapshot.equity > 0 || snapshot.available > 0) {
		baseline := max(snapshot.available, 0)
		pause.InitialBalance = &baseline
	}
	qty, _ := strconv.ParseFloat(req.Qty, 64)
	leverage := sr.confirmedLeverage
	if leverage == 0 {
		leverage = sr.strategy.Leverage
	}
	margin := qty * price / float64(max(leverage, 1))
	if margin > 0 && !math.IsInf(margin, 0) {
		pause.RequiredMargin = margin
	}
	ar.matrixBalancePause = pause
	ar.persistMatrixBalancePause(ctx, pause)
	if ar.pool != nil {
		sr.warn(ctx, fmt.Sprintf("Matrix: Bybit 110007 — новые входы по счёту приостановлены до восстановления свободной маржи (оценка для заявки %.2f USDT)", pause.RequiredMargin))
	}
	return true
}

func (ar *AccountRunner) observeMatrixBalance(ctx context.Context, available float64, sampledAt time.Time) {
	if math.IsNaN(available) || math.IsInf(available, 0) {
		return
	}
	ar.entryBalanceMu.Lock()
	defer ar.entryBalanceMu.Unlock()
	pause := ar.matrixBalancePause
	if pause == nil || !sampledAt.After(pause.RejectedAt) {
		return
	}
	available = max(0, available)
	if pause.InitialBalance == nil || available < *pause.InitialBalance-0.01 {
		pause.InitialBalance = &available
		ar.persistMatrixBalancePause(ctx, pause)
		return
	}
	// A cent of improvement filters out rounding noise. The reported margin
	// must also cover the estimated initial margin of the rejected order.
	if available-*pause.InitialBalance+1e-9 < 0.01 || available < pause.RequiredMargin {
		return
	}
	if ar.persistMatrixBalancePause(ctx, nil) {
		ar.matrixBalancePause = nil
		log.Printf("strategy: account=%s Matrix entries resumed after free margin rose to %.2f", ar.accountID, available)
	}
}

// Persist transitions only, never on a price tick or unchanged wallet poll.
// The in-memory gate stays closed if a database failure prevents clearing it.
func (ar *AccountRunner) persistMatrixBalancePause(ctx context.Context, pause *matrixBalancePause) bool {
	if ar.pool == nil {
		return true
	}
	var raw []byte
	if pause != nil {
		var err error
		raw, err = json.Marshal(pause)
		if err != nil {
			log.Printf("strategy: account=%s invalid Matrix balance pause: %v", ar.accountID, err)
			return false
		}
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if _, err := ar.pool.Exec(ctx, "UPDATE exchange_accounts SET matrix_entry_balance_pause=$2::jsonb WHERE id=$1", ar.accountID, raw); err != nil {
		log.Printf("strategy: account=%s save Matrix balance pause: %v", ar.accountID, err)
		return false
	}
	return true
}
