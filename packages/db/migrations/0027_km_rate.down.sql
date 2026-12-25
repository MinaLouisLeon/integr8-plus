-- 0027 down: forms that read the rate keep the amounts already stored, and work
-- out nothing new until the rate is back.

ALTER TABLE tenant_settings
    DROP CONSTRAINT tenant_settings_km_rate_positive,
    DROP COLUMN km_rate;
