-- v2.13.0: 커스텀 OpenAI 호환 엔드포인트(API Base URL) — 추가 전용.
--   api_base_url : 참가자(비서)별로 직접 넣는 OpenAI 호환 API 주소(정규화 저장값, 예 https://api.groq.com/openai/v1).
--                  값이 있으면 그 주소의 /chat/completions 로 부르고, 없으면 제공사 공식 주소를 쓴다.
--                  서버가 저장 전에 공개 https 주소만 남기고 사설·로컬 주소는 거절한다(src/api-endpoints.ts).
--
-- api_provider 의 CHECK 제약에는 새 값을 더하지 않는다. D1 은 표를 다시 만들어야 CHECK 를 바꿀 수 있고,
-- participants 는 messages·send_tickets·participant_key_issuance 가 참조하는 부모 표라
-- 다시 만드는 과정에서 자식 행이 지워질 수 있다. 그래서 '커스텀 OpenAI 호환'은
-- api_provider='openai' + api_base_url(값 있음) 조합으로 저장하고, 규칙은 서버 코드에서 강제한다.
ALTER TABLE participants ADD COLUMN api_base_url TEXT
  CHECK (api_base_url IS NULL OR (length(api_base_url) <= 400 AND api_base_url LIKE 'https://%'));
