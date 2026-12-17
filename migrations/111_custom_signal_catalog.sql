-- Pinning changes the owner's catalog only. A removed combination is hidden,
-- while component definitions remain available to in-flight strategy updates.
ALTER TABLE custom_signals
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
