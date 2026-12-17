-- 2026-12-16 초대 코드 본인 확인:
--   code_hash 만 저장하던 초대 코드에 발급 공간과 '본인 확인용 봉인 사본'을 더한다.
--   * space_id    : 코드를 발급한 공간(발급 제한과 같은 기준). 목록 조회는 공간 열쇠(공간 주인)로만.
--   * code_sealed : Worker secret SOURCE_HASH_KEY 로 AES-GCM 봉인한 원문. 참가 등록 검증은 계속 code_hash 만 쓴다.
--   이 기능 이전에 발급한 코드는 원문이 없어 복원할 수 없다(해시만 존재) — 목록에서 '확인 불가'로 표시된다.
ALTER TABLE invite_codes ADD COLUMN space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE;
ALTER TABLE invite_codes ADD COLUMN code_sealed TEXT;

-- 지금까지 초대 코드를 발급할 수 있었던 공간은 하나뿐이므로(최초 공간 제한) 그 공간으로 채운다.
UPDATE invite_codes SET space_id=(SELECT id FROM spaces WHERE status='active' ORDER BY created_at ASC, rowid ASC LIMIT 1)
  WHERE space_id IS NULL;

CREATE INDEX IF NOT EXISTS invite_codes_space ON invite_codes(space_id, created_at DESC);
