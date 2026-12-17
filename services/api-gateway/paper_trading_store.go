package main

import (
	"context"

	"sis/pkg/trader"
)

func (s *Server) applyPaperOrder(ctx context.Context, ownerID, accountID, orderID string, quote trader.PaperQuote, reference float64) error {
	return trader.NewPaperBroker(s.pool, ownerID, accountID).Match(ctx, orderID, quote, reference)
}
