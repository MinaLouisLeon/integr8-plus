-- 0029 — monthly forms: one sheet per person per month (P49).
--
-- A form may be filled once per person per month instead of once per filling
-- (`forms.period = 'month'`). Each person then has one sheet for the month, a
-- submission with `period_start` set to the first day of that month in the
-- company's time zone. It stays a draft while the month runs (no new status, so
-- nothing that reads `status` meets a value it does not know), the office reads
-- it (the API's rule, D1), and the worker submits it when the month ends
-- (`forms.close_months`), noting how many answers were missing (D3).
--
-- One sheet per person per month is the unique index below, whatever devices
-- do: the sheet's id is also worked out the same way everywhere (a UUID version
-- 5 of company, form, person and month), so a second device names the same row.
--
-- A monthly form is never one of a job's forms (D7): a job is one visit and a
-- sheet is one month. The triggers keep it off job types and jobs, and a sheet
-- carries no job or asset.

ALTER TABLE forms
    ADD COLUMN period text,
    ADD CONSTRAINT forms_period_known CHECK ((period IS NULL) OR (period = 'month'::text));

COMMENT ON COLUMN forms.period IS 'How often each person fills it (0029, P49): null for every filling its own record, ''month'' for one sheet per person per calendar month in the company''s time zone. Not versioned, like fill_roles; set by staff only while the form has no submissions.';

ALTER TABLE submissions
    ADD COLUMN period_start date,
    ADD COLUMN missing_at_close integer,
    ADD CONSTRAINT submissions_period_start_first_day CHECK ((period_start IS NULL) OR (EXTRACT(day FROM period_start) = (1)::numeric)),
    ADD CONSTRAINT submissions_period_not_on_job CHECK ((period_start IS NULL) OR ((work_order_id IS NULL) AND (asset_id IS NULL))),
    ADD CONSTRAINT submissions_missing_at_close_shape CHECK ((missing_at_close IS NULL) OR ((missing_at_close >= 0) AND (period_start IS NOT NULL) AND (status <> 'draft'::text)));

COMMENT ON COLUMN submissions.period_start IS 'For a sheet of a monthly form (0029, P49): the first day of the month it is for, in the company''s time zone. Null for every other submission. One per form, person and month (submissions_monthly_sheet_unique).';

COMMENT ON COLUMN submissions.missing_at_close IS 'How many answers the form still needed when the month''s end closed the sheet (0029, D3). Null when its person sent it, or for any other submission.';

CREATE UNIQUE INDEX submissions_monthly_sheet_unique
    ON submissions (tenant_id, form_id, submitted_by, period_start)
    WHERE (period_start IS NOT NULL);

-- What the worker reads each hour: the sheets still open.
CREATE INDEX submissions_open_sheets
    ON submissions (period_start)
    WHERE ((period_start IS NOT NULL) AND (status = 'draft'::text));

-- A sheet belongs to a monthly form, and a monthly form is filled only as sheets.
CREATE FUNCTION public.submissions_period_matches_form() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  form_period text;
BEGIN
  SELECT f.period INTO form_period
    FROM public.forms f
   WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.form_id;
  IF coalesce(form_period = 'month', false) <> (NEW.period_start IS NOT NULL) THEN
    RAISE EXCEPTION 'A sheet of a monthly form has its month, and only such a sheet does'
      USING errcode = 'check_violation', constraint = 'submissions_period_matches_form';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER submissions_period_matches_form
    BEFORE INSERT ON submissions
    FOR EACH ROW EXECUTE FUNCTION public.submissions_period_matches_form();

-- The month of a sheet never moves.
CREATE FUNCTION public.submissions_period_fixed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.period_start IS DISTINCT FROM OLD.period_start THEN
    RAISE EXCEPTION 'The month of a sheet cannot change'
      USING errcode = 'check_violation', constraint = 'submissions_period_fixed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER submissions_period_fixed
    BEFORE UPDATE OF period_start ON submissions
    FOR EACH ROW EXECUTE FUNCTION public.submissions_period_fixed();

-- A form's period changes only while nobody has filled it, and a monthly form is
-- never one of a job type's or a job's forms (D7).
CREATE FUNCTION public.forms_period_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.period IS DISTINCT FROM OLD.period THEN
    IF EXISTS (SELECT 1 FROM public.submissions s WHERE s.tenant_id = NEW.tenant_id AND s.form_id = NEW.id) THEN
      RAISE EXCEPTION 'How often a form is filled cannot change once it has been filled'
        USING errcode = 'check_violation', constraint = 'forms_period_frozen';
    END IF;
    IF NEW.period IS NOT NULL AND (
         EXISTS (SELECT 1 FROM public.job_type_forms j WHERE j.tenant_id = NEW.tenant_id AND j.form_id = NEW.id)
      OR EXISTS (SELECT 1 FROM public.work_order_forms w WHERE w.tenant_id = NEW.tenant_id AND w.form_id = NEW.id)
    ) THEN
      RAISE EXCEPTION 'A form on job types or jobs cannot be filled monthly'
        USING errcode = 'check_violation', constraint = 'forms_period_not_on_jobs';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER forms_period_guard
    BEFORE UPDATE OF period ON forms
    FOR EACH ROW EXECUTE FUNCTION public.forms_period_guard();

CREATE FUNCTION public.job_forms_not_monthly() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.forms f WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.form_id AND f.period IS NOT NULL) THEN
    RAISE EXCEPTION 'A monthly form is never one of a job''s forms'
      USING errcode = 'check_violation', constraint = 'job_forms_not_monthly';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_type_forms_not_monthly
    BEFORE INSERT OR UPDATE OF form_id ON job_type_forms
    FOR EACH ROW EXECUTE FUNCTION public.job_forms_not_monthly();

CREATE TRIGGER work_order_forms_not_monthly
    BEFORE INSERT OR UPDATE OF form_id ON work_order_forms
    FOR EACH ROW EXECUTE FUNCTION public.job_forms_not_monthly();

-- A sheet may be opened by several forms' actions over its month (D4), so a
-- submission is the target of more than one link when, and only when, it is a
-- sheet. Every other submission keeps a single "opened from".
ALTER TABLE submission_links DROP CONSTRAINT submission_links_to_unique;

CREATE FUNCTION public.submission_links_one_opener() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM public.submission_links l
        WHERE l.tenant_id = NEW.tenant_id AND l.to_submission_id = NEW.to_submission_id
          AND l.id <> NEW.id)
     AND NOT EXISTS (
       SELECT 1 FROM public.submissions s
        WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.to_submission_id
          AND s.period_start IS NOT NULL)
  THEN
    RAISE EXCEPTION 'Submission % was already opened by another form', NEW.to_submission_id
      USING errcode = 'unique_violation', constraint = 'submission_links_to_unique';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER submission_links_one_opener
    BEFORE INSERT OR UPDATE OF to_submission_id ON submission_links
    FOR EACH ROW EXECUTE FUNCTION public.submission_links_one_opener();

-- Trigger functions run as the table's triggers whoever writes; nobody calls them.
REVOKE ALL ON FUNCTION public.submissions_period_matches_form() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submissions_period_fixed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.forms_period_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.job_forms_not_monthly() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submission_links_one_opener() FROM PUBLIC;

-- The worker closes the month's sheets once an hour, one worker at a time.
INSERT INTO scheduled_task_runs (task, last_run_at, last_finished_at, claimed_by, last_error)
VALUES ('forms.close_months', '1970-01-01 00:00:00+00', NULL, NULL, NULL);
