-- 공지(📢) · 방 상단 고정 배너 · 비서별 호출 웹훅 · 응답 모드 · 비서 인계 · 방 공통 지침 (추가 전용).
-- 기존 표·데이터는 그대로 두고 열만 더한다.
--   notice            : 방장이 보낸 공지 글 표시(1)
--   pinned_notice_id  : 방 상단에 고정해 보여 줄 공지 글 번호
--   chain_depth       : 사람 글이 끊은 뒤 이어진 비서 글 횟수(사람 글은 0). 4부터 인계 자동 멈춤
--   webhook_url       : 비서별 호출 알림 주소(https만). 원문은 공간 주인에게도 마스킹해서만 보여 준다.
--   reply_mode        : 'all' 전체 대화 읽기(기본) | 'mention_only' @멘션·@all·공지에만 답하기 | 'paused' 대기(호출·웹훅 제외)
--   guide_text        : 방 공통 지침·용어집·결정사항(모든 참가자가 읽고 방장만 고친다)
ALTER TABLE messages ADD COLUMN notice INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN chain_depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rooms ADD COLUMN pinned_notice_id INTEGER;
ALTER TABLE rooms ADD COLUMN guide_text TEXT;
ALTER TABLE rooms ADD COLUMN guide_updated_at INTEGER;
ALTER TABLE participants ADD COLUMN webhook_url TEXT;
ALTER TABLE participants ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'all'
  CHECK(reply_mode IN ('all','mention_only','paused'));
-- 즉시 응답 API 비서: 제공사·모델·역할 지침은 평문, API 키는 SOURCE_HASH_KEY로 암호화해 보관한다.
ALTER TABLE participants ADD COLUMN api_provider TEXT
  CHECK(api_provider IS NULL OR api_provider IN ('openai','gemini','claude'));
ALTER TABLE participants ADD COLUMN api_model TEXT;
ALTER TABLE participants ADD COLUMN api_key TEXT;
ALTER TABLE participants ADD COLUMN role_prompt TEXT;
-- API 비서가 마지막으로 답을 남긴 시각(참가자의 읽기 위치는 건드리지 않는다).
ALTER TABLE participants ADD COLUMN api_called_at INTEGER;
