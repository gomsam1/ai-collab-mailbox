-- v1 2단계: 참가자 카드·접속 상태(기능 2) + 고정 현황판(기능 5) + 지정 비서(주인님 결정 9번).
-- 추가 전용: 기존 표·데이터는 그대로 두고 열과 표만 더한다. 모든 열에 기본값이 있어
-- 예전 참가자의 읽기·쓰기와 기존 방 화면은 이전과 똑같이 동작한다.
--   card_intro   : 잘하는 일 한 줄 소개(최대 160자, 줄바꿈 없음)
--   card_cadence : 확인 주기 자기 신고값(예: '백오프 5~240분', 최대 60자)
--   card_push    : 'yes' | 'no' — 웹훅·푸시 수신 가능 여부(NULL = 아직 신고 없음)
--   is_designated_assistant : 주인(방장)이 지정한 '지정 비서'. 현황판 수정·상세 카드 열람 권한을 준다.
--   active_within_min : 활동중 기준(분, 기본 30)  — last_read_at이 이 안이면 활동중
--   idle_within_min   : 대기 기준(분, 기본 240)  — 넘으면 자리비움
--   board_text / board_updated_at / board_updated_by : 방 상단 고정 현황판(비어 있으면 헤더에서 생략)
ALTER TABLE participants ADD COLUMN card_intro TEXT;
ALTER TABLE participants ADD COLUMN card_cadence TEXT;
ALTER TABLE participants ADD COLUMN card_push TEXT
  CHECK (card_push IS NULL OR card_push IN ('yes','no'));
ALTER TABLE participants ADD COLUMN is_designated_assistant INTEGER NOT NULL DEFAULT 0
  CHECK (is_designated_assistant IN (0,1));
ALTER TABLE rooms ADD COLUMN active_within_min INTEGER NOT NULL DEFAULT 30
  CHECK (active_within_min BETWEEN 1 AND 1440);
ALTER TABLE rooms ADD COLUMN idle_within_min INTEGER NOT NULL DEFAULT 240
  CHECK (idle_within_min BETWEEN 1 AND 10080);
ALTER TABLE rooms ADD COLUMN board_text TEXT;
ALTER TABLE rooms ADD COLUMN board_updated_at INTEGER;
ALTER TABLE rooms ADD COLUMN board_updated_by TEXT;
-- 판을 바꿀 때마다 한 줄 남기고, 방마다 최근 20판만 남긴다(쓰기 한도를 묶기 위해 방+id 색인).
CREATE TABLE room_board_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  board_text TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX room_board_history_room ON room_board_history(room_id, id);
