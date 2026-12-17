CREATE TABLE bot_structure_trades (
    entry_link TEXT PRIMARY KEY,
    bot_id UUID NOT NULL,
    account_id UUID NOT NULL REFERENCES exchange_accounts(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL,
    candle_open TIMESTAMPTZ NOT NULL,
    notional DOUBLE PRECISION NOT NULL CHECK (notional > 0),
    manual BOOLEAN NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','submitting','live','closed','failed')),
    trade JSONB NOT NULL,
    lease_until TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
    next_check_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (bot_id, symbol, candle_open)
);

CREATE UNIQUE INDEX bot_structure_account_slot
    ON bot_structure_trades (account_id, symbol)
    WHERE state IN ('queued','submitting','live');

CREATE INDEX bot_structure_pending
    ON bot_structure_trades (next_check_at, entry_link)
    WHERE state IN ('queued','submitting','live');

CREATE INDEX bot_structure_bot_stats ON bot_structure_trades (bot_id, state, updated_at DESC);
