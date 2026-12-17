package strategy

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"

	"sis/pkg/trader"
)

const (
	StructureTradeQueued     = "queued"
	StructureTradeSubmitting = "submitting"
	StructureTradeLive       = "live"
	StructureTradeClosed     = "closed"
	StructureTradeFailed     = "failed"

	structureOrderCategory   = "linear"
	structureMaxQueueAge     = 2 * time.Minute
	structurePositionLag     = 30 * time.Second
	structureMaxExitAttempts = 3
)

// StructureTrade is the durable state of a single Bybit USDT short. Only a
// queued trade can submit an entry. A lost acknowledgement leaves it submitting
// while the same exchange link is reconciled.
type StructureTrade struct {
	Symbol, EntryLink, Qty string
	BybitStockMetals       bool
	PositionIdx            int
	Leverage               int
	CreatedAt              time.Time
	Plan                   StructureEntryPlan
	State                  string
	LiveAt                 time.Time
	PositionSeen           bool
	ExitLink               string
	ExitReason             StructureExit
	ExitAttempts           int
	ExitedQty              float64
	FailureReason          string
	CloseRequested         bool `json:"-"` // loaded from the durable request column, independently of trade updates
}

// StructureExchange is the Bybit linear operations used by this strategy.
type StructureExchange interface {
	FetchPositionBySymbol(ctx context.Context, category, symbol string) ([]trader.Position, error)
	FetchOpenOrdersForSymbolAll(ctx context.Context, category, symbol string) ([]trader.Order, error)
	FetchOrderByLinkId(ctx context.Context, category, symbol, orderLinkId string) (trader.Order, bool, error)
	GetMarkPrice(ctx context.Context, category, symbol string) (float64, error)
	SetLeverage(ctx context.Context, req trader.LeverageRequest) error
	SwitchPositionMode(ctx context.Context, category, symbol string, mode int) error
	PlaceOrderREST(ctx context.Context, req trader.OrderRequest) (trader.OrderResult, error)
	SetStructureProtection(ctx context.Context, symbol string, positionIdx int, sl, tp string) error
}

// AdvanceStructureTrade advances one trade using the caller's exclusive lease.
// save must durably commit before returning nil. A failed submission stays
// pending until the exchange reports the order under its original link.
func AdvanceStructureTrade(ctx context.Context, ex StructureExchange, trade StructureTrade, save func(StructureTrade) error) error {
	switch trade.State {
	case StructureTradeQueued:
		return queueStructureEntry(ctx, ex, trade, save)
	case StructureTradeSubmitting:
		order, _, err := ex.FetchOrderByLinkId(ctx, structureOrderCategory, trade.Symbol, trade.EntryLink)
		if err != nil {
			return fmt.Errorf("reconcile structure entry: %w", err)
		}
		if err := validateStructureOrder(order, trade.Symbol, trade.EntryLink, "Sell"); err != nil {
			return err
		}
		if !terminalStructureOrder(order.OrderStatus) {
			return nil
		}
		qty, err := structureExecutionQty(order.CumExecQty)
		if err != nil {
			return err
		}
		if qty == 0 {
			if order.OrderStatus == "Filled" {
				return fmt.Errorf("filled structure entry has no execution quantity")
			}
			return failStructureTrade(trade, save, "entry ended without an execution: "+order.OrderStatus)
		}
		avg, err := strconv.ParseFloat(order.AvgPrice, 64)
		if err != nil || !positiveStructureValue(avg) {
			return fmt.Errorf("structure entry returned an invalid average execution price")
		}
		plan, planErr := trade.Plan.ConfirmFill(DirectionShort, avg, qty)
		if planErr != nil {
			trade.Plan.FillPrice, trade.Plan.FillQty = &avg, &qty
			trade.Plan.TakeProfitPrice = nil
			trade.FailureReason = planErr.Error()
		} else {
			trade.Plan = plan
		}
		trade.State = StructureTradeLive
		trade.LiveAt = time.Now()
		if err := save(trade); err != nil {
			return err
		}
		return monitorStructureTrade(ctx, ex, trade, save)
	case StructureTradeLive:
		return monitorStructureTrade(ctx, ex, trade, save)
	case StructureTradeClosed, StructureTradeFailed:
		return nil
	default:
		return fmt.Errorf("unknown structure trade state %q", trade.State)
	}
}

func queueStructureEntry(ctx context.Context, ex StructureExchange, trade StructureTrade, save func(StructureTrade) error) error {
	if trade.CreatedAt.IsZero() || time.Since(trade.CreatedAt) >= structureMaxQueueAge {
		return failStructureTrade(trade, save, "entry request expired before submission")
	}
	qty, err := strconv.ParseFloat(trade.Qty, 64)
	if trade.Symbol == "" || trade.EntryLink == "" || (trade.PositionIdx != 0 && trade.PositionIdx != 2) ||
		err != nil || !positiveStructureValue(qty) {
		return failStructureTrade(trade, save, "invalid structure entry order")
	}

	positions, err := ex.FetchPositionBySymbol(ctx, structureOrderCategory, trade.Symbol)
	if err != nil {
		return fmt.Errorf("preflight structure positions: %w", err)
	}
	for _, position := range positions {
		size, err := structureExecutionQty(position.Size)
		if err != nil {
			return err
		}
		if size > 0 {
			return failStructureTrade(trade, save, "symbol already has an open position")
		}
	}
	orders, err := ex.FetchOpenOrdersForSymbolAll(ctx, structureOrderCategory, trade.Symbol)
	if err != nil {
		return fmt.Errorf("preflight structure orders: %w", err)
	}
	if len(orders) != 0 {
		return failStructureTrade(trade, save, "symbol already has open orders")
	}
	mark, err := ex.GetMarkPrice(ctx, structureOrderCategory, trade.Symbol)
	if err != nil {
		return fmt.Errorf("preflight structure mark price: %w", err)
	}
	if _, err := trade.Plan.ConfirmFill(DirectionShort, mark, qty); err != nil {
		return failStructureTrade(trade, save, err.Error())
	}
	if trade.Leverage > 0 {
		mode := 0
		if trade.PositionIdx == 2 {
			mode = 3
		}
		if err := ex.SwitchPositionMode(ctx, structureOrderCategory, trade.Symbol, mode); err != nil {
			return failStructureTrade(trade, save, "position mode: "+err.Error())
		}
		leverage := strconv.Itoa(trade.Leverage)
		err := ex.SetLeverage(ctx, trader.LeverageRequest{
			Symbol: trade.Symbol, Category: structureOrderCategory,
			BuyLeverage: leverage, SellLeverage: leverage,
		})
		if err != nil {
			var apiErr *trader.BybitAPIError
			if !errors.As(err, &apiErr) || apiErr.Code != 110043 {
				return failStructureTrade(trade, save, "leverage: "+err.Error())
			}
		}
	}
	if time.Since(trade.CreatedAt) >= structureMaxQueueAge {
		return failStructureTrade(trade, save, "entry request expired during preflight")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	trade.State = StructureTradeSubmitting
	if err := save(trade); err != nil {
		return err
	}
	_, err = ex.PlaceOrderREST(ctx, trader.OrderRequest{
		Symbol: trade.Symbol, Category: structureOrderCategory, Side: "Sell",
		OrderType: "Market", Qty: trade.Qty, PositionIdx: trade.PositionIdx,
		OrderLinkId: trade.EntryLink, StopLoss: trader.FormatPrice(trade.Plan.StopPrice, trade.Plan.TickSize),
		SLTriggerBy: "MarkPrice", TPSLMode: "Full", SLOrderType: "Market",
	})
	if err != nil {
		var apiErr *trader.BybitAPIError
		if errors.As(err, &apiErr) {
			switch apiErr.Code {
			case 10001, 10003, 10005, 110004, 110007, 110012, 110017, 110024, 110028, 110044, 110094, 110108, 110123, 110125, 110126:
				return failStructureTrade(trade, save, err.Error())
			}
		}
		return fmt.Errorf("structure entry submission awaiting reconciliation: %w", err)
	}
	return nil
}

func monitorStructureTrade(ctx context.Context, ex StructureExchange, trade StructureTrade, save func(StructureTrade) error) error {
	if trade.Plan.FillPrice == nil || trade.Plan.FillQty == nil || trade.LiveAt.IsZero() {
		return fmt.Errorf("live structure trade is missing its confirmed fill")
	}
	if trade.ExitLink != "" {
		order, _, err := ex.FetchOrderByLinkId(ctx, structureOrderCategory, trade.Symbol, trade.ExitLink)
		if err != nil {
			return fmt.Errorf("reconcile structure exit: %w", err)
		}
		if err := validateStructureOrder(order, trade.Symbol, trade.ExitLink, "Buy"); err != nil {
			return err
		}
		if !terminalStructureOrder(order.OrderStatus) {
			return nil
		}
		qty, err := structureExecutionQty(order.CumExecQty)
		if err != nil {
			return err
		}
		if order.OrderStatus == "Filled" && qty == 0 {
			return fmt.Errorf("filled structure exit has no execution quantity")
		}
		exitTotal := trade.ExitedQty + qty
		if exitTotal > *trade.Plan.FillQty && !sameStructureQuantity(exitTotal, *trade.Plan.FillQty) {
			return fmt.Errorf("structure exit execution exceeds the attributed entry quantity")
		}
		trade.ExitedQty = exitTotal
		trade.ExitLink = ""
		if err := save(trade); err != nil {
			return err
		}
	}

	position, err := matchingStructurePosition(ctx, ex, trade)
	if err != nil {
		return err
	}
	if position == nil {
		if !trade.PositionSeen && time.Since(trade.LiveAt) < structurePositionLag {
			return nil
		}
		trade.State = StructureTradeClosed
		return save(trade)
	}
	if !trade.PositionSeen {
		trade.PositionSeen = true
		if err := save(trade); err != nil {
			return err
		}
	}

	if trade.CloseRequested {
		return submitStructureExit(ctx, ex, trade, *position, StructureExitManual, save)
	}
	return protectStructurePosition(ctx, ex, trade, *position, save)
}

func matchingStructurePosition(ctx context.Context, ex StructureExchange, trade StructureTrade) (*trader.Position, error) {
	positions, err := ex.FetchPositionBySymbol(ctx, structureOrderCategory, trade.Symbol)
	if err != nil {
		return nil, fmt.Errorf("monitor structure position: %w", err)
	}
	var match *trader.Position
	for _, position := range positions {
		if position.Symbol != trade.Symbol || position.PositionIdx != trade.PositionIdx {
			continue
		}
		qty, err := structureExecutionQty(position.Size)
		if err != nil {
			return nil, err
		}
		if qty == 0 {
			continue
		}
		avg, err := strconv.ParseFloat(position.EntryPrice, 64)
		if err != nil || position.Side != "Sell" || (!positiveStructureValue(avg) || math.Abs(avg-*trade.Plan.FillPrice) > trade.Plan.TickSize/2) || match != nil ||
			!sameStructureQuantity(qty, *trade.Plan.FillQty-trade.ExitedQty) {
			return nil, fmt.Errorf("structure position no longer matches the attributed fill")
		}
		current := position
		match = &current
	}
	return match, nil
}

func protectStructurePosition(ctx context.Context, ex StructureExchange, trade StructureTrade, position trader.Position, save func(StructureTrade) error) error {
	stop, err := structureExecutionQty(position.StopLoss)
	if err != nil {
		return err
	}
	target, err := structureExecutionQty(position.TakeProfit)
	if err != nil {
		return err
	}
	if stop != 0 && stop != trade.Plan.StopPrice {
		return fmt.Errorf("structure position has a different native stop")
	}
	if trade.Plan.TakeProfitPrice != nil && target != 0 && target != *trade.Plan.TakeProfitPrice {
		return fmt.Errorf("structure position has a different native take profit")
	}
	if stop != 0 && target != 0 && trade.Plan.TakeProfitPrice != nil {
		return nil
	}

	mark, err := strconv.ParseFloat(position.MarkPrice, 64)
	if err != nil || !positiveStructureValue(mark) {
		return fmt.Errorf("structure position has no usable mark price")
	}
	if mark >= trade.Plan.StopPrice {
		if stop != 0 {
			return nil // The attached native stop is already eligible to execute.
		}
		return submitStructureExit(ctx, ex, trade, position, StructureExitStop, save)
	}

	var sl, tp string
	if stop == 0 {
		sl = trader.FormatPrice(trade.Plan.StopPrice, trade.Plan.TickSize)
	}
	if trade.Plan.TakeProfitPrice == nil || (target == 0 && mark <= *trade.Plan.TakeProfitPrice) {
		if sl != "" {
			if err := ex.SetStructureProtection(ctx, trade.Symbol, trade.PositionIdx, sl, ""); err != nil {
				return fmt.Errorf("restore structure stop before exit: %w", err)
			}
		}
		if trade.Plan.TakeProfitPrice == nil {
			return submitStructureExit(ctx, ex, trade, position, StructureExitStop, save)
		}
		return submitStructureExit(ctx, ex, trade, position, StructureExitTakeProfit, save)
	}
	if target == 0 {
		tp = trader.FormatPrice(*trade.Plan.TakeProfitPrice, trade.Plan.TickSize)
	}
	return ex.SetStructureProtection(ctx, trade.Symbol, trade.PositionIdx, sl, tp)
}

func submitStructureExit(ctx context.Context, ex StructureExchange, trade StructureTrade, position trader.Position, reason StructureExit, save func(StructureTrade) error) error {
	if trade.ExitAttempts >= structureMaxExitAttempts {
		return fmt.Errorf("structure exit needs review after %d confirmed submission attempts", trade.ExitAttempts)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	trade.ExitAttempts++
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", trade.EntryLink, trade.ExitAttempts)))
	trade.ExitLink = fmt.Sprintf("stx-%x", sum[:12])
	trade.ExitReason = reason
	if err := save(trade); err != nil {
		return err
	}
	_, err := ex.PlaceOrderREST(ctx, trader.OrderRequest{
		Symbol: trade.Symbol, Category: structureOrderCategory, Side: "Buy",
		OrderType: "Market", Qty: position.Size, PositionIdx: trade.PositionIdx,
		OrderLinkId: trade.ExitLink, ReduceOnly: true,
	})
	if err != nil {
		return fmt.Errorf("structure exit submission awaiting reconciliation: %w", err)
	}
	return nil
}

func validateStructureOrder(order trader.Order, symbol, link, side string) error {
	if order.Symbol != symbol || order.OrderLinkId != link || order.OrderId == "" || order.Side != side {
		return fmt.Errorf("exchange response does not match the attributed structure order")
	}
	return nil
}

func terminalStructureOrder(status string) bool {
	switch status {
	case "Filled", "Cancelled", "Canceled", "Rejected", "PartiallyFilledCanceled", "PartiallyFilledCancelled", "Deactivated":
		return true
	default:
		return false
	}
}

func structureExecutionQty(raw string) (float64, error) {
	if raw == "" {
		return 0, nil
	}
	qty, err := strconv.ParseFloat(raw, 64)
	if err != nil || !(qty >= 0) || math.IsInf(qty, 0) {
		return 0, fmt.Errorf("exchange reported an invalid structure quantity or price")
	}
	return qty, nil
}

func sameStructureQuantity(left, right float64) bool {
	return math.Abs(left-right) <= math.Max(math.Abs(left), math.Abs(right))*1e-12
}

func failStructureTrade(trade StructureTrade, save func(StructureTrade) error, reason string) error {
	trade.State = StructureTradeFailed
	trade.FailureReason = reason
	return save(trade)
}
