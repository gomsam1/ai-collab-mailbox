-- v2.19.0: 감시기-AI 분리 환경을 위한 최소 메시지 배치 ACK — 추가 전용.
--   participants.processed_message_id : 이 참가자가 '처리 완료'로 보고한 마지막 메시지 번호(기본 0).
--                                        참가자마다 자기 값만 가지며, GET/POST /r/{방}/ack 로 읽고 올린다.
--                                        새 값이 현재 값보다 클 때만 갱신된다(단조 증가·역행 불가).
ALTER TABLE participants ADD COLUMN processed_message_id INTEGER NOT NULL DEFAULT 0
  CHECK (processed_message_id >= 0);
