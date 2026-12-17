CREATE TABLE paper_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    client_order_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    category TEXT NOT NULL,
    request JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'New'
        CHECK (status IN ('Untriggered', 'New', 'Filled', 'Cancelled', 'Rejected')),
    triggered BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, client_order_id),
    UNIQUE (account_id, id)
);

CREATE INDEX paper_orders_open_idx ON paper_orders (account_id, symbol, created_at)
    WHERE status IN ('New', 'Untriggered');

CREATE TABLE paper_positions (
    account_id UUID NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    symbol TEXT NOT NULL,
    position_idx SMALLINT NOT NULL CHECK (position_idx BETWEEN 0 AND 2),
    quantity NUMERIC NOT NULL CHECK (quantity <> 0),
    entry_price NUMERIC NOT NULL CHECK (entry_price > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, category, symbol, position_idx),
    CHECK (position_idx = 0 OR (position_idx = 1 AND quantity > 0) OR (position_idx = 2 AND quantity < 0))
);

CREATE TABLE paper_fills (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL,
    order_id UUID NOT NULL,
    quantity NUMERIC NOT NULL CHECK (quantity > 0),
    price NUMERIC NOT NULL CHECK (price > 0),
    fee NUMERIC NOT NULL CHECK (fee >= 0),
    realized_pnl NUMERIC NOT NULL,
    executed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (account_id, order_id) REFERENCES paper_orders(account_id, id) ON DELETE CASCADE,
    UNIQUE (account_id, order_id)
);

CREATE INDEX paper_fills_account_time_idx ON paper_fills (account_id, executed_at DESC);