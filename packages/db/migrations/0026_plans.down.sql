-- 0026 down: back to the four fixed plans.
--
-- Companies and subscriptions on a plan staff created are moved to the trial
-- plan, since the fixed list has no room for theirs; the created plans and
-- their assistant policies are deleted.

DROP TRIGGER tenants_plan_used ON tenants;
DROP TRIGGER subscriptions_plan_used ON subscriptions;
DROP FUNCTION public.plan_allowances_mark_used();
DROP TRIGGER plan_allowances_guard_delete ON plan_allowances;
DROP FUNCTION public.plan_allowances_guard_delete();

DROP INDEX tenants_plan_idx;
DROP INDEX subscriptions_plan_idx;

ALTER TABLE tenants DROP CONSTRAINT tenants_plan_fk;
ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_plan_fk;
ALTER TABLE ai_plan_policies DROP CONSTRAINT ai_plan_policies_plan_fk;

UPDATE tenants SET plan = 'trial' WHERE NOT (plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text]));
UPDATE subscriptions SET plan = 'trial' WHERE NOT (plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text]));
DELETE FROM ai_plan_policies WHERE NOT (plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text]));
DELETE FROM plan_allowances WHERE NOT (plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text]));

DROP INDEX plan_allowances_name_en_unique;

ALTER TABLE plan_allowances
    DROP CONSTRAINT plan_allowances_plan_shape,
    DROP CONSTRAINT plan_allowances_name_en_sane,
    DROP CONSTRAINT plan_allowances_name_ar_sane,
    DROP COLUMN name_en,
    DROP COLUMN name_ar,
    DROP COLUMN built_in,
    DROP COLUMN first_used_at,
    DROP COLUMN created_at,
    DROP COLUMN created_by,
    ADD CONSTRAINT plan_allowances_plan_known CHECK ((plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text])));

ALTER TABLE tenants ADD CONSTRAINT tenants_plan_known CHECK ((plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text])));
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_plan_known CHECK ((plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text])));
ALTER TABLE ai_plan_policies ADD CONSTRAINT ai_plan_policies_plan_known CHECK ((plan = ANY (ARRAY['trial'::text, 'starter'::text, 'standard'::text, 'enterprise'::text])));
