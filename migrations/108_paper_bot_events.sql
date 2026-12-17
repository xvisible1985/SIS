CREATE TABLE paper_bot_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    kind TEXT NOT NULL CHECK (kind IN ('decision','status')),
    message TEXT NOT NULL,
    symbol TEXT,
    candle_open_time TIMESTAMPTZ
);

CREATE INDEX paper_bot_events_recent ON paper_bot_events(account_id,id DESC);