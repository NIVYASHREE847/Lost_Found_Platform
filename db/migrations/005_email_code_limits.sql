-- Ties a code to the browser that asked for it, and limits codes per mailbox
-- and per visitor. See lib/email-codes.js.
--
-- One statement per column, so that a run that stopped halfway can be repeated.
-- Codes from before this no longer work, as they have no challenge.
ALTER TABLE email_codes ADD COLUMN mailbox VARCHAR(180) NOT NULL DEFAULT '' AFTER email;
ALTER TABLE email_codes ADD COLUMN challenge_hash CHAR(64) NOT NULL DEFAULT '' AFTER mailbox;
ALTER TABLE email_codes ADD COLUMN requester_hash CHAR(32) NULL AFTER challenge_hash;
ALTER TABLE email_codes ADD INDEX idx_codes_challenge (challenge_hash);
