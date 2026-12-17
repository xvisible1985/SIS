package trader

import "math"

type PaperPosition struct {
	// Quantity is positive for long, negative for short.
	Quantity   float64
	EntryPrice float64
}

type PaperPositionFill struct {
	Position    PaperPosition
	Quantity    float64
	RealizedPnL float64
	Fee         float64
}

// ApplyPaperFill updates a single position leg. The caller selects the leg,
// enforces available margin, and commits the order and position together.
func ApplyPaperFill(position PaperPosition, order OrderRequest, price, feeRate float64) (PaperPositionFill, error) {
	qty, ok := positivePaperNumber(order.Qty)
	if !ok || !validPaperPrice(price) ||
		(order.Side != "Buy" && order.Side != "Sell") ||
		feeRate < 0 || feeRate > 1 || math.IsNaN(feeRate) ||
		math.IsNaN(position.Quantity) || math.IsInf(position.Quantity, 0) ||
		(position.Quantity != 0 && !validPaperPrice(position.EntryPrice)) {
		return PaperPositionFill{}, ErrInvalidPaperOrder
	}
	direction := 1.0
	if order.Side == "Sell" {
		direction = -1
	}
	size := math.Abs(position.Quantity)
	reducing := position.Quantity*direction < 0
	if order.ReduceOnly {
		if !reducing {
			return PaperPositionFill{}, ErrInvalidPaperOrder
		}
		qty = min(qty, size)
	}
	deal := PaperPositionFill{Quantity: qty, Fee: qty * price * feeRate}
	if reducing {
		deal.RealizedPnL = min(qty, size) * (price - position.EntryPrice) * math.Copysign(1, position.Quantity)
		switch {
		case qty < size:
			deal.Position = PaperPosition{position.Quantity + direction*qty, position.EntryPrice}
		case qty > size:
			deal.Position = PaperPosition{direction * (qty - size), price}
		}
	} else {
		deal.Position = PaperPosition{position.Quantity + direction*qty, (size*position.EntryPrice + qty*price) / (size + qty)}
		if size == 0 {
			deal.Position.EntryPrice = price
		}
	}
	if math.IsInf(deal.Fee, 0) || math.IsInf(deal.RealizedPnL, 0) || math.IsInf(deal.Position.Quantity, 0) ||
		(deal.Position.Quantity != 0 && !validPaperPrice(deal.Position.EntryPrice)) {
		return PaperPositionFill{}, ErrInvalidPaperOrder
	}
	return deal, nil
}
