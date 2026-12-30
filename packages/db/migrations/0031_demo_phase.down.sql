-- Reverses 0031. A company in a demo goes back to setup with its demo records
-- still in it: the snapshot that would have cleared them goes with this.

DROP FUNCTION end_company_demo(uuid);
DROP FUNCTION start_company_demo(uuid, timestamp with time zone);
DROP FUNCTION demo_files_to_delete(uuid);
DROP FUNCTION demo_assert_rules();
DROP TABLE demo_snapshots;
DROP TABLE demo_table_rules;

ALTER TABLE tenant_users DROP COLUMN demo_account;

ALTER TABLE tenants
    DROP CONSTRAINT tenants_demo_has_end,
    DROP CONSTRAINT tenants_test_never_demo,
    DROP CONSTRAINT tenants_phase;
UPDATE tenants SET phase = 'setup' WHERE phase = 'demo';
ALTER TABLE tenants
    DROP COLUMN demo_started_at,
    DROP COLUMN demo_ends_at,
    DROP COLUMN demo_ended_at,
    ADD CONSTRAINT tenants_phase CHECK (phase IN ('setup', 'published'));

COMMENT ON COLUMN tenants.phase IS 'P46: `setup` while it is being set up (the developer MCP server may reach it, invitations are held) or `published` (in use). Test companies stay `setup`.';
