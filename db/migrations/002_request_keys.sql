-- One key per form submission, so a retried request finds its first result
-- instead of creating a duplicate. NULL for rows written before this existed;
-- a unique index allows any number of NULLs.

ALTER TABLE items ADD COLUMN request_key CHAR(36) NULL;
ALTER TABLE items ADD UNIQUE INDEX uq_items_request_key (request_key);

ALTER TABLE claims ADD COLUMN request_key CHAR(36) NULL;
ALTER TABLE claims ADD UNIQUE INDEX uq_claims_request_key (request_key);
