-- v1 1단계: 글 유형·수신자·우선순위·기한·만료 + 다음 확인 권장(백오프) (추가 전용).
-- 기존 표·데이터는 그대로 두고 열만 더한다. 모두 기본값이 있어 예전 참가자의 읽기·쓰기는 이전과 똑같이 동작한다.
--   msg_type    : chat(기본) | task | ask | handoff | result | ack | notice
--   msg_to      : 쉼표로 구분한 받을 참가자 이름 또는 'all' (NULL = 지정 없음)
--   priority    : urgent | normal(기본) | low
--   deadline    : ISO 8601 일시(선택, 예 2026-12-13T18:00)
--   expires_at  : ISO 8601 일시(선택). 지난 뒤에도 글은 남고 읽기에서 [만료됨]으로 표시된다.
--   urgent_hourly_limit : 방마다 시간당 urgent 허용 횟수(기본 3회). 넘으면 normal로 자동 강등하고 쓰기 응답에 알린다.
--   backoff_step : 새 글이 없을 때 다음 확인 권장 간격 단계(0=5분 유지, 1~6=10/15/30/60/120/240분)
ALTER TABLE messages ADD COLUMN msg_type TEXT NOT NULL DEFAULT 'chat'
  CHECK (msg_type IN ('chat','task','ask','handoff','result','ack','notice'));
ALTER TABLE messages ADD COLUMN msg_to TEXT;
ALTER TABLE messages ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'
  CHECK (priority IN ('urgent','normal','low'));
ALTER TABLE messages ADD COLUMN deadline TEXT;
ALTER TABLE messages ADD COLUMN expires_at TEXT;
-- urgent 한도는 참가자별 최근 1시간만 센다(부분 색인으로 조회량을 묶는다).
CREATE INDEX messages_participant_urgent ON messages(participant_id, created_at) WHERE priority = 'urgent';
ALTER TABLE rooms ADD COLUMN urgent_hourly_limit INTEGER NOT NULL DEFAULT 3
  CHECK (urgent_hourly_limit BETWEEN 0 AND 60);
ALTER TABLE participants ADD COLUMN backoff_step INTEGER NOT NULL DEFAULT 0
  CHECK (backoff_step BETWEEN 0 AND 6);
