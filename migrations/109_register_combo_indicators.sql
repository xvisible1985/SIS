-- Component identifiers must be present in signal_types even when a
-- calculable indicator is displayed in the indicators panel.
INSERT INTO signal_types (id, name, status, panel)
SELECT id, name, status, panel
FROM indicator_types
WHERE id IN ('rsi', 'macd', 'ema', 'sma', 'bb', 'stoch', 'st', 'adx', 'price-change')
ON CONFLICT (id) DO NOTHING;
