-- Queue of email still to be sent. See lib/outbox.js for how it is drained.
-- Identical to the definition in db/schema.sql.

CREATE TABLE IF NOT EXISTS email_outbox (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    kind            ENUM('REPORT_CONFIRMATION', 'CLAIM_NOTIFICATION', 'CLAIM_RECEIPT') NOT NULL,
    item_id         INT         NOT NULL,
    claim_id        INT         NULL,
    attempts        INT         NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
