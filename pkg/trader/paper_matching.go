package trader

import (
	"errors"
	"math"
	"strconv"
)

var (
	ErrInvalidPaperOrder = errors.New("invalid paper order")
	ErrInvalidPaperQuote = errors.New("invalid paper quote")
)

type PaperQuote struct {
	Bid float64
	Ask float64
}

type PaperMatch struct {
	// Triggered must be persisted even when a triggered limit order cannot fill yet.
	Triggered bool
	// Price is zero when the order should continue waiting.
	Price float64
}

// MatchPaperOrder evaluates a virtual order against a supplied executable quote.
// The caller supplies the reference price matching the order's TriggerBy setting
// and is responsible for persisting state, sizing fills and applying account risk.
func MatchPaperOrder(order OrderRequest, quote PaperQuote, referencePrice float64, wasTriggered bool) (PaperMatch, error) {
	if _, ok := positivePaperNumber(order.Qty); !ok {
		return PaperMatch{}, ErrInvalidPaperOrder
	}
	if order.Side != "Buy" && order.Side != "Sell" {
		return PaperMatch{}, ErrInvalidPaperOrder
	}
	var limit float64
	switch order.OrderType {
	case "Market":
	case "Limit":
		var ok bool
		if limit, ok = positivePaperNumber(order.Price); !ok {
			return PaperMatch{}, ErrInvalidPaperOrder
		}
	default:
		return PaperMatch{}, ErrInvalidPaperOrder
	}

	triggered := order.TriggerPrice == ""
	if !triggered {
		trigger, ok := positivePaperNumber(order.TriggerPrice)
		if !ok || (order.TriggerDirection != 1 && order.TriggerDirection != 2) {
			return PaperMatch{}, ErrInvalidPaperOrder
		}
		if !wasTriggered && !validPaperPrice(referencePrice) {
			return PaperMatch{}, ErrInvalidPaperQuote
		}
		triggered = wasTriggered ||
			(order.TriggerDirection == 1 && referencePrice >= trigger) ||
			(order.TriggerDirection == 2 && referencePrice <= trigger)
	}
	if !triggered {
		return PaperMatch{}, nil
	}
	if !validPaperPrice(quote.Bid) || !validPaperPrice(quote.Ask) || quote.Bid > quote.Ask {
		return PaperMatch{}, ErrInvalidPaperQuote
	}
	match := PaperMatch{Triggered: true}
	if order.Side == "Buy" {
		if limit == 0 || quote.Ask <= limit {
			match.Price = quote.Ask
		}
	} else if limit == 0 || quote.Bid >= limit {
		match.Price = quote.Bid
	}
	return match, nil
}

func positivePaperNumber(value string) (float64, bool) {
	number, err := strconv.ParseFloat(value, 64)
	return number, err == nil && validPaperPrice(number)
}

func validPaperPrice(number float64) bool {
	return number > 0 && !math.IsInf(number, 0)
}
