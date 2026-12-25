-- 0025 down: back to one claim per form action, with no closed months.
--
-- Claims made per line, and their revisions, do not fit the older shape (one
-- claim per submission and action). They are kept, as every claim is, but no
-- longer name the submission they came from; the guard is held off for that
-- one change, since nothing else about them moves.

DROP TRIGGER hr_expense_claims_month_open ON hr_expense_claims;
DROP FUNCTION public.hr_expense_claims_month_open();

DROP TABLE expense_month_exports;
DROP FUNCTION public.expense_month_exports_frozen();
DROP TABLE expense_months;

-- The outcomes of expense-lines actions have no kind in the older shape; the
-- claims they made stay, and only the record of the action's outcome goes
-- (the guard that keeps outcomes is held off for that one change).
ALTER TABLE submission_action_results DISABLE TRIGGER submission_action_results_guard;
DELETE FROM submission_action_results WHERE kind = 'expense_lines';
ALTER TABLE submission_action_results ENABLE TRIGGER submission_action_results_guard;

ALTER TABLE submission_action_results
    DROP CONSTRAINT submission_action_results_kind_known,
    DROP CONSTRAINT submission_action_results_pairing,
    ADD CONSTRAINT submission_action_results_kind_known CHECK ((kind = ANY (ARRAY['expense_claim'::text, 'open_form'::text]))),
    ADD CONSTRAINT submission_action_results_pairing CHECK ((((outcome = 'made'::text) = ((claim_id IS NOT NULL) OR (link_id IS NOT NULL))) AND ((claim_id IS NULL) OR (kind = 'expense_claim'::text)) AND ((link_id IS NULL) OR (kind = 'open_form'::text)) AND ((outcome = 'failed'::text) = (reason_code IS NOT NULL)) AND ((reason_code IS NULL) = (reason IS NULL)) AND ((reason IS NULL) OR (char_length(reason) <= 1000))));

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
      new.description, new.submitted_at, new.client_action_id, new.submission_id, new.form_action_id)
     is distinct from
     (old.claimant_id, old.category_id, old.work_order_id, old.spent_on, old.amount, old.currency,
      old.description, old.submitted_at, old.client_action_id, old.submission_id, old.form_action_id) then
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

ALTER TABLE hr_expense_claims DROP CONSTRAINT hr_expense_claims_form_entry_shape;
ALTER TABLE hr_expense_claims DISABLE TRIGGER hr_expense_claims_guard;
UPDATE hr_expense_claims
   SET submission_id = NULL, form_action_id = NULL
 WHERE form_entry_id IS NOT NULL OR replaces_claim_id IS NOT NULL;
ALTER TABLE hr_expense_claims ENABLE TRIGGER hr_expense_claims_guard;

DROP INDEX hr_expense_claims_spent_on;
DROP INDEX hr_expense_claims_replaced_once;
DROP INDEX hr_expense_claims_form_action_unique;
CREATE UNIQUE INDEX hr_expense_claims_form_action_unique ON hr_expense_claims USING btree (tenant_id, submission_id, form_action_id) WHERE (submission_id IS NOT NULL);

ALTER TABLE hr_expense_claims
    DROP CONSTRAINT hr_expense_claims_replaces_fk,
    DROP CONSTRAINT hr_expense_claims_customer_fk,
    DROP CONSTRAINT hr_expense_claims_not_replacing_itself,
    DROP COLUMN replaces_claim_id,
    DROP COLUMN customer_id,
    DROP COLUMN form_entry_id;
