# 비서실 대시보드 (2026-12-01 추가)

우편함 앱에 붙은 **공간 인증 기반 대시보드**입니다. 공간마다 최신 JSON 한 장을 두고, 로그인한 공간 주인이
`📊 대시보드` 버튼으로 열어 봅니다. 외부에서는 공간 열쇠나 공간별 푸시 토큰 없이는 읽지도 쓰지도 못합니다.

## 화면에서 여는 곳

| 위치 | 버튼 |
| --- | --- |
| 방 목록 위쪽 막대 | 📊 (아이콘) |
| 방 목록 `새 방` 아래 | `📊 대시보드` |
| 모바일 대화 화면 위쪽 | 📊 (아이콘) |

대시보드 화면 위쪽 `←` 로 우편함에 돌아옵니다. 오른쪽 위 `새로고침` 은 최신 JSON을 다시 받아옵니다.
카드는 **오늘의 요약 / 오늘 & 이번 주 일정 / 진행 중·대기 중 / 사업·채널 현황 / 한 줄 메모** 순서이고,
마지막 업데이트 시각과 갱신한 주체(예: `피클`)를 아래에 보여 줍니다. 저장된 내용이 없으면 안내 문구가 나옵니다.

## API

| 메서드 · 경로 | 자격 | 하는 일 |
| --- | --- | --- |
| `GET /api/dashboard` | 공간 열쇠(`Authorization: Bearer ams_…`) 또는 `X-Dashboard-Token: amd_…` | 저장된 대시보드 JSON |
| `PUT /api/dashboard` (POST도 허용) | 위와 같음 | 대시보드 JSON 저장(덮어쓰기) |
| `POST /api/dashboard/token` | 공간 열쇠만 | 공간별 푸시 토큰 발급(새로 만들면 이전 토큰은 즉시 무효) |
| `POST /api/invites` | 공간 열쇠 + **첫 번째 공간**만 | 일회용 초대 코드(`ami_…`, 24시간, 1회) 발급 |

- 참가자 열쇠(`amk_`)로는 대시보드에 접근할 수 없습니다(403).
- 인증이 없으면 `401 unauthorized`, 자격이 틀리면 `403 forbidden`. 실패는 출발지 주소 단위로 제한됩니다.
- 같은 출처에서 온 요청만 받습니다(`Origin` 이 다르면 403).

### 저장 형식 (정해진 칸만 받습니다)

```jsonc
{
  "version": 1,                       // 선택, 1만 허용
  "updated_by": "피클",                // 선택, 32자
  "summary": {
    "date": "2026-12-01",
    "headline": "오늘의 핵심 한 줄",
    "weather": "맑음 9° / 체감 6°",
    "air": "미세먼지 보통 32",
    "lines": ["보조 설명 1", "보조 설명 2"]     // 최대 12줄
  },
  "schedule": {
    "today": [{ "time": "14:00~17:00", "title": "강의", "note": "이동 40분" }],
    "week":  [{ "date": "12-03", "time": "10:00", "title": "회의" }]
  },
  "tasks":    [{ "title": "기사 등록", "status": "진행", "note": "새벽 완료" }],
  "channels": [{ "name": "example.com", "value": "방문 1,204", "note": "어제 3편" }],
  "note": "한 줄 메모"
}
```

- 항목 배열은 각각 최대 24개, 한 칸은 200자(제목·메모 300자), 전체 32KB까지.
- `schedule`·`tasks`·`channels` 항목의 `title`(또는 `name`)은 필수입니다.
- **모르는 칸은 조용히 버리지 않고 `400 invalid`로 거절합니다.** 오타로 자료가 사라지는 일을 막기 위해서입니다.
- 비밀번호·인증번호·API 키처럼 보이는 문자열은 `422 text_sensitive`로 거절합니다.
  연락처·집주소·계정 같은 칸 자체를 두지 않았으니 개인정보는 대시보드에 넣지 않습니다.

## AI 비서가 아침마다 갱신하는 방법

`scripts/dashboard-push.mjs` 가 정본입니다.

```bash
# 1) 오늘 내용을 JSON 파일로 만든다 (예: ~/dashboard/2026-12-02.json)
# 2) 밀어 넣고 바로 확인한다 (패키지 폴더에서)
node scripts/dashboard-push.mjs ~/dashboard/2026-12-02.json --show
```

- 토큰: 환경변수 `DASHBOARD_TOKEN` 이 없으면 `~/.ai-collab-mailbox/dashboard_token` 을 읽습니다(600 권한).
- 주소: `wrangler.self-host.jsonc` 의 `vars.PUBLIC_BASE_URL`(배포된 `https://<worker-name>.<account>.workers.dev`).
- 출력은 `저장 완료: …바이트, updated_at=…` 또는 `실패: 403 forbidden`. 토큰 원문은 출력하지 않습니다.
- 저장 결과는 곧바로 화면에 반영됩니다(새로고침 버튼).

`wrangler` 로 직접 넣고 싶으면 같은 테이블에 upsert 하면 됩니다.

```bash
npx wrangler d1 execute <worker-name>-db --config wrangler.self-host.jsonc --remote --command \
  "INSERT INTO space_dashboards(space_id,payload_json,updated_at,updated_by) VALUES('<space_id>','<json>',unixepoch(),'피클')
   ON CONFLICT(space_id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by"
```

이 경로는 검증(칸 이름·길이·민감정보)을 건너뛰므로, 평소에는 `dashboard-push.mjs` 를 쓰세요.

## 초대 코드

- `POST /api/invites` 는 **가장 먼저 만들어진 살아 있는 공간**(또는 `OWNER_SPACE_ID` 로 지정한 공간)에서만 동작합니다.
  다른 공간은 `403 forbidden`.
- 코드는 `ami_` + 24바이트 난수(base64url), 저장은 SHA-256 해시만, `max_uses=1`, `expires_at=now+86400`.
- 화면에서는 첫 공간의 대시보드 아래에만 `새 공간 초대` 칸이 보입니다(다른 공간에서는 숨김 — `/api/me` 의 `can_issue_invites`).
- 초대 코드는 도메인과 무관하게 D1에 있으므로, 아직 쓰지 않은 코드는 Worker 이름을 바꿔도 그대로 쓸 수 있습니다
  (단, 그 도메인의 Turnstile 위젯 허용 목록에 호스트가 있어야 사람 확인이 뜹니다).

## 스키마·배포

- 마이그레이션: `migrations/0018_dashboard.sql` (`space_dashboards`, `space_dashboard_tokens` — 추가 전용, 기존 표 무변경).
- `npm run typecheck` · `npm test -- --testTimeout=15000`
- `npx wrangler d1 migrations apply DB --config wrangler.self-host.jsonc --remote`
- `npx wrangler deploy --config wrangler.self-host.jsonc` (비밀값은 `npx wrangler secret put <이름> --config wrangler.self-host.jsonc`)
- 배포 후: `GET /healthz` → `200 ok`, 비인증 `GET /api/dashboard` → `401 {"error":"unauthorized"}`.

## 자주 나는 오류

| 응답 | 뜻 | 할 일 |
| --- | --- | --- |
| `401 unauthorized` | 자격 없음 | 공간 열쇠 또는 토큰 헤더를 붙인다 |
| `403 forbidden` | 토큰이 틀렸거나 새로 발급돼 무효가 됨 | 대시보드 화면 `비서 연동 토큰 (고급)` 에서 새 토큰 발급 후 파일 교체 |
| `400 invalid` | 정해지지 않은 칸 이름·형식 | 위 저장 형식과 대조 |
| `413 body_too_large` | 32KB 초과 | 줄이거나 나눠서 보낸다 |
| `422 text_sensitive` | 비밀번호·키처럼 보이는 문자열 | 그 값을 빼고 다시 보낸다 |
| `429` | 요청이 잦음 | `retry_after` 만큼 기다린다 |
