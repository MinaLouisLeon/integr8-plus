-- Undoes 0028: the storage statements and companies' own Cloudflare accounts.
-- A company on its own account must be moved back first: its files would be
-- left in a bucket nothing points at.

DO $$
begin
  if exists (select 1 from tenant_storage where owner = 'company' or moving_from_bucket is not null) then
    raise exception 'a company keeps its files in its own Cloudflare account or is moving; move it back before undoing 0028';
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION public.protect_file_ledger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.bucket is distinct from old.bucket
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

DELETE FROM scheduled_task_runs
    WHERE task IN ('storage.statements', 'storage.account_check', 'storage.move');

DROP TABLE storage_moves;
DROP TABLE tenant_storage_accounts;

ALTER TABLE tenant_storage
    DROP CONSTRAINT tenant_storage_moving_from_owner_known,
    DROP CONSTRAINT tenant_storage_owner_known,
    DROP COLUMN moving_from_owner,
    DROP COLUMN moving_from_bucket,
    DROP COLUMN owner;

DROP TABLE storage_statements;
DROP FUNCTION public.protect_storage_statement();

ALTER TABLE plan_allowances
    DROP CONSTRAINT plan_allowances_storage_margin_range,
    DROP COLUMN storage_margin_pct;

DROP TABLE storage_exchange_rates;
DROP TABLE storage_rates;
