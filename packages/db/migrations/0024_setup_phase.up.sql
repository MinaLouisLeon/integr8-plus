-- 0024 — a company's setup phase (P46).
--
-- A real company is first `setup`: Integr8 staff, and the developer MCP server
-- through a staff session limited to test companies and companies in setup,
-- make its brand, data, roles and forms, and add its people as invitations
-- that are held, not sent. Staff then `publish` it from the staff app: the
-- held invitations are sent and the developer server can no longer reach it.
--
-- A published company may be reopened for a limited time, with a reason
-- (`setup_open_until`); while it is open the developer server may use setup
-- routes only, because the company now has business records of its own.
--
-- Every company that exists today is already in use, so it starts published;
-- test companies are never published (they are always reachable, P38).

ALTER TABLE tenants
    ADD COLUMN phase text NOT NULL DEFAULT 'published',
    ADD COLUMN published_at timestamp with time zone,
    ADD COLUMN setup_open_until timestamp with time zone,
    ADD CONSTRAINT tenants_phase CHECK (phase IN ('setup', 'published'));

UPDATE tenants SET phase = 'setup' WHERE is_test;
UPDATE tenants SET published_at = created_at WHERE phase = 'published';

-- A test company is in setup whatever its insert says: some write tenants
-- directly (`db:volume`, the test suites) and know nothing of phases.
CREATE FUNCTION public.tenants_test_in_setup() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.is_test then
    new.phase := 'setup';
    new.published_at := null;
    new.setup_open_until := null;
  end if;
  return new;
end;
$$;

CREATE TRIGGER tenants_test_in_setup BEFORE INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION tenants_test_in_setup();

ALTER TABLE tenants
    ADD CONSTRAINT tenants_test_never_published CHECK (NOT (is_test AND phase = 'published')),
    ADD CONSTRAINT tenants_reopen_only_published CHECK ((setup_open_until IS NULL) OR (phase = 'published'));

COMMENT ON COLUMN tenants.phase IS 'P46: `setup` while it is being set up (the developer MCP server may reach it, invitations are held) or `published` (in use). Test companies stay `setup`.';
COMMENT ON COLUMN tenants.setup_open_until IS 'P46: a published company reopened for setup by staff, until this moment; the developer MCP server may then use setup routes only.';
