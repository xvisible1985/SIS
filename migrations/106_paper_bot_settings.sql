ALTER TABLE paper_accounts
    ADD COLUMN bot_name TEXT,
    ADD COLUMN bot_settings JSONB NOT NULL DEFAULT '{}';

UPDATE paper_accounts
SET bot_name = 'AI-Bot'
WHERE bot_enabled OR bot_state <> '{}'::jsonb;