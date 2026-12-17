INSERT INTO signal_types (id, name, status, panel)
VALUES ('structure-break-short', 'Слом восходящей структуры', 'enabled', 'signal')
ON CONFLICT (id) DO NOTHING;
