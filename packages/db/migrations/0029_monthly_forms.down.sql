-- 0029 down: monthly forms go back to being filled each time. Their sheets stay
-- as ordinary submissions (drafts and submitted ones alike), without their month.

DELETE FROM scheduled_task_runs WHERE task = 'forms.close_months';

-- A sheet opened by several forms keeps its first opener only.
DROP TRIGGER submission_links_one_opener ON submission_links;
DROP FUNCTION public.submission_links_one_opener();
-- An action's outcome that names a link about to go names the kept link to the
-- same sheet instead: it still says the action opened that sheet.
ALTER TABLE submission_action_results DISABLE TRIGGER submission_action_results_guard;
UPDATE submission_action_results r
   SET link_id = kept.id
  FROM submission_links l
  JOIN LATERAL (
        SELECT k.id FROM submission_links k
         WHERE k.tenant_id = l.tenant_id
           AND k.to_submission_id = l.to_submission_id
         ORDER BY k.created_at, k.id
         LIMIT 1
       ) kept ON true
 WHERE r.tenant_id = l.tenant_id
   AND r.link_id = l.id
   AND kept.id <> l.id;
ALTER TABLE submission_action_results ENABLE TRIGGER submission_action_results_guard;
ALTER TABLE submission_links DISABLE TRIGGER submission_links_guard;
DELETE FROM submission_links l
 USING submission_links earlier
 WHERE earlier.tenant_id = l.tenant_id
   AND earlier.to_submission_id = l.to_submission_id
   AND (earlier.created_at, earlier.id) < (l.created_at, l.id);
ALTER TABLE submission_links ENABLE TRIGGER submission_links_guard;
ALTER TABLE submission_links
    ADD CONSTRAINT submission_links_to_unique UNIQUE (tenant_id, to_submission_id);

DROP TRIGGER work_order_forms_not_monthly ON work_order_forms;
DROP TRIGGER job_type_forms_not_monthly ON job_type_forms;
DROP FUNCTION public.job_forms_not_monthly();

DROP TRIGGER forms_period_guard ON forms;
DROP FUNCTION public.forms_period_guard();

DROP TRIGGER submissions_period_fixed ON submissions;
DROP FUNCTION public.submissions_period_fixed();

DROP TRIGGER submissions_period_matches_form ON submissions;
DROP FUNCTION public.submissions_period_matches_form();

DROP INDEX submissions_open_sheets;
DROP INDEX submissions_monthly_sheet_unique;

ALTER TABLE submissions
    DROP CONSTRAINT submissions_missing_at_close_shape,
    DROP CONSTRAINT submissions_period_not_on_job,
    DROP CONSTRAINT submissions_period_start_first_day,
    DROP COLUMN missing_at_close,
    DROP COLUMN period_start;

ALTER TABLE forms
    DROP CONSTRAINT forms_period_known,
    DROP COLUMN period;
