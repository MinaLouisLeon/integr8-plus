DROP TRIGGER tenants_test_in_setup ON tenants;
DROP FUNCTION public.tenants_test_in_setup();

ALTER TABLE tenants
    DROP CONSTRAINT tenants_reopen_only_published,
    DROP CONSTRAINT tenants_test_never_published,
    DROP CONSTRAINT tenants_phase,
    DROP COLUMN setup_open_until,
    DROP COLUMN published_at,
    DROP COLUMN phase;
