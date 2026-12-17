-- The card style is a presentation preference for a saved signal.
ALTER TABLE custom_signals
    ADD COLUMN IF NOT EXISTS card_style TEXT NOT NULL DEFAULT 'standard'
    CHECK (card_style IN ('standard', 'compact', 'accent'));
