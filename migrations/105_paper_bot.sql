ALTER TABLE paper_accounts
    ADD COLUMN bot_enabled BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN bot_state JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN next_check_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX paper_accounts_due_idx ON paper_accounts (next_check_at) WHERE bot_enabled;

CREATE TABLE paper_bot_executions (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    executed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    symbol TEXT NOT NULL,
    action TEXT NOT NULL,
    price NUMERIC NOT NULL,
    quantity NUMERIC NOT NULL,
    fee NUMERIC NOT NULL,
    net_pnl NUMERIC
);

CREATE INDEX paper_bot_executions_account_idx ON paper_bot_executions (account_id, id DESC);