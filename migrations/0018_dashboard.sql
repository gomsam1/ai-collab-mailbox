-- 비서실 대시보드 (추가 전용). 기존 표·데이터는 건드리지 않는다.
-- 공간마다 최신 JSON 한 장만 보관하고, 공간이 지워지면 함께 지워진다.
CREATE TABLE space_dashboards (
  space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);
-- 외부(피클 아침 브리핑)에서 공간 열쇠 대신 쓸 수 있는 공간별 푸시 토큰. 원문은 저장하지 않고 해시만 둔다.
CREATE TABLE space_dashboard_tokens (
  space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
