-- Operator bootstrap for a new disposable transfer target ONLY. No runtime
-- migration and no permissions on this schema for RefRef application roles.
BEGIN;
CREATE TABLE refref_guard.transfer_receipt (
  snapshot text NOT NULL CHECK (snapshot ~ '^[0-9a-f]{64}$'),
  source_table text NOT NULL CHECK (source_table ~ '^public[.][a-z_]+$'),
  source_id text NOT NULL CHECK (source_id <> ''),
  disposition text NOT NULL CHECK (disposition IN ('imported','reissued','revoked','archived','quarantined')),
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail)='object'),
  PRIMARY KEY(snapshot, source_table, source_id)
);
CREATE TABLE refref_guard.transfer_completion (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  snapshot text NOT NULL CHECK (snapshot ~ '^[0-9a-f]{64}$'),
  manifest text NOT NULL CHECK (manifest ~ '^[0-9a-f]{64}$'),
  target_digest text NOT NULL CHECK (target_digest ~ '^[0-9a-f]{64}$')
);
REVOKE ALL ON refref_guard.transfer_completion, refref_guard.transfer_receipt FROM PUBLIC;
GRANT SELECT ON refref_guard.transfer_completion, refref_guard.transfer_receipt TO transfer_reader;
GRANT SELECT, INSERT ON refref_guard.transfer_completion, refref_guard.transfer_receipt TO transfer_writer;
COMMIT;
