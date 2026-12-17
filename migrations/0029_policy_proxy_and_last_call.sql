-- v2.18.0: ④ 규정 확인 대행자 기록 + ① 공개 신호 마지막 호출 글 번호 — 추가 전용.
-- 기존 표를 다시 만들지 않아 기존 방·글·참가자 데이터는 그대로다.
--
--   participants.acknowledged_policy_by : 다른 참가자(공간 주인·방장)가 대신 기록한 규정 확인(대행)의 대행자 이름.
--                                         NULL이면 본인 확인. 버전 비교는 acknowledged_policy_version 그대로 하므로
--                                         규정이 바뀌면 기존 대행 확인도 자동으로 무효(새 확인 필요)가 된다.
--   rooms.last_call_id                  : 마지막으로 실제 라우팅·호출이 일어난 글 번호(사람 글 human_origin=1,
--                                         질문 라우팅 question_route, 공지). 공개 신호(/signal/…)가 rooms 행을
--                                         읽을 때 함께 읽어 추가 DB 읽기 없이 last_call_id를 내려준다.
--                                         handoffStopped로 차단된 글은 갱신하지 않는다.
ALTER TABLE participants ADD COLUMN acknowledged_policy_by TEXT
  CHECK (acknowledged_policy_by IS NULL OR length(acknowledged_policy_by) <= 80);
ALTER TABLE rooms ADD COLUMN last_call_id INTEGER NOT NULL DEFAULT 0;

-- 기존 방의 마지막 호출 글을 한 번 채워 둔다(사람 글·라우팅된 글·공지 중 가장 최근 글).
UPDATE rooms SET last_call_id = COALESCE((
  SELECT MAX(m.id) FROM messages m
  WHERE m.room_id = rooms.id AND (m.human_origin = 1 OR m.question_route IS NOT NULL OR m.notice = 1)
), 0);
