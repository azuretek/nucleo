-- Generated runtime DDL; the owner supplies search_path and the transaction.

CREATE TABLE "account_usage_runs" (
  "usage_key" text COLLATE "C" NOT NULL,
  "profile_id" text COLLATE "C",
  "agent_id" text COLLATE "C",
  "provider" text COLLATE "C" NOT NULL,
  "model" text COLLATE "C" NOT NULL,
  "input_tokens" bigint NOT NULL,
  "output_tokens" bigint NOT NULL,
  "cache_read_tokens" bigint NOT NULL,
  "cache_write_tokens" bigint NOT NULL,
  "cost_micros" bigint,
  "recorded_at_ms" bigint NOT NULL,
  PRIMARY KEY ("usage_key"),
  CHECK ((char_length("usage_key") > 0)),
  CHECK (("input_tokens" >= 0)),
  CHECK (("output_tokens" >= 0)),
  CHECK (("cache_read_tokens" >= 0)),
  CHECK (("cache_write_tokens" >= 0)),
  CHECK ("cost_micros" IS NULL OR ("cost_micros" >= 0))
);

CREATE INDEX "idx_account_usage_runs_profile_time" ON "account_usage_runs" (("profile_id") ASC NULLS FIRST, ("recorded_at_ms") ASC);
