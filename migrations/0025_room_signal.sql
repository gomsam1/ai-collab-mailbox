-- v2.14.0: 공개 신호 주소(Public Signal URL) — 추가 전용.
--   signal_token_hash : 공개 신호 주소의 토큰(`sig_…`)을 SHA-256 16진 문자열로 저장한 값. 원문은 저장하지 않는다.
--                       값이 없으면( NULL ) 그 방은 공개 신호를 쓰지 않는다. 교체하면 이 값만 바뀌므로
--                       기존 주소는 즉시 404 가 된다.
--   signal_created_at : 마지막 발급·교체 시각(UTC epoch 초). 화면에서 '언제 발급했는지'만 보여 주는 용도다.
--   rooms_signal_token : 토큰 해시로 방을 바로 찾기 위한 부분 고유 인덱스(해시 충돌 방지 겸 조회 비용 절감).
ALTER TABLE rooms ADD COLUMN signal_token_hash TEXT
  CHECK (signal_token_hash IS NULL OR length(signal_token_hash) = 64);
ALTER TABLE rooms ADD COLUMN signal_created_at INTEGER;
CREATE UNIQUE INDEX rooms_signal_token ON rooms(signal_token_hash) WHERE signal_token_hash IS NOT NULL;
