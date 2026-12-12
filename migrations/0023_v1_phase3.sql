-- v1 3단계(기능 4: 작업 맡기 표시 — A2A 작업 수명주기).
-- 추가 전용: 기존 표·데이터는 그대로 두고 표 하나와 열 하나만 더한다. 모든 열에 기본값이 있어
-- 예전 참가자의 읽기·쓰기와 기존 방 화면은 이전과 똑같이 동작한다.
--   room_tasks.message_id : 작업 객체가 되는 글 번호(type=task로 올라온 글). 글이 지워지면 함께 지워진다.
--   status                : received(접수) | claimed(맡음) | in_progress(진행중) | waiting_input(입력대기)
--                           | completed(완료) | failed(실패) | canceled(취소)
--   assignee_participant_id / assignee_name : 담당자(마지막으로 맡은 참가자)
--   claimed_at / last_progress_at / closed_at : 맡은 시각·마지막 진전 보고 시각·끝난 시각(초)
--   rooms.task_lease_hours: 맡은 뒤 이 시간 안에 진전 보고가 없으면 '맡기 만료 가능'으로 표시한다(기본 2시간).
--                          자동 해제는 하지 않고 표시만 하며, 표시된 작업은 다른 비서가 가져갈 수 있다.
CREATE TABLE room_tasks (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','claimed','in_progress','waiting_input','completed','failed','canceled')),
  assignee_participant_id TEXT,
  assignee_name TEXT,
  claimed_at INTEGER,
  last_progress_at INTEGER,
  closed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX room_tasks_room ON room_tasks(room_id, status, message_id);
ALTER TABLE rooms ADD COLUMN task_lease_hours INTEGER NOT NULL DEFAULT 2
  CHECK (task_lease_hours BETWEEN 1 AND 720);
