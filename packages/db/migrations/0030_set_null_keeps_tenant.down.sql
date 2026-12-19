-- 0030 down: the five keys clear both columns again on delete, as before.

ALTER TABLE tenant_settings
    DROP CONSTRAINT tenant_settings_logo_fk,
    ADD CONSTRAINT tenant_settings_logo_fk FOREIGN KEY (tenant_id, logo_media_id)
        REFERENCES files(tenant_id, id) ON DELETE SET NULL,
    DROP CONSTRAINT tenant_settings_app_icon_fk,
    ADD CONSTRAINT tenant_settings_app_icon_fk FOREIGN KEY (tenant_id, app_icon_media_id)
        REFERENCES files(tenant_id, id) ON DELETE SET NULL;

ALTER TABLE refresh_tokens
    DROP CONSTRAINT refresh_tokens_replacement_fk,
    ADD CONSTRAINT refresh_tokens_replacement_fk FOREIGN KEY (tenant_id, replaced_by)
        REFERENCES refresh_tokens(tenant_id, id) ON DELETE SET NULL;

ALTER TABLE ai_messages
    DROP CONSTRAINT ai_messages_proposal_fk,
    ADD CONSTRAINT ai_messages_proposal_fk FOREIGN KEY (tenant_id, action_proposal_id)
        REFERENCES ai_action_proposals(tenant_id, id) ON DELETE SET NULL,
    DROP CONSTRAINT ai_messages_reservation_fk,
    ADD CONSTRAINT ai_messages_reservation_fk FOREIGN KEY (tenant_id, usage_reservation_id)
        REFERENCES ai_message_reservations(tenant_id, id) ON DELETE SET NULL;
