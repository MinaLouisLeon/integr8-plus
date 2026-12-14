-- 0025 — the daily expense form: expense lines, revisions and closed months.
--
-- A form's `expense_lines` action makes one claim per entry of a repeating
-- section, so a claim now names the entry it came from as well as the
-- submission and action. A person may change a line while it waits: the claim
-- is withdrawn and a new one made that names it (`replaces_claim_id`), so every
-- version stays. A claim may also name a customer.
--
-- A month of expenses is closed by a reviewer once every claim in it has been
-- decided (`expense_months`); a closed month takes no new or changed claims
-- until it is reopened, with a reason. Each close keeps the Excel file it made
-- (`expense_month_exports`), so the month's figures can be downloaded later as
-- they were when it closed.

-- ---------------------------------------------------------------------------
-- Claims: the entry, the customer, the claim replaced
-- ---------------------------------------------------------------------------

ALTER TABLE hr_expense_claims
    ADD COLUMN form_entry_id text,
    ADD COLUMN customer_id uuid,
    ADD COLUMN replaces_claim_id uuid,
    ADD CONSTRAINT hr_expense_claims_form_entry_shape CHECK (
        (form_entry_id IS NULL)
        OR ((submission_id IS NOT NULL) AND (form_entry_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'::text))),
    ADD CONSTRAINT hr_expense_claims_not_replacing_itself CHECK ((replaces_claim_id IS NULL) OR (replaces_claim_id <> id)),
    ADD CONSTRAINT hr_expense_claims_customer_fk FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id),
    ADD CONSTRAINT hr_expense_claims_replaces_fk FOREIGN KEY (tenant_id, replaces_claim_id) REFERENCES hr_expense_claims(tenant_id, id);

-- A form action made one claim per submission before; now one per entry too.
-- Only the first version of a line is unique: its revisions carry the same
-- submission, action and entry, and point at the claim they replace instead.
DROP INDEX hr_expense_claims_form_action_unique;
CREATE UNIQUE INDEX hr_expense_claims_form_action_unique
    ON hr_expense_claims USING btree (tenant_id, submission_id, form_action_id, (COALESCE(form_entry_id, ''::text)))
    WHERE (submission_id IS NOT NULL) AND (replaces_claim_id IS NULL);

-- A claim is replaced once: a line's history is a chain, never a fork.
CREATE UNIQUE INDEX hr_expense_claims_replaced_once
    ON hr_expense_claims USING btree (tenant_id, replaces_claim_id)
    WHERE (replaces_claim_id IS NOT NULL);

-- For the month's review and its export.
CREATE INDEX hr_expense_claims_spent_on ON hr_expense_claims USING btree (tenant_id, spent_on);

COMMENT ON COLUMN hr_expense_claims.form_entry_id IS 'The entry of the repeating section an expense_lines action made this claim from (0025). Fixed at insert.';
COMMENT ON COLUMN hr_expense_claims.replaces_claim_id IS 'The claim this one replaced when its claimant changed a waiting line (0025); that claim is withdrawn.';

-- The guard, with the three new columns among those a submitted claim never changes.
CREATE OR REPLACE FUNCTION public.hr_expense_claims_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
begin
  if tg_op = 'DELETE' then
    if integr8_purging(old.tenant_id) then
      return old;
    end if;
    raise exception 'An expense claim is never deleted'
      using errcode = 'check_violation', constraint = 'hr_expense_claims_frozen';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'submitted' then
      raise exception 'An expense claim starts submitted'
        using errcode = 'check_violation', constraint = 'hr_expense_claims_transition';
    end if;
    if new.approved_amount is not null or new.amount_note is not null then
      raise exception 'An approved amount is set when approving'
        using errcode = 'check_violation', constraint = 'hr_expense_claims_frozen';
    end if;
    return new;
  end if;
  if (new.claimant_id, new.category_id, new.work_order_id, new.spent_on, new.amount, new.currency,
      new.description, new.submitted_at, new.client_action_id, new.submission_id, new.form_action_id,
      new.form_entry_id, new.customer_id, new.replaces_claim_id)
     is distinct from
     (old.claimant_id, old.category_id, old.work_order_id, old.spent_on, old.amount, old.currency,
      old.description, old.submitted_at, old.client_action_id, old.submission_id, old.form_action_id,
      old.form_entry_id, old.customer_id, old.replaces_claim_id) then
    raise exception 'A submitted claim does not change; withdraw it and claim again'
      using errcode = 'check_violation', constraint = 'hr_expense_claims_frozen';
  end if;
  if (new.approved_amount, new.amount_note) is distinct from (old.approved_amount, old.amount_note)
     and not (old.status = 'submitted' and new.status = 'approved') then
    raise exception 'An approved amount is set when approving and never changes'
      using errcode = 'check_violation', constraint = 'hr_expense_claims_frozen';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'submitted' and new.status in ('approved', 'rejected', 'withdrawn'))
    or (old.status = 'approved' and new.status = 'paid')) then
    raise exception 'An expense claim cannot go from % to %', old.status, new.status
      using errcode = 'check_violation', constraint = 'hr_expense_claims_transition';
  end if;
  if old.status in ('rejected', 'withdrawn', 'paid') then
    raise exception 'A settled claim does not change'
      using errcode = 'check_violation', constraint = 'hr_expense_claims_frozen';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Form action outcomes: `expense_lines` records its claims on the claims
-- ---------------------------------------------------------------------------

ALTER TABLE submission_action_results
    DROP CONSTRAINT submission_action_results_kind_known,
    DROP CONSTRAINT submission_action_results_pairing,
    ADD CONSTRAINT submission_action_results_kind_known CHECK ((kind = ANY (ARRAY['expense_claim'::text, 'open_form'::text, 'expense_lines'::text]))),
    -- An expense_lines outcome names no single claim: its claims name it
    -- (submission, action and entry on each claim).
    ADD CONSTRAINT submission_action_results_pairing CHECK (
        (((outcome = 'made'::text) AND (kind <> 'expense_lines'::text)) = ((claim_id IS NOT NULL) OR (link_id IS NOT NULL)))
        AND ((claim_id IS NULL) OR (kind = 'expense_claim'::text))
        AND ((link_id IS NULL) OR (kind = 'open_form'::text))
        AND ((outcome = 'failed'::text) = (reason_code IS NOT NULL))
        AND ((reason_code IS NULL) = (reason IS NULL))
        AND ((reason IS NULL) OR (char_length(reason) <= 1000)));

-- ---------------------------------------------------------------------------
-- Months
-- ---------------------------------------------------------------------------

CREATE TABLE expense_months (
    tenant_id uuid NOT NULL,
    -- The first day of the month, in the company's own calendar.
    month date NOT NULL,
    closed_at timestamp with time zone,
    closed_by uuid,
    reopened_at timestamp with time zone,
    reopened_by uuid,
    reopen_reason text,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT expense_months_first_day CHECK ((EXTRACT(day FROM month) = (1)::numeric)),
    CONSTRAINT expense_months_closed_pairing CHECK (((closed_at IS NULL) = (closed_by IS NULL))),
    CONSTRAINT expense_months_reopened_pairing CHECK ((((reopened_at IS NULL) = (reopened_by IS NULL)) AND ((reopened_at IS NULL) = (reopen_reason IS NULL)))),
    CONSTRAINT expense_months_reason_present CHECK (((reopen_reason IS NULL) OR ((btrim(reopen_reason) <> ''::text) AND (char_length(reopen_reason) <= 1000)))),
    CONSTRAINT expense_months_version_positive CHECK ((version > 0)),
    CONSTRAINT expense_months_pkey PRIMARY KEY (tenant_id, month),
    CONSTRAINT expense_months_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    CONSTRAINT expense_months_closed_by_fk FOREIGN KEY (tenant_id, closed_by) REFERENCES tenant_users(tenant_id, user_id),
    CONSTRAINT expense_months_reopened_by_fk FOREIGN KEY (tenant_id, reopened_by) REFERENCES tenant_users(tenant_id, user_id)
);

COMMENT ON TABLE expense_months IS 'A month of expense claims a reviewer closed (0025). A row with closed_at set takes no new or changed claims dated in it; reopening clears closed_at and says why.';

CREATE TRIGGER expense_months_set_updated_at BEFORE UPDATE ON expense_months FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE expense_month_exports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    month date NOT NULL,
    made_by uuid NOT NULL,
    made_at timestamp with time zone DEFAULT now() NOT NULL,
    file_name text NOT NULL,
    content bytea NOT NULL,
    byte_size integer NOT NULL,
    CONSTRAINT expense_month_exports_size CHECK (((byte_size = octet_length(content)) AND (byte_size <= 52428800))),
    CONSTRAINT expense_month_exports_file_name_present CHECK (((btrim(file_name) <> ''::text) AND (char_length(file_name) <= 200))),
    CONSTRAINT expense_month_exports_pkey PRIMARY KEY (id),
    CONSTRAINT expense_month_exports_tenant_id_unique UNIQUE (tenant_id, id),
    CONSTRAINT expense_month_exports_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT,
    CONSTRAINT expense_month_exports_month_fk FOREIGN KEY (tenant_id, month) REFERENCES expense_months(tenant_id, month),
    CONSTRAINT expense_month_exports_made_by_fk FOREIGN KEY (tenant_id, made_by) REFERENCES tenant_users(tenant_id, user_id)
);

COMMENT ON TABLE expense_month_exports IS 'The Excel file each close of an expense month made (0025), kept as it was. Never changed; removed only with the company.';

CREATE INDEX expense_month_exports_month ON expense_month_exports USING btree (tenant_id, month, made_at DESC);

CREATE FUNCTION public.expense_month_exports_frozen() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
begin
  if tg_op = 'DELETE' and integr8_purging(old.tenant_id) then
    return old;
  end if;
  raise exception 'A month''s export is kept as it was made'
    using errcode = 'check_violation', constraint = 'expense_month_exports_frozen';
end;
$$;

CREATE TRIGGER expense_month_exports_frozen BEFORE DELETE OR UPDATE ON expense_month_exports FOR EACH ROW EXECUTE FUNCTION expense_month_exports_frozen();

-- A closed month takes no new claim, and no claim dated in it changes its
-- status, except to be paid (approved claims are paid back after the month).
-- Closing takes the month's lock exclusively and every claim write takes it
-- shared, so a claim written while a month is being closed either finishes
-- first (and is counted) or waits and is refused.
CREATE FUNCTION public.hr_expense_claims_month_open() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
declare
  first_day date := date_trunc('month', new.spent_on)::date;
begin
  if tg_op = 'UPDATE' and (new.status is not distinct from old.status or new.status = 'paid') then
    return new;
  end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('expense_month:' || new.tenant_id::text || ':' || first_day::text, 0));
  if exists (
    select 1 from expense_months m
     where m.tenant_id = new.tenant_id and m.month = first_day and m.closed_at is not null
  ) then
    raise exception 'The expenses of % are closed', to_char(first_day, 'YYYY-MM')
      using errcode = 'check_violation', constraint = 'expense_month_closed';
  end if;
  return new;
end;
$$;

CREATE TRIGGER hr_expense_claims_month_open BEFORE INSERT OR UPDATE OF status ON hr_expense_claims FOR EACH ROW EXECUTE FUNCTION hr_expense_claims_month_open();

ALTER TABLE expense_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_month_exports ENABLE ROW LEVEL SECURITY;

CREATE POLICY expense_months_isolation ON expense_months TO integr8_app USING ((tenant_id = app_current_tenant_id())) WITH CHECK ((tenant_id = app_current_tenant_id()));
CREATE POLICY expense_month_exports_isolation ON expense_month_exports TO integr8_app USING ((tenant_id = app_current_tenant_id())) WITH CHECK ((tenant_id = app_current_tenant_id()));

GRANT SELECT,INSERT,UPDATE ON TABLE expense_months TO integr8_app;
GRANT SELECT,INSERT ON TABLE expense_month_exports TO integr8_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE expense_months TO integr8_platform;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE expense_month_exports TO integr8_platform;
