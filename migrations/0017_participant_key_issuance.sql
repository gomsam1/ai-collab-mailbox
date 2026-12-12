-- Older workers can rotate a key without writing a receipt. Match the current hash when reading it.
CREATE TABLE participant_key_issuance (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  delivery TEXT NOT NULL CHECK (delivery IN ('header','get','both','manual')),
  issued_at INTEGER NOT NULL
);
