-- Single source of truth for the Inocreal Lost & Found schema.
-- Target: TiDB Serverless (MySQL 8.0 wire protocol).
-- Idempotent: safe to re-run. Applied by `npm run db:init`.
--
-- This file is the shape of a NEW database. CREATE TABLE IF NOT EXISTS never
-- alters a table that is already there, so every change to an existing table
-- also needs a file in db/migrations/, which the same command applies.

CREATE TABLE IF NOT EXISTS items (
    id                 INT AUTO_INCREMENT PRIMARY KEY,
    type               ENUM('LOST', 'FOUND') NOT NULL,
    item_name          VARCHAR(120)  NOT NULL,
    location           VARCHAR(180)  NOT NULL,
    date_found_lost    DATE          NOT NULL,
    time_found_lost    TIME          NOT NULL,
    -- Private. Never selected into any public API response.
    contact_info       VARCHAR(180)  NOT NULL,
    -- 1 once the reporter has entered a code sent to that email address. Until
    -- then nothing is emailed to it. Always 0 for a phone number.
    contact_confirmed  TINYINT(1)    NOT NULL DEFAULT 0,
    unique_identifiers TEXT,
    image_url          VARCHAR(512),
    status             ENUM('OPEN', 'CLAIMED') NOT NULL DEFAULT 'OPEN',
    -- Capability token emailed to the reporter; the only key that can close
    -- the report. Avoids needing user accounts for a single privileged action.
    resolve_token      CHAR(64)      NOT NULL,
    latitude           DECIMAL(10, 8) NULL,
    longitude          DECIMAL(11, 8) NULL,
    created_at         TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at        TIMESTAMP     NULL,
    -- One per form submission, so a retried request cannot create a duplicate.
    request_key        CHAR(36)      NULL,
    UNIQUE INDEX uq_items_request_key (request_key),
    INDEX idx_status_created (status, created_at DESC),
    INDEX idx_resolve_token (resolve_token)
);

-- Messages from would-be owners. The claimant never learns the reporter's
-- contact details; the server relays instead.
CREATE TABLE IF NOT EXISTS claims (
    id                INT AUTO_INCREMENT PRIMARY KEY,
    item_id           INT           NOT NULL,
    claimant_contact  VARCHAR(180)  NOT NULL,
    message           VARCHAR(1000) NOT NULL,
    -- Truncated, salted hash of the submitter IP. Enough to spot an abuse
    -- pattern, not enough to re-identify anyone.
    submitter_hash    CHAR(32)      NULL,
    created_at        TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    request_key       CHAR(36)      NULL,
    UNIQUE INDEX uq_claims_request_key (request_key),
    INDEX idx_item (item_id, created_at DESC),
    -- Declared, not merely assumed. The claim route checks the item exists
    -- before inserting, but that guarantee lived in a single `if` in a single
    -- handler; anything else touching this table had nothing holding it.
    -- CASCADE also makes deleting an item take its claims with it, so no claim
    -- can outlive the report it refers to.
    --
    -- Requires TiDB v6.6 or later (foreign keys GA in v7.1). TiDB Serverless
    -- is past that floor.
    CONSTRAINT fk_claims_item FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE
);

-- Email still to be sent. Written in the same transaction as the report or
-- claim that causes it, so a mail outage delays a message but cannot lose it.
-- See lib/outbox.js.
CREATE TABLE IF NOT EXISTS email_outbox (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    kind            ENUM('REPORT_CONFIRMATION', 'CLAIM_NOTIFICATION', 'CLAIM_RECEIPT') NOT NULL,
    item_id         INT         NOT NULL,
    claim_id        INT         NULL,
    attempts        INT         NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Held by whichever sender is working on the row, until it expires.
    lease_token     CHAR(36)    NULL,
    lease_until     TIMESTAMP   NULL,
    sent_at         TIMESTAMP   NULL,
    last_error      VARCHAR(64) NULL,
    created_at      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_due (sent_at, next_attempt_at),
    INDEX idx_outbox_item (item_id),
    INDEX idx_outbox_claim (claim_id),
    CONSTRAINT fk_outbox_item FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE,
    CONSTRAINT fk_outbox_claim FOREIGN KEY (claim_id) REFERENCES claims (id) ON DELETE CASCADE
);

-- Codes that confirm an email address, kept for one day. See lib/email-codes.js.
CREATE TABLE IF NOT EXISTS email_codes (
    id         INT AUTO_INCREMENT PRIMARY KEY,
    email      VARCHAR(180) NOT NULL,
    -- The inbox behind the address: a.b+c@gmail.com is ab@gmail.com.
    mailbox    VARCHAR(180) NOT NULL DEFAULT '',
    -- Of a secret held by the browser that asked, without which the code is useless.
    challenge_hash CHAR(64) NOT NULL DEFAULT '',
    -- As claims.submitter_hash.
    requester_hash CHAR(32) NULL,
    code_hash  CHAR(64)     NOT NULL,
    -- Of the proof handed out for the code, which reports are submitted with.
    proof_hash CHAR(64)     NULL,
    attempts   INT          NOT NULL DEFAULT 0,
    created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_codes_email (email, created_at),
    INDEX idx_codes_challenge (challenge_hash),
    INDEX idx_codes_created (created_at)
);

-- Which files in db/migrations/ this database has had applied.
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    VARCHAR(100) PRIMARY KEY,
    applied_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
);
