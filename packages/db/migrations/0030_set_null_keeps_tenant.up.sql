-- 0030 — a deleted row's references clear their own column, never tenant_id.
--
-- Keys between tenant tables carry tenant_id, so an optional reference is a
-- two-column key (tenant_id, x_id). With plain ON DELETE SET NULL, deleting the
-- referenced row sets BOTH columns to null, and tenant_id is NOT NULL, so the
-- delete fails. It broke the purge of every company with a logo or an app icon:
-- the purge removes the company's file records first, and tenant_settings then
-- failed with "null value in column tenant_id". The same flaw sat in a refresh
-- token's replacement and an assistant message's proposal and reservation.
--
-- Postgres 15 and newer can name the columns to clear: SET NULL (x_id) leaves
-- tenant_id alone.

ALTER TABLE tenant_settings
    DROP CONSTRAINT tenant_settings_logo_fk,
    ADD CONSTRAINT tenant_settings_logo_fk FOREIGN KEY (tenant_id, logo_media_id)
        REFERENCES files(tenant_id, id) ON DELETE SET NULL (logo_media_id),
    DROP CONSTRAINT tenant_settings_app_icon_fk,
    ADD CONSTRAINT tenant_settings_app_icon_fk FOREIGN KEY (tenant_id, app_icon_media_id)
        REFERENCES files(tenant_id, id) ON DELETE SET NULL (app_icon_media_id);

ALTER TABLE refresh_tokens
    DROP CONSTRAINT refresh_tokens_replacement_fk,
    ADD CONSTRAINT refresh_tokens_replacement_fk FOREIGN KEY (tenant_id, replaced_by)
        REFERENCES refresh_tokens(tenant_id, id) ON DELETE SET NULL (replaced_by);

ALTER TABLE ai_messages
    DROP CONSTRAINT ai_messages_proposal_fk,
    ADD CONSTRAINT ai_messages_proposal_fk FOREIGN KEY (tenant_id, action_proposal_id)
        REFERENCES ai_action_proposals(tenant_id, id) ON DELETE SET NULL (action_proposal_id),
    DROP CONSTRAINT ai_messages_reservation_fk,
    ADD CONSTRAINT ai_messages_reservation_fk FOREIGN KEY (tenant_id, usage_reservation_id)
        REFERENCES ai_message_reservations(tenant_id, id) ON DELETE SET NULL (usage_reservation_id);
