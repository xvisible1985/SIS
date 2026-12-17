package main

import (
	"context"
	"errors"
	"testing"

	"sis/pkg/trader"
)

func TestStructureAgreementDoesNotRetryWhenDisabledDuringConsent(t *testing.T) {
	allowed := true
	calls, signatures := 0, 0
	ex := structureAgreementExchange{
		canEnter: func(context.Context) (bool, error) { return allowed, nil },
		sign:     func(context.Context) error { signatures++; allowed = false; return nil },
		place: func(context.Context, trader.OrderRequest) (trader.OrderResult, error) {
			calls++
			return trader.OrderResult{}, &trader.BybitAPIError{Code: 110126}
		},
	}
	_, err := ex.PlaceOrderREST(context.Background(), trader.OrderRequest{OrderLinkId: "same-entry"})
	var reject *trader.BybitAPIError
	if !errors.As(err, &reject) || reject.Code != 110126 || calls != 1 || signatures != 1 {
		t.Fatalf("expected a single rejected entry and no retry, got calls=%d signatures=%d error=%v", calls, signatures, err)
	}
}

func TestStructureAgreementRetriesSameEntryOnlyAfterExplicitRejection(t *testing.T) {
	var ids []string
	signatures := 0
	ex := structureAgreementExchange{
		canEnter: func(context.Context) (bool, error) { return true, nil },
		sign:     func(context.Context) error { signatures++; return nil },
		place: func(_ context.Context, req trader.OrderRequest) (trader.OrderResult, error) {
			ids = append(ids, req.OrderLinkId)
			if len(ids) == 1 {
				return trader.OrderResult{}, &trader.BybitAPIError{Code: 110126}
			}
			return trader.OrderResult{OrderId: "ok"}, nil
		},
	}
	_, err := ex.PlaceOrderREST(context.Background(), trader.OrderRequest{OrderLinkId: "same-entry"})
	if err != nil || len(ids) != 2 || ids[0] != ids[1] || signatures != 1 {
		t.Fatalf("unexpected retry: ids=%v signatures=%d error=%v", ids, signatures, err)
	}
}
