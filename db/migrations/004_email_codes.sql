-- Email addresses are confirmed with a code before anything else is sent to
-- them. See lib/email-codes.js.

-- Added with 1 as the default, so reports made before this keep getting email,
-- and then switched to 0 for new ones.
ALTER TABLE items
    ADD COLUMN contact_confirmed TINYINT(1) NOT NULL DEFAULT 1 AFTER contact_info;
ALTER TABLE items ALTER COLUMN contact_confirmed SET DEFAULT 0;

-- Identical to the definition in db/schema.sql.
CREATE TABLE IF NOT EXISTS email_codes (
    id         INT AUTO_INCREMENT PRIMARY KEY,
    email      VARCHAR(180) NOT NULL,
    code_hash  CHAR(64)     NOT NULL,
    proof_hash CHAR(64)     NULL,
    attempts   INT          NOT NULL DEFAULT 0,
    created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_codes_email (email, created_at),
    INDEX idx_codes_created (created_at)
);
