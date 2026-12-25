-- 0028 — each company pays for its own storage (P48).
--
-- Part A, the default: a company's files stay in Integr8's Cloudflare account,
-- in its own bucket as before, and each month closes into a statement of what
-- that bucket cost (stored GB-months and operations at Cloudflare's rates, plus
-- the plan's margin), which Integr8 invoices from.
--
-- Part B, on request: a company keeps its files in its own Cloudflare account,
-- with a key for its one bucket that the server keeps sealed. Files move across
-- in the background; while they do, the company's storage record names the
-- bucket they are leaving.

-- ---------------------------------------------------------------------------
-- Cloudflare's rates, reviewed by hand. A month uses the row in force on its
-- first day, so a new rate never rewrites an earlier statement.
-- ---------------------------------------------------------------------------

CREATE TABLE storage_rates (
    valid_from date PRIMARY KEY,
    storage_usd_per_gb_month numeric(12, 6) NOT NULL,
    class_a_usd_per_million numeric(12, 6) NOT NULL,
    class_b_usd_per_million numeric(12, 6) NOT NULL,
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid,
    CONSTRAINT storage_rates_not_negative CHECK (
        storage_usd_per_gb_month >= 0 AND class_a_usd_per_million >= 0 AND class_b_usd_per_million >= 0
    ),
    CONSTRAINT storage_rates_first_of_month CHECK (extract(day FROM valid_from) = 1)
);

-- Who set a row is a staff member's id, kept without a foreign key: the
-- platform audit log is the record of who did what, and a rate must outlive
-- the account of whoever entered it.

-- Cloudflare's published R2 prices when this was written (2026-12).
INSERT INTO storage_rates (valid_from, storage_usd_per_gb_month, class_a_usd_per_million, class_b_usd_per_million, note)
VALUES ('2000-01-01', 0.015, 4.50, 0.36, 'Cloudflare R2 published prices, 2026-12');

ALTER TABLE storage_rates ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage_rates TO integr8_platform;
COMMENT ON TABLE storage_rates IS 'Cloudflare R2 rates in US dollars, from valid_from (the first of a month) until the next row (P48). Platform-level; no runtime grant.';

-- ---------------------------------------------------------------------------
-- Units of a currency to one US dollar for a month, entered by staff, so the
-- statements list can show amounts in a company's own currency.
-- ---------------------------------------------------------------------------

CREATE TABLE storage_exchange_rates (
    month date NOT NULL,
    currency text NOT NULL,
    per_usd numeric(14, 6) NOT NULL,
    set_at timestamptz NOT NULL DEFAULT now(),
    set_by uuid,
    PRIMARY KEY (month, currency),
    CONSTRAINT storage_exchange_rates_positive CHECK (per_usd > 0),
    CONSTRAINT storage_exchange_rates_currency CHECK (currency ~ '^[A-Z]{3}$'),
    CONSTRAINT storage_exchange_rates_first_of_month CHECK (extract(day FROM month) = 1)
);

ALTER TABLE storage_exchange_rates ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage_exchange_rates TO integr8_platform;
COMMENT ON TABLE storage_exchange_rates IS 'Units of a currency per US dollar for one month, entered by staff for the storage statements (P48). Platform-level.';

-- ---------------------------------------------------------------------------
-- The margin a plan adds on top of Cloudflare's cost (D2), 0 % to start.
-- ---------------------------------------------------------------------------

ALTER TABLE plan_allowances
    ADD COLUMN storage_margin_pct numeric(6, 2) NOT NULL DEFAULT 0,
    ADD CONSTRAINT plan_allowances_storage_margin_range CHECK (storage_margin_pct >= 0 AND storage_margin_pct <= 1000);

-- ---------------------------------------------------------------------------
-- A closed month's statement. Written once by the worker; never changed.
-- ---------------------------------------------------------------------------

CREATE TABLE storage_statements (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    month date NOT NULL,
    plan text NOT NULL,
    days_sampled integer NOT NULL,
    byte_days numeric(30, 0) NOT NULL,
    gb_months numeric(18, 6) NOT NULL,
    class_a_operations bigint,
    class_b_operations bigint,
    -- The rates and margin used, copied so the statement explains itself.
    storage_usd_per_gb_month numeric(12, 6) NOT NULL,
    class_a_usd_per_million numeric(12, 6) NOT NULL,
    class_b_usd_per_million numeric(12, 6) NOT NULL,
    margin_pct numeric(6, 2) NOT NULL,
    storage_usd numeric(14, 6) NOT NULL,
    operations_usd numeric(14, 6) NOT NULL,
    margin_usd numeric(14, 6) NOT NULL,
    total_usd numeric(14, 6) NOT NULL,
    closed_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT storage_statements_one_per_month UNIQUE (tenant_id, month),
    CONSTRAINT storage_statements_first_of_month CHECK (extract(day FROM month) = 1),
    CONSTRAINT storage_statements_not_negative CHECK (
        days_sampled >= 0 AND byte_days >= 0 AND gb_months >= 0 AND total_usd >= 0
    )
);

CREATE INDEX storage_statements_month ON storage_statements (month);

CREATE FUNCTION public.protect_storage_statement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  raise exception 'storage statement % is closed and cannot be changed', old.id
    using errcode = 'object_not_in_prerequisite_state';
end;
$$;

CREATE TRIGGER storage_statements_closed
    BEFORE UPDATE ON storage_statements
    FOR EACH ROW EXECUTE FUNCTION protect_storage_statement();

ALTER TABLE storage_statements ENABLE ROW LEVEL SECURITY;
CREATE POLICY storage_statements_isolation ON storage_statements FOR SELECT TO integr8_app
    USING ((tenant_id = app_current_tenant_id()));
GRANT SELECT ON TABLE storage_statements TO integr8_app;
GRANT SELECT, INSERT, DELETE ON TABLE storage_statements TO integr8_platform;
COMMENT ON TABLE storage_statements IS 'What a company''s bucket cost in a closed month: GB-months and operations at that month''s rates, plus the plan''s margin (P48). Written once by the worker; the company may read its own.';

-- ---------------------------------------------------------------------------
-- Who pays for the bucket, and where files are moving from.
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_storage
    ADD COLUMN owner text NOT NULL DEFAULT 'integr8',
    ADD COLUMN moving_from_bucket text,
    ADD COLUMN moving_from_owner text,
    ADD CONSTRAINT tenant_storage_owner_known CHECK (owner IN ('integr8', 'company')),
    ADD CONSTRAINT tenant_storage_moving_from_owner_known CHECK (
        (moving_from_bucket IS NULL AND moving_from_owner IS NULL)
        OR (moving_from_bucket IS NOT NULL AND moving_from_owner IN ('integr8', 'company'))
    );

COMMENT ON COLUMN tenant_storage.owner IS 'Whose Cloudflare account the bucket is in: integr8 (the default) or company (its own account, P48).';
COMMENT ON COLUMN tenant_storage.moving_from_bucket IS 'Set while files are being copied into bucket from this one; reads fall back to it until the move ends.';

-- ---------------------------------------------------------------------------
-- A company's own Cloudflare account. The key is sealed by the API
-- (STORAGE_CREDENTIALS_KEY); the runtime role holds nothing on this table.
-- ---------------------------------------------------------------------------

CREATE TABLE tenant_storage_accounts (
    tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
    account_id text NOT NULL,
    bucket text NOT NULL,
    jurisdiction text NOT NULL DEFAULT 'default',
    access_key_id_sealed text NOT NULL,
    secret_access_key_sealed text NOT NULL,
    analytics_token_sealed text,
    key_hint text NOT NULL,
    status text NOT NULL DEFAULT 'active',
    checked_at timestamptz NOT NULL DEFAULT now(),
    problem text,
    problem_since timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT tenant_storage_accounts_account_id CHECK (account_id ~ '^[a-f0-9]{32}$'),
    CONSTRAINT tenant_storage_accounts_bucket_name CHECK (bucket ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
    CONSTRAINT tenant_storage_accounts_jurisdiction CHECK (jurisdiction IN ('default', 'eu', 'fedramp')),
    CONSTRAINT tenant_storage_accounts_status CHECK (status IN ('active', 'failing', 'leaving')),
    CONSTRAINT tenant_storage_accounts_problem CHECK ((status = 'failing') = (problem IS NOT NULL))
);

ALTER TABLE tenant_storage_accounts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_storage_accounts TO integr8_platform;
COMMENT ON TABLE tenant_storage_accounts IS 'A company''s own Cloudflare account and bucket, with a key for that bucket only, sealed by the API (P48). Platform-level: never reached by the runtime role, never exported.';

-- ---------------------------------------------------------------------------
-- Moving a company's files between accounts, and how far it got.
-- ---------------------------------------------------------------------------

CREATE TABLE storage_moves (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    from_bucket text NOT NULL,
    from_owner text NOT NULL,
    to_bucket text NOT NULL,
    to_owner text NOT NULL,
    status text NOT NULL DEFAULT 'running',
    files_total integer NOT NULL DEFAULT 0,
    files_moved integer NOT NULL DEFAULT 0,
    bytes_moved bigint NOT NULL DEFAULT 0,
    last_error text,
    reason text NOT NULL,
    started_by uuid,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CONSTRAINT storage_moves_owners CHECK (from_owner IN ('integr8', 'company') AND to_owner IN ('integr8', 'company')),
    CONSTRAINT storage_moves_status CHECK (status IN ('running', 'done', 'abandoned')),
    CONSTRAINT storage_moves_finished CHECK ((status = 'running') = (finished_at IS NULL))
);

CREATE UNIQUE INDEX storage_moves_one_running ON storage_moves (tenant_id) WHERE status = 'running';

ALTER TABLE storage_moves ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE storage_moves TO integr8_platform;
COMMENT ON TABLE storage_moves IS 'Copying a company''s files from one bucket to another when it moves to or from its own Cloudflare account (P48). Platform-level.';

-- ---------------------------------------------------------------------------
-- A file's bucket may now change, but only along a move in progress: from the
-- bucket its company is leaving to the one it is moving to, once the copy is
-- confirmed. Everything else about a stored file stays fixed.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.protect_file_ledger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.bucket is distinct from old.bucket and not exists (
       select 1 from tenant_storage s
        where s.tenant_id = old.tenant_id
          and s.moving_from_bucket = old.bucket
          and s.bucket = new.bucket) then
    raise exception 'file % is in the ledger; what was stored cannot be changed', old.id
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.storage_key is distinct from old.storage_key
     or new.byte_size is distinct from old.byte_size
     or new.etag is distinct from old.etag
     or new.content_type is distinct from old.content_type
     or new.category is distinct from old.category
     or new.uploaded_by is distinct from old.uploaded_by
     or new.created_at is distinct from old.created_at then
    raise exception 'file % is in the ledger; what was stored cannot be changed', old.id
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  if old.purged_at is not null and (new.purged_at is null or new.deleted_at is distinct from old.deleted_at) then
    raise exception 'file % was purged from storage and cannot be restored', old.id
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  if old.thumbnail_status = 'ready'
     and (new.thumbnail_key is distinct from old.thumbnail_key
          or new.thumbnail_bytes is distinct from old.thumbnail_bytes) then
    raise exception 'file % already has a thumbnail', old.id
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- The worker's new turns: closing a month's statements, checking companies'
-- own keys (both nightly) and moving files between accounts (every minute).
-- ---------------------------------------------------------------------------

INSERT INTO scheduled_task_runs (task, last_run_at) VALUES
    ('storage.statements', '1970-01-01 00:00:00+00'),
    ('storage.account_check', '1970-01-01 00:00:00+00'),
    ('storage.move', '1970-01-01 00:00:00+00');
