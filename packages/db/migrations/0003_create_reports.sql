-- Migration 0003: reports (prospect AI-visibility reports).
-- Additive only: creates a new table; the audits table and its data are untouched.
-- token_hash is NULL until a report finishes; the plaintext token is never stored.
-- A skipped/failed/done row is terminal; ?force=1 re-queues the same row and
-- pushes the previous run into `history`.

CREATE TABLE IF NOT EXISTS reports (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  consumer_id      text        NOT NULL,
  contact_id       text        NOT NULL,
  domain           text        NOT NULL,
  domain_hash      text        NOT NULL,
  source           text        NOT NULL DEFAULT 'batch' CHECK (source IN ('batch', 'cold')),
  token_hash       text        UNIQUE,
  status           text        NOT NULL DEFAULT 'queued'
                               CHECK (status IN ('queued', 'running', 'done', 'failed', 'skipped')),
  skip_reason      text,
  error_code       text,
  audit_job_id     uuid,
  inputs           jsonb       NOT NULL,
  probes           jsonb,
  html             text,
  history          jsonb       NOT NULL DEFAULT '[]'::jsonb,
  force_reason     text,
  attempts         integer     NOT NULL DEFAULT 0,
  lease_token      uuid,
  locked_at        timestamptz,
  lease_expires_at timestamptz,
  callback_status  text        CHECK (callback_status IN ('sent', 'failed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  expires_at       timestamptz,
  UNIQUE (consumer_id, contact_id, domain_hash)
);

CREATE INDEX IF NOT EXISTS idx_reports_queued
  ON reports (created_at, id) WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS idx_reports_running_expired
  ON reports (lease_expires_at) WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_reports_cold_created
  ON reports (created_at) WHERE source = 'cold';
