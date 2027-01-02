-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "chat_attachment_staging" (
  "staged_id" text COLLATE "C" NOT NULL,
  "owner" text COLLATE "C" NOT NULL,
  "agent_id" text COLLATE "C" NOT NULL,
  "session_key" text COLLATE "C" NOT NULL,
  "size_bytes" bigint NOT NULL,
  "content_type" text COLLATE "C" NOT NULL,
  "file_name" text COLLATE "C" NOT NULL,
  "state" text COLLATE "C" NOT NULL,
  "media_id" text COLLATE "C",
  "media_path" text COLLATE "C",
  "claimed_by" text COLLATE "C",
  "created_at_ms" bigint NOT NULL,
  "touched_at_ms" bigint NOT NULL,
  PRIMARY KEY ("staged_id"),
  CHECK ((char_length("staged_id") > 0)),
  CHECK ((char_length("owner") > 0)),
  CHECK ((char_length("agent_id") > 0)),
  CHECK ((char_length("session_key") > 0)),
  CHECK (("size_bytes" > 0)),
  CHECK (("state" IN ('uploading', 'ready', 'claimed', 'expired')))
);

CREATE INDEX "idx_chat_attachment_staging_owner" ON "chat_attachment_staging" (("owner") ASC, ("state") ASC);

CREATE INDEX "idx_chat_attachment_staging_touched" ON "chat_attachment_staging" (("state") ASC, ("touched_at_ms") ASC);
