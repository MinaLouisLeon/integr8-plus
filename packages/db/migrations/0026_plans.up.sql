-- 0026 — subscription plans staff create, rename and delete.
--
-- There were always four plans, fixed by a check on every table that names
-- one. Now `plan_allowances` is the list of plans: a row is a plan, with a name
-- in English (and Arabic if given) that staff may change. The key never
-- changes, so companies, subscriptions and history keep pointing at it.
--
-- A plan may be deleted only if no company ever had it. `first_used_at` is set
-- the first time a company or a subscription takes the plan, and never
-- cleared, so moving every company off a plan does not make it deletable. The
-- four plans that came with the product are `built_in` and are never deleted.
-- The checks are replaced by foreign keys, so a company cannot name a plan that
-- does not exist; a plan's assistant policy goes with it.

ALTER TABLE plan_allowances
    ADD COLUMN name_en text,
    ADD COLUMN name_ar text,
    ADD COLUMN built_in boolean DEFAULT false NOT NULL,
    ADD COLUMN first_used_at timestamp with time zone,
    ADD COLUMN created_at timestamp with time zone DEFAULT now() NOT NULL,
    ADD COLUMN created_by uuid;

UPDATE plan_allowances SET built_in = true, name_en = initcap(plan), name_ar = CASE plan
    WHEN 'trial' THEN 'التجريبية'
    WHEN 'starter' THEN 'المبتدئة'
    WHEN 'standard' THEN 'القياسية'
    WHEN 'enterprise' THEN 'المؤسسات'
END;

UPDATE plan_allowances p SET first_used_at = now()
WHERE EXISTS (SELECT 1 FROM tenants t WHERE t.plan = p.plan)
   OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.plan = p.plan);

ALTER TABLE plan_allowances
    ALTER COLUMN name_en SET NOT NULL,
    DROP CONSTRAINT plan_allowances_plan_known,
    ADD CONSTRAINT plan_allowances_plan_shape CHECK ((plan ~ '^[a-z][a-z0-9_]{1,39}$'::text)),
    ADD CONSTRAINT plan_allowances_name_en_sane CHECK (((char_length(btrim(name_en)) >= 1) AND (char_length(name_en) <= 60))),
    ADD CONSTRAINT plan_allowances_name_ar_sane CHECK (((name_ar IS NULL) OR ((char_length(btrim(name_ar)) >= 1) AND (char_length(name_ar) <= 60))));

-- Two plans with the same name would be told apart only by their key, which
-- nobody sees.
CREATE UNIQUE INDEX plan_allowances_name_en_unique ON plan_allowances (lower(btrim(name_en)));

ALTER TABLE tenants
    DROP CONSTRAINT tenants_plan_known,
    ADD CONSTRAINT tenants_plan_fk FOREIGN KEY (plan) REFERENCES plan_allowances(plan);

ALTER TABLE subscriptions
    DROP CONSTRAINT subscriptions_plan_known,
    ADD CONSTRAINT subscriptions_plan_fk FOREIGN KEY (plan) REFERENCES plan_allowances(plan);

ALTER TABLE ai_plan_policies
    DROP CONSTRAINT ai_plan_policies_plan_known,
    ADD CONSTRAINT ai_plan_policies_plan_fk FOREIGN KEY (plan) REFERENCES plan_allowances(plan) ON DELETE CASCADE;

CREATE INDEX tenants_plan_idx ON tenants (plan);
CREATE INDEX subscriptions_plan_idx ON subscriptions (plan);

-- A plan is "used" from the first time anything names it. Runs as the caller:
-- only the platform role and the owner write companies and subscriptions, and
-- both may update plans.
CREATE FUNCTION public.plan_allowances_mark_used() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
begin
  update plan_allowances
     set first_used_at = now()
   where plan = new.plan and first_used_at is null;
  return null;
end;
$$;

CREATE TRIGGER tenants_plan_used AFTER INSERT OR UPDATE OF plan ON tenants
    FOR EACH ROW EXECUTE FUNCTION public.plan_allowances_mark_used();
CREATE TRIGGER subscriptions_plan_used AFTER INSERT OR UPDATE OF plan ON subscriptions
    FOR EACH ROW EXECUTE FUNCTION public.plan_allowances_mark_used();

-- The API refuses these deletes with a reason; this is the backstop.
CREATE FUNCTION public.plan_allowances_guard_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
begin
  if old.built_in then
    raise exception 'Plan % came with the product and is never deleted', old.plan
      using errcode = 'check_violation';
  end if;
  if old.first_used_at is not null then
    raise exception 'Plan % has been used by a company and is never deleted', old.plan
      using errcode = 'check_violation';
  end if;
  return old;
end;
$$;

CREATE TRIGGER plan_allowances_guard_delete BEFORE DELETE ON plan_allowances
    FOR EACH ROW EXECUTE FUNCTION public.plan_allowances_guard_delete();

COMMENT ON COLUMN plan_allowances.name_en IS 'What staff and companies see; staff may rename. The key (plan) never changes.';
COMMENT ON COLUMN plan_allowances.built_in IS 'One of the four plans the product came with: never deleted.';
COMMENT ON COLUMN plan_allowances.first_used_at IS 'When a company or subscription first took this plan; set once, never cleared. A plan with it set is never deleted.';
