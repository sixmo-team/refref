-- Run once, after the partner schema and before importing legacy users.
-- Only pre-existing Core users are entitled to the original auto-provisioning default.
CREATE TABLE partner.console_admission (
  user_id text PRIMARY KEY REFERENCES public."user"(id) ON DELETE CASCADE,
  enabled boolean NOT NULL
);
--> statement-breakpoint
INSERT INTO partner.console_admission (user_id, enabled)
SELECT id, true FROM public."user";
