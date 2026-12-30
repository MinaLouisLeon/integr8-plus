-- 0031 — a company's demo.
--
-- Between setup and publishing, a real company may be shown to its people as a
-- demo: they use the company's own apps with made-up sign-ins, and nobody real
-- is invited. When the demo ends, everything they did is cleared and the
-- company goes back to setup, ready for its real people and publishing.
--
-- What is cleared is decided table by table (`demo_table_rules`):
--
--   keep     the company's setup and Integr8's own records: left as they are
--            when the demo ends, so what staff changed after hearing the
--            company's feedback stays;
--   restore  the company's records: copied to `demo_snapshots` when the demo
--            starts, and put back exactly when it ends, number counters
--            included. A customer or price list added in setup survives, and
--            everything added in the demo goes;
--   clear    working state (sessions, queued jobs, the sync log): emptied;
--   files    the media ledger: files added in the demo that no kept record
--            uses are marked deleted and due at once, and the media sweep
--            removes the objects and marks them purged, as for any deletion.
--
-- A company table with no rule stops a demo from starting or ending, and the
-- schema-invariant suite fails on it: a migration that adds a company table
-- adds its rule.

ALTER TABLE tenants
    DROP CONSTRAINT tenants_phase,
    ADD COLUMN demo_started_at timestamp with time zone,
    ADD COLUMN demo_ends_at timestamp with time zone,
    ADD COLUMN demo_ended_at timestamp with time zone,
    ADD CONSTRAINT tenants_phase CHECK (phase IN ('setup', 'demo', 'published')),
    ADD CONSTRAINT tenants_test_never_demo CHECK (NOT (is_test AND phase = 'demo')),
    ADD CONSTRAINT tenants_demo_has_end CHECK ((phase = 'demo') = (demo_ends_at IS NOT NULL));

COMMENT ON COLUMN tenants.phase IS '`setup` while it is being set up (P46; the developer MCP server may reach it, invitations are held), `demo` while its people try it with made-up sign-ins (0031), or `published` (in use). Test companies stay `setup`.';
COMMENT ON COLUMN tenants.demo_ends_at IS 'While in a demo: the moment the company becomes read-only. Nothing is cleared by itself.';
COMMENT ON COLUMN tenants.demo_ended_at IS 'When its last demo was cleared. Set only by end_company_demo(); the developer MCP server may publish only a company that has it.';

ALTER TABLE tenant_users ADD COLUMN demo_account boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN tenant_users.demo_account IS 'A made-up person of a demo (0031): holds no seat, and is deleted with its sign-in account when the demo ends.';

CREATE TABLE demo_table_rules (
    table_name text PRIMARY KEY,
    rule text NOT NULL,
    CONSTRAINT demo_table_rules_rule CHECK (rule IN ('keep', 'restore', 'clear', 'files'))
);

ALTER TABLE demo_table_rules ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE demo_table_rules TO integr8_platform;
COMMENT ON TABLE demo_table_rules IS 'What ending a demo does with each company table (0031). A migration that adds a company table adds its row.';

INSERT INTO demo_table_rules (table_name, rule)
SELECT name, 'keep' FROM unnest(ARRAY[
    -- The company's setup.
    'tenant_settings', 'tenant_feature_flags', 'tenant_roles', 'invitations',
    'qualification_types', 'job_types', 'job_type_forms', 'job_type_qualifications', 'deadline_rules',
    'forms', 'form_versions', 'document_templates',
    'crm_pipelines', 'crm_pipeline_stages',
    'erp_ledger_accounts', 'erp_ledger_settings', 'erp_finance_settings', 'erp_asset_settings',
    'hr_expense_categories', 'hr_payroll_rule_sets',
    'eta_settings', 'eta_unit_types', 'eta_tax_mappings', 'eta_schemas',
    -- Integr8's records about the company.
    'website_keys', 'subscriptions', 'announcements', 'ai_tenant_policies', 'ai_cost_periods',
    'tenant_storage', 'tenant_storage_accounts', 'tenant_storage_samples', 'tenant_storage_usage',
    'storage_moves', 'storage_reconciliations', 'storage_statements',
    -- Unconfirmed uploads run out on their own, and the sweep removes the objects.
    'upload_intents',
    'demo_snapshots'
]) AS name;

INSERT INTO demo_table_rules (table_name, rule)
SELECT name, 'clear' FROM unnest(ARRAY[
    'sessions', 'refresh_tokens', 'offline_grants', 'push_devices',
    'jobs', 'idempotency_keys', 'sync_touches', 'sync_log_marks', 'sync_reports', 'test_outbox'
]) AS name;

INSERT INTO demo_table_rules (table_name, rule) VALUES ('files', 'files');

INSERT INTO demo_table_rules (table_name, rule)
SELECT name, 'restore' FROM unnest(ARRAY[
    'ai_action_events', 'ai_action_proposals', 'ai_conversations', 'ai_member_cost_periods',
    'ai_member_limits', 'ai_message_reservations', 'ai_messages', 'ai_provider_calls',
    'ai_token_periods', 'ai_usage_periods',
    'assembly_reference_counters', 'asset_reference_counters', 'attachments', 'audit_log',
    'crm_activities', 'crm_activity_customers', 'crm_activity_leads', 'crm_activity_opportunities',
    'crm_leads', 'crm_opportunities', 'crm_opportunity_amounts', 'crm_opportunity_events',
    'crm_quote_lines', 'crm_quotes', 'customer_contacts', 'customers',
    'document_field_values', 'documents',
    'erp_assembly_orders', 'erp_asset_events', 'erp_assets', 'erp_bom_components', 'erp_boms',
    'erp_credit_note_lines', 'erp_credit_notes', 'erp_goods_receipt_lines', 'erp_goods_receipts',
    'erp_invoice_lines', 'erp_invoices', 'erp_item_categories', 'erp_items',
    'erp_journal_lines', 'erp_journals', 'erp_ledger_period_events', 'erp_ledger_periods',
    'erp_ledger_postings', 'erp_ledger_year_closes', 'erp_mrp_plans', 'erp_mrp_suggestions',
    'erp_payment_allocations', 'erp_payment_receipts', 'erp_payment_reversals',
    'erp_purchase_order_counters', 'erp_purchase_order_lines', 'erp_purchase_orders',
    'erp_reorder_levels', 'erp_sales_deliveries', 'erp_sales_delivery_lines',
    'erp_sales_order_lines', 'erp_sales_order_work_orders', 'erp_sales_orders',
    'erp_stock_balances', 'erp_stock_count_lines', 'erp_stock_counts', 'erp_stock_locations',
    'erp_stock_lot_balances', 'erp_stock_lots', 'erp_stock_movements',
    'erp_supplier_prices', 'erp_suppliers', 'erp_van_request_lines', 'erp_van_requests',
    'erp_work_order_assets', 'erp_work_order_materials', 'erp_work_order_purchases',
    'eta_attempts', 'eta_documents', 'eta_item_codes', 'eta_receivers', 'eta_signing_requests',
    'expense_month_exports', 'expense_months', 'expense_reference_counters',
    'finance_document_counters',
    'hr_employees', 'hr_expense_claims', 'hr_pay_terms', 'hr_payroll_lines', 'hr_payroll_runs',
    -- Its key to the audit line that recorded it; the platform audit log keeps the history.
    'impersonation_grants',
    'imports', 'journal_reference_counters', 'maintenance_occurrences', 'maintenance_plans',
    'member_grants', 'member_qualifications', 'sales_document_counters', 'saved_views',
    'service_contract_assets', 'service_contract_counters', 'service_contract_job_types',
    'service_contract_sites', 'service_contracts', 'shifts', 'sites',
    'submission_action_results', 'submission_events', 'submission_file_uses', 'submission_links',
    'submission_values', 'submissions', 'tenant_users',
    'work_order_assignments', 'work_order_checklist_items', 'work_order_comments',
    'work_order_counters', 'work_order_coverage', 'work_order_deadlines', 'work_order_events',
    'work_order_forms', 'work_order_qualification_overrides', 'work_order_qualifications',
    'work_order_visit_assignees', 'work_order_visits', 'work_orders'
]) AS name;

CREATE TABLE demo_snapshots (
    tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
    table_name text NOT NULL,
    position bigint NOT NULL,
    record jsonb NOT NULL,
    PRIMARY KEY (tenant_id, table_name, position)
);

ALTER TABLE demo_snapshots ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE demo_snapshots TO integr8_platform;
COMMENT ON TABLE demo_snapshots IS 'A company''s records as they were when its demo started (0031), one row each, put back when it ends. Written only by start_company_demo(); platform-level, never reached by the runtime role.';

-- Every company table, as purge_tenant() finds them; refuses one with no rule.
CREATE FUNCTION public.demo_assert_rules() RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'public'
    AS $$
declare
  missing text;
begin
  select string_agg(distinct child.relname::text, ', ')
    into missing
    from pg_constraint con
    join pg_class child on child.oid = con.conrelid
    join pg_class parent on parent.oid = con.confrelid
    join pg_attribute att on att.attrelid = child.oid and att.attnum = any (con.conkey)
   where con.contype = 'f'
     and parent.relname = 'tenants'
     and parent.relnamespace = 'public'::regnamespace
     and child.relnamespace = 'public'::regnamespace
     and not child.relispartition
     and att.attname = 'tenant_id'
     and not exists (select 1 from public.demo_table_rules r where r.table_name = child.relname);
  if missing is not null then
    raise exception 'no demo rule for %', missing using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- Files added since the demo started that nothing kept refers to. A kept
-- record names a picture by id somewhere in its JSON (a PDF template's design,
-- a form's information block), so the whole record is searched.
CREATE FUNCTION public.demo_files_to_delete(p_tenant uuid) RETURNS SETOF uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  with kept as materialized (
    select t::text as body from public.tenant_settings t where t.tenant_id = p_tenant
    union all
    select d::text from public.document_templates d where d.tenant_id = p_tenant
    union all
    select f::text from public.forms f where f.tenant_id = p_tenant
    union all
    select v::text from public.form_versions v where v.tenant_id = p_tenant
  )
  select f.id
    from public.files f
   where f.tenant_id = p_tenant
     and f.purged_at is null
     and not exists (select 1 from public.demo_snapshots s
                      where s.tenant_id = p_tenant and s.table_name = 'files'
                        and s.record ->> 'id' = f.id::text)
     and not exists (select 1 from kept where position(f.id::text in kept.body) > 0);
$$;

CREATE FUNCTION public.start_company_demo(p_tenant uuid, p_ends_at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
declare
  company record;
  target  text;
begin
  select * into company from public.tenants where id = p_tenant for update;
  if company.id is null or company.deleted_at is not null or company.is_test or company.phase <> 'setup' then
    raise exception 'company % is not in setup', p_tenant using errcode = 'object_not_in_prerequisite_state';
  end if;
  if p_ends_at <= now() then
    raise exception 'a demo must end in the future' using errcode = 'check_violation';
  end if;
  perform public.demo_assert_rules();

  delete from public.demo_snapshots where tenant_id = p_tenant;
  for target in select r.table_name from public.demo_table_rules r where r.rule in ('restore', 'files') loop
    execute format(
      'insert into public.demo_snapshots (tenant_id, table_name, position, record)
       select $1, %L, row_number() over (), to_jsonb(t) from public.%I t where t.tenant_id = $1',
      target, target) using p_tenant;
  end loop;

  update public.tenants
     set phase = 'demo', demo_started_at = now(), demo_ends_at = p_ends_at, demo_ended_at = null
   where id = p_tenant;
end;
$$;

CREATE FUNCTION public.end_company_demo(p_tenant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    SET session_replication_role TO 'replica'
    AS $_$
declare
  company public.tenants%rowtype;
  target  record;
  key     record;
  columns text;
  broken  bigint;
begin
  select * into company from public.tenants where id = p_tenant for update;
  if company.id is null or company.deleted_at is not null or company.phase <> 'demo' then
    raise exception 'company % is not in a demo', p_tenant using errcode = 'object_not_in_prerequisite_state';
  end if;
  perform public.demo_assert_rules();

  -- Before the snapshot is used up: which files are the demo's.
  update public.files
     set deleted_at = coalesce(deleted_at, now()), purge_after = now()
   where tenant_id = p_tenant and id in (select public.demo_files_to_delete(p_tenant));
  -- And a file of the setup somebody deleted in the demo comes back; the media
  -- sweep leaves a company in a demo alone, so its object is still there.
  update public.files f
     set deleted_at = null, deleted_by = null, purge_after = null
    from public.demo_snapshots s
   where f.tenant_id = p_tenant and s.tenant_id = p_tenant and s.table_name = 'files'
     and s.record ->> 'id' = f.id::text
     and s.record ->> 'deleted_at' is null
     and f.deleted_at is not null and f.purged_at is null;

  for target in select r.table_name from public.demo_table_rules r where r.rule in ('restore', 'clear') loop
    execute format('delete from public.%I where tenant_id = $1', target.table_name) using p_tenant;
  end loop;

  -- Columns by name, so a release that added one while the demo ran leaves it
  -- its default. Generated columns are worked out again.
  for target in
    select s.table_name, (array_agg(s.record order by s.position))[1] as sample
      from public.demo_snapshots s
      join public.demo_table_rules r on r.table_name = s.table_name and r.rule = 'restore'
     where s.tenant_id = p_tenant
     group by s.table_name
  loop
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum)
      into columns
      from pg_attribute a
     where a.attrelid = format('public.%I', target.table_name)::regclass
       and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
       and target.sample ? a.attname;
    execute format(
      'insert into public.%1$I (%2$s) overriding system value
       select %2$s from (select (jsonb_populate_record(null::public.%1$I, s.record)).*
                           from public.demo_snapshots s
                          where s.tenant_id = $1 and s.table_name = %1$L
                          order by s.position) r',
      target.table_name, columns) using p_tenant;
  end loop;

  delete from public.demo_snapshots where tenant_id = p_tenant;

  -- Foreign keys were off, so every one of the company's is checked here: a
  -- broken one undoes the whole call.
  for key in
    select con.conname, c.relname as child, p.relname as parent,
           (select string_agg(format('c.%I is not null', a.attname), ' and ')
              from unnest(con.conkey) k(n) join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n) as present,
           (select string_agg(format('p.%I = c.%I', pa.attname, ca.attname), ' and ')
              from unnest(con.conkey, con.confkey) k(cn, pn)
              join pg_attribute ca on ca.attrelid = con.conrelid and ca.attnum = k.cn
              join pg_attribute pa on pa.attrelid = con.confrelid and pa.attnum = k.pn) as matches
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
      join pg_class p on p.oid = con.confrelid
      join public.demo_table_rules r on r.table_name = c.relname
     where con.contype = 'f' and con.conparentid = 0 and not c.relispartition
       and c.relnamespace = 'public'::regnamespace
       and p.relnamespace = 'public'::regnamespace
  loop
    execute format(
      'select count(*) from public.%I c where c.tenant_id = $1 and %s
          and not exists (select 1 from public.%I p where %s)',
      key.child, key.present, key.parent, key.matches) into broken using p_tenant;
    if broken > 0 then
      raise exception 'ending the demo would leave % rows of % pointing at nothing (%)', broken, key.child, key.conname
        using errcode = 'foreign_key_violation';
    end if;
  end loop;

  update public.tenants
     set phase = 'setup', demo_ends_at = null, demo_ended_at = now()
   where id = p_tenant;
end;
$_$;

COMMENT ON FUNCTION start_company_demo(uuid, timestamp with time zone) IS 'Copies a company''s records to demo_snapshots and starts its demo. Only from setup, never a test company.';
COMMENT ON FUNCTION end_company_demo(uuid) IS 'Clears everything a demo added, puts the snapshot back and returns the company to setup, all or nothing. Refuses a company that is not in a demo.';
COMMENT ON FUNCTION demo_files_to_delete(uuid) IS 'The files a company''s demo added that no kept record refers to.';

REVOKE ALL ON FUNCTION demo_assert_rules() FROM PUBLIC;
REVOKE ALL ON FUNCTION demo_files_to_delete(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION start_company_demo(uuid, timestamp with time zone) FROM PUBLIC;
REVOKE ALL ON FUNCTION end_company_demo(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION demo_files_to_delete(uuid), start_company_demo(uuid, timestamp with time zone), end_company_demo(uuid) TO integr8_platform;
