-- 2026-12-16 미응답 재알림 · 보조 호출 훅:
--   * question_targets.reminded_at / remind_count — 같은 호출을 몇 번 다시 알렸는지(30분 뒤 첫 재알림, 최대 3회).
--   * spaces.escalation_url — 미응답 명단을 한 번에 POST 할 선택 훅(https만). Apps Script 등이 받아 메일·문자로 바꿀 수 있다.
ALTER TABLE question_targets ADD COLUMN reminded_at INTEGER;
ALTER TABLE question_targets ADD COLUMN remind_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spaces ADD COLUMN escalation_url TEXT;

CREATE INDEX IF NOT EXISTS question_targets_pending ON question_targets(question_id)
  WHERE reply_id IS NULL AND reminded_at IS NULL;
