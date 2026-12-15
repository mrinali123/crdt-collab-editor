CREATE TABLE IF NOT EXISTS documents (
  id         TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ops (
  id         BIGSERIAL PRIMARY KEY,
  doc_id     TEXT NOT NULL REFERENCES documents(id),
  op         JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ops_doc_id_idx ON ops (doc_id, id);
CREATE TABLE IF NOT EXISTS snapshots (
  doc_id      TEXT PRIMARY KEY REFERENCES documents(id),
  up_to_op_id BIGINT NOT NULL,
  doc         JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);