ALTER TABLE trade_history ADD COLUMN IF NOT EXISTS structure_entry_link TEXT
    REFERENCES bot_structure_trades(entry_link) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_trade_history_structure_entry
    ON trade_history(structure_entry_link) WHERE structure_entry_link IS NOT NULL;
