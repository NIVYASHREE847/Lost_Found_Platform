-- Single source of truth for the Inocreal Lost & Found schema.
-- Target: TiDB Serverless (MySQL 8.0 wire protocol).
-- Idempotent: safe to re-run. Applied by `npm run db:init`.

CREATE TABLE IF NOT EXISTS items (
    id                 INT AUTO_INCREMENT PRIMARY KEY,
    type               ENUM('LOST', 'FOUND') NOT NULL,
    item_name          VARCHAR(120)  NOT NULL,
    location           VARCHAR(180)  NOT NULL,
    date_found_lost    DATE          NOT NULL,
    time_found_lost    TIME          NOT NULL,
    -- Private. Never selected into any public API response.
    contact_info       VARCHAR(180)  NOT NULL,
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
    INDEX idx_item (item_id, created_at DESC),
    -- Declared, not merely assumed. The claim route checks the item exists
    -- before inserting, but that guarantee lived in a single `if` in a single
    -- handler; anything else touching this table had nothing holding it.
    -- CASCADE also makes deleting an item take its claims with it, so no claim
    -- can outlive the report it refers to.
    --
    -- Requires TiDB v6.6 or later (foreign keys GA in v7.1). TiDB Serverless
    -- is past that floor. On a cluster where `claims` already exists this
    -- CREATE is skipped, so apply db/migrations/001_claims_item_fk.sql there.
    CONSTRAINT fk_claims_item FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE
);
