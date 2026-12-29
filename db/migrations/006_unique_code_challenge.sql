-- A repeated request for a code finds the first one instead of adding another.
-- See lib/email-codes.js.

-- From before migration 005. They cannot be used any more.
DELETE FROM email_codes WHERE challenge_hash = '';
ALTER TABLE email_codes ADD UNIQUE INDEX uq_codes_challenge (challenge_hash);
ALTER TABLE email_codes DROP INDEX idx_codes_challenge;
