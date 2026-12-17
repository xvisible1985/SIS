CREATE TABLE paper_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
    exchange TEXT NOT NULL CHECK (exchange IN ('bybit', 'binance')),
    initial_balance NUMERIC(18, 2) NOT NULL CHECK (initial_balance BETWEEN 1 AND 100000000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX paper_accounts_owner_idx ON paper_accounts (owner_id, created_at DESC);