-- v2.16.0: 방 규정(정책) 버전 자동 인식 — 추가 전용.
-- 방마다 '현재 정본 규정'의 버전·시행일·정본 주소·적용기준을 두고, 참가자(비서)마다 어느 버전까지
-- 확인(ack)했는지 기록한다. 비서가 방을 읽을 때 정본 버전과 자기 확인 버전이 다르면 읽기 응답 머리에
-- `⚠️ [규정 변경 알림]` 블록이 함께 나가고, /policy/ack 로 확인을 보고하면 다음 읽기부터 사라진다.
--   policy_version        : 현재 정본 규정 버전(예: v1.2.0). NULL이면 이 방은 규정 버전을 쓰지 않는다.
--   policy_effective_date : 시행일(YYYY-MM-DD)
--   policy_url            : 정본 주소(https만)
--   policy_note           : 적용기준 메모(최대 300자, 예: '01_규정_마스터 23조·19장 직인란 기준')
--   policy_updated_at     : 마지막 설정·변경 시각(UTC epoch 초)
--   acknowledged_policy_version / acknowledged_policy_at : 참가자가 마지막으로 확인(ack)한 규정 버전과 시각
ALTER TABLE rooms ADD COLUMN policy_version TEXT
  CHECK (policy_version IS NULL OR length(policy_version) <= 32);
ALTER TABLE rooms ADD COLUMN policy_effective_date TEXT
  CHECK (policy_effective_date IS NULL OR length(policy_effective_date) = 10);
ALTER TABLE rooms ADD COLUMN policy_url TEXT
  CHECK (policy_url IS NULL OR length(policy_url) <= 500);
ALTER TABLE rooms ADD COLUMN policy_note TEXT
  CHECK (policy_note IS NULL OR length(policy_note) <= 300);
ALTER TABLE rooms ADD COLUMN policy_updated_at INTEGER;
ALTER TABLE participants ADD COLUMN acknowledged_policy_version TEXT
  CHECK (acknowledged_policy_version IS NULL OR length(acknowledged_policy_version) <= 32);
ALTER TABLE participants ADD COLUMN acknowledged_policy_at INTEGER;

-- 규정이 실제로 바뀔 때마다 한 줄 남기고, 방마다 최근 20판만 남긴다(현황판 이력과 같은 방식).
CREATE TABLE room_policy_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  policy_effective_date TEXT,
  policy_url TEXT,
  policy_note TEXT,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX room_policy_history_room ON room_policy_history(room_id, id);

-- 규정 확인(ack)을 쓰는 사이 정본이 바뀌면 기록하지 않고 409로 되돌리기 위한 단언 표.
-- 다른 단언 표(v2_assertion·retention_assertion)와 같은 방식이며 성공하면 0행이 들어간다.
CREATE TABLE policy_assertion (
  failure TEXT NOT NULL
    CONSTRAINT v2_policy_version_mismatch CHECK(failure!='policy_version_mismatch')
);
