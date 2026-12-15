-- 0027 — the company's rate per kilometre.
--
-- One rate every form of the company reads (the owner's decision on P40, 2026-12-14):
-- a form's calculation names it (`company_value` `km_rate`) instead of writing a
-- number of its own, so a new rate is one change in Company settings and no form
-- has to be published again. In the company's currency; null until it is set,
-- and a calculation reading it then has no value. A submission keeps the amount
-- worked out when it was made, so a later rate never changes an earlier claim.

ALTER TABLE tenant_settings
    ADD COLUMN km_rate numeric(10, 3),
    ADD CONSTRAINT tenant_settings_km_rate_positive CHECK ((km_rate IS NULL) OR (km_rate > 0));
