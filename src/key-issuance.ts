// Store the policy for the key issued by this transaction. A legacy guide can advertise both transports.
export function recordKeyIssuance(db: D1Database, id: string, legacyMode: string | null = null, expectedHash: string | null = null) {
  return db.prepare(
    "INSERT OR REPLACE INTO participant_key_issuance(participant_id,key_hash,delivery,issued_at)" +
    " SELECT id,key_hash,COALESCE(?1,CASE WHEN ai_type IN('hark','bird') THEN 'manual' ELSE delivery END),unixepoch()" +
    " FROM participants WHERE id=?2 AND (?3 IS NULL OR key_hash=?3)",
  ).bind(legacyMode, id, expectedHash);
}
