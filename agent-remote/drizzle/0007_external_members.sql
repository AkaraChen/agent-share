ALTER TABLE user ADD COLUMN external_source text;
--> statement-breakpoint
ALTER TABLE user ADD COLUMN external_subject text;
--> statement-breakpoint
ALTER TABLE user ADD COLUMN claim_hash text;
--> statement-breakpoint
ALTER TABLE user ADD COLUMN claim_expires_at integer;
--> statement-breakpoint
ALTER TABLE user ADD COLUMN allowed_agents text;
--> statement-breakpoint
CREATE UNIQUE INDEX user_external_identity ON user (external_source, external_subject);
--> statement-breakpoint
CREATE UNIQUE INDEX user_pending_claim ON user (claim_hash);
--> statement-breakpoint
-- Preserve IDs, sessions, bans and policies for the old private listener only.
UPDATE user SET external_source = 'ds-harness-remote', external_subject = substr(id, 5)
WHERE username IS NULL AND role = 'user' AND length(id) = 68 AND substr(id, 1, 4) = 'dsh-'
  AND substr(id, 5) NOT GLOB '*[^0-9a-f]*' AND email = id || '@device.invalid';
