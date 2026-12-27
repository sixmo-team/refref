-- Run once, after the partner schema and before importing legacy users.
-- Only pre-existing Core users are entitled to the original auto-provisioning default.
-- The generated partner baseline already owns the table and FK.
INSERT INTO partner.console_admission (user_id, enabled)
SELECT id, true FROM public."user";
