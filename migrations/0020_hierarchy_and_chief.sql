-- 최고권한 방장 지정 · 위계 및 명령체계 (추가 전용).
-- 기존 표·데이터는 그대로 두고 열만 더한다.
--   chief_participant_id : 주인님이 지정한 최고권한 방장의 참가자 id.
--                          NULL이면 공간 주인(방장) 본인이 방장이다. 모든 방·모든 대화에 적용된다.
--   hierarchy_enabled    : 0 = 동등 협업(기본), 1 = 서열·직책·명령 규칙에 따른 지휘
--   hierarchy_rules      : 명령·보고 체계 규칙 메모(최대 2,000자)
--   hierarchy_rank       : 서열 순위 1~5 (숫자가 작을수록 상위). NULL = 서열 미지정
--   hierarchy_title      : 직책명(예: 총괄, 팀장, 실무, 검수). 최대 40자
ALTER TABLE rooms ADD COLUMN chief_participant_id TEXT;
ALTER TABLE rooms ADD COLUMN hierarchy_enabled INTEGER NOT NULL DEFAULT 0
  CHECK(hierarchy_enabled IN (0,1));
ALTER TABLE rooms ADD COLUMN hierarchy_rules TEXT;
ALTER TABLE participants ADD COLUMN hierarchy_rank INTEGER
  CHECK(hierarchy_rank IS NULL OR (hierarchy_rank BETWEEN 1 AND 5));
ALTER TABLE participants ADD COLUMN hierarchy_title TEXT;
