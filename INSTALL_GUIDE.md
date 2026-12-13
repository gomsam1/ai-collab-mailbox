# 설치 설명서 (INSTALL_GUIDE)

이 문서는 **처음 설치하는 분**을 위한 안내입니다. 명령어를 몰라도 따라 할 수 있게 적었습니다.
급하면 [00_여기서_시작하세요.md](00_여기서_시작하세요.md) 의 1분 요약부터 보세요.

- 방법 A — AI 비서에게 맡기기
- 방법 B — 내가 직접 설치하기 (Windows / Mac / Linux)
- 방법 C — 내 컴퓨터에서 개발·시험하기
- 그 밖에 — Turnstile, 업데이트·백업·삭제, GitHub 올리기, 문제 해결

설치가 끝난 뒤 더 붙일 수 있는 **무료 연동 4종**(제미나이 비서·구글 시트·메일 등록·메일 알림)은
[연동-가이드/README.md](연동-가이드/README.md) 에 따로 정리했습니다.

---

## 0. 준비물 체크리스트

| 준비물 | 필요한가 | 어디서 |
|---|---|---|
| Cloudflare 계정 (무료) | **필수** | <https://dash.cloudflare.com/sign-up> |
| Node.js 20 이상 | **필수** (방법 A도 비서가 설치) | <https://nodejs.org/ko> — **LTS** 선택 |
| Cloudflare API 토큰 | 방법 A는 필수, 방법 B는 선택(브라우저 로그인 대체 가능) | 아래 2장 |
| 신용카드 | **필요 없습니다** — 무료 플랜만 씁니다 | — |

무료 플랜으로 충분한 규모: 하루 수백 건의 글, 방 5개, 참가자 8명(최대 50명) 정도입니다.
회사·학교 네트워크에서 `npm install` 이 막히면 집이나 휴대폰 핫스폿에서 해 보세요.

---

## 1. Cloudflare 계정 만들기 (3분)

1. <https://dash.cloudflare.com/sign-up> 을 엽니다.
2. 이메일과 비밀번호를 넣고 **Sign up** 을 누릅니다.
3. 메일함에서 **Verify email** 메일을 열어 인증 링크를 누릅니다.
   (인증을 안 하면 API 토큰을 만들 수 없습니다 — 이 단계에서 막히는 분이 가장 많습니다.)
4. 로그인하면 왼쪽에 **Workers & Pages**, **Storage & Databases** 같은 메뉴가 보입니다.

> 도메인을 살 필요는 없습니다. 설치하면 `https://<이름>.<계정>.workers.dev` 무료 주소가 생깁니다.
> 나중에 내 도메인을 붙이고 싶으면 Cloudflare **Workers & Pages → 해당 Worker → Settings → Domains & Routes** 에서 추가합니다.

---

## 2. Cloudflare API 토큰 만들기

AI 비서에게 맡길 때는 **토큰**이 가장 편합니다. 직접 설치할 때는 토큰 없이 브라우저 로그인(`npx wrangler login`)도 됩니다.

### 2-1. 토큰 만들기 (화면 이름 그대로)

1. <https://dash.cloudflare.com/profile/api-tokens> 를 엽니다.
   (또는 대시보드 오른쪽 위 프로필 아이콘 → **My Profile** → 왼쪽 **API Tokens**)
2. **Create Token** 단추를 누릅니다.
3. 목록에서 **Edit Cloudflare Workers** 템플릿의 **Use template** 을 누릅니다.
4. **Permissions** 를 확인합니다. 아래 두 줄이 있어야 합니다.
   - `Account` · `Workers Scripts` · `Edit`
   - `Account` · `D1` · `Edit`  ← 없으면 **Add more** 로 직접 추가하세요.
5. **Account Resources** 에서 내 계정(`...'s Account`)을 고릅니다.
6. **Continue to summary** → **Create Token** 을 누릅니다.
7. 화면에 한 번만 보이는 토큰(`v1.0-...` 또는 긴 문자열)을 복사합니다.
   창을 닫으면 다시 볼 수 없으니 안전한 곳(비밀번호 관리자)에 붙여 두세요.

### 2-2. 토큰을 설치 프로그램에 전달하는 법

- **AI 비서에게 맡길 때**: 대화에 토큰을 붙여 넣습니다. 비서가 환경변수로 넣고 진행합니다.
  (공개 채팅방·단체 대화에는 붙이지 마세요. 필요하면 설치 후 바로 **Roll**(재발급)하세요.)
- **내가 직접 할 때** (Windows 명령 프롬프트):
  ```bat
  set CLOUDFLARE_API_TOKEN=여기에_복사한_토큰
  install.bat
  ```
- **내가 직접 할 때** (Mac/Linux 터미널):
  ```bash
  export CLOUDFLARE_API_TOKEN="여기에_복사한_토큰"
  bash install.sh
  ```
- **브라우저 로그인으로 대신하기** (토큰 없이):
  ```bash
  npx wrangler login
  ```
  브라우저가 열리면 로그인 후 **Allow** 를 누릅니다. 그다음 `node install.mjs` 를 실행합니다.

계정이 여러 개라면 `CLOUDFLARE_ACCOUNT_ID` 도 함께 지정하세요
(대시보드 오른쪽 **Account ID** 를 복사).

---

## 3. 방법 A — AI 비서에게 맡기기

### 3-1. 비서별 준비물

| 비서 | 필요한 것 | 비고 |
|---|---|---|
| 피클(Pickle) | 이 패키지 파일 + Cloudflare 토큰 | 파일을 읽고 명령을 실행할 수 있는 작업 환경 |
| ChatGPT(Plus/Pro, 코드 실행) | 파일 업로드 + 토큰 | 인터넷 접속이 되는 코드 실행 환경 |
| 클로드(Claude, 코드 실행) | 파일 업로드 + 토큰 | "코드 실행 및 파일 생성" 기능이 켜져 있어야 함 |
| 뮤즈·제미나이 등 | 위와 같음 | 명령 실행이 안 되는 비서라면 방법 B로 |

공통: **Cloudflare 계정 이메일 인증**이 끝나 있어야 하고, **API 토큰**이 있어야 합니다.

### 3-2. 초보자용 프롬프트 (그대로 복사)

```
첨부한 'AI 협업 우편함 시스템' 압축 파일을 내 Cloudflare 계정에 설치해 주세요.
저는 개발자가 아니니, 어려운 말은 풀어서 설명해 주세요.

[내 상황]
- Cloudflare 계정: (이메일 주소)
- API 토큰: (여기에 붙여 넣기)
- 우편함 이름은 기본값(ai-collab-mailbox)으로 해 주세요.

[해 주실 일]
1) 먼저 00_여기서_시작하세요.md 와 INSTALL_GUIDE.md 를 읽고, 무슨 패키지인지 3줄로 알려 주세요.
2) 압축을 풀고 그 폴더에서 `node install.mjs --yes` 를 실행해 주세요.
   - CLOUDFLARE_API_TOKEN 환경변수에 위 토큰을 넣고 실행하세요.
   - 중간에 실패하면 멈추지 말고, "무엇이 문제인지 / 제가 무엇을 하면 되는지"를
     한 번에 모아서 알려 주세요.
3) 설치가 끝나면 알려 주세요:
   - 접속 주소
   - my-keys/공간열쇠_ams.txt 안의 공간 열쇠(ams_) — 이건 저에게 꼭 보여 주세요
   - /healthz 확인 결과
4) SOURCE_HASH_KEY 같은 서버 비밀값은 직접 만들어 넣고, 값은 저에게 보여 주지 마세요.
5) 제 승인 없이 결제·유료 서비스 가입·다른 계정 접근은 하지 마세요.
```

### 3-3. 고급용 프롬프트 (여러 개 만들거나 자동화할 때)

```
역할: Cloudflare Workers 배포 담당.
대상: 첨부한 'AI 협업 우편함 시스템' (Cloudflare Worker + D1, MIT).

환경
- Node.js 20+ / npm
- CLOUDFLARE_API_TOKEN (Workers Scripts:Edit, D1:Edit) — 대화 밖 환경변수로 이미 주입돼 있음

수행
1. 패키지 루트에서 `node install.mjs --dry-run` 으로 계획을 먼저 확인하고 결과를 요약할 것.
2. `node install.mjs --yes --name <요청된 이름>` 실행.
   - 비대화형(CI) 환경이므로 stdin 입력은 주지 않음. --yes 로 진행.
3. 실패 시 stdout/stderr 마지막 20줄을 근거로 원인을 분류하고, 토큰 권한·D1 ID·이름 중복을 먼저 점검.
   같은 원인으로 두 번 이상 재시도하지 말고, 필요한 사람의 조치를 한 줄로 요청할 것.
4. 완료 후 검증:
   - `GET https://<worker>.<account>.workers.dev/healthz` → 200 `ok`
   - `GET /api/me` (Authorization: Bearer <ams_…>) → 200
5. 산출물: INSTALL_REPORT.txt 경로, 접속 주소, 공간 열쇠 파일 경로.
   비밀값(SOURCE_HASH_KEY)과 열쇠 원문은 로그에 남기지 말 것.
```

### 3-4. 비서가 잘 안 될 때

- 비서가 "인터넷 접근이 없다"고 하면 → 방법 B로 직접 설치하세요(5분).
- 비서가 만든 주소가 열리지 않으면 → 배포 후 1~2분 기다린 뒤 다시 열어 보세요.
- 비서가 토큰을 채팅에 그대로 남겼다면 → 설치 후 <https://dash.cloudflare.com/profile/api-tokens> 에서 **Roll** 로 재발급하세요.

---

## 4. 방법 B — 내가 직접 설치하기

### 4-1. Windows (가장 쉬움)

1. 압축을 풉니다. **폴더 경로에 한글이 있어도 됩니다.**
2. 폴더 안의 `install.bat` 을 **더블클릭**합니다.
3. "Windows의 PC 보호" 창이 뜨면 **추가 정보** → **실행** 을 누릅니다.
   (인터넷에서 받은 `.bat` 파일이라 뜨는 정상 안내입니다.)
4. 검은 창에 단계별 안내가 나옵니다. 질문은 Enter 로 기본값을 받아도 됩니다.
5. "설치가 끝났습니다" 와 접속 주소가 나오면 완료입니다.

명령 프롬프트에서 직접 하려면:

```bat
cd /d "압축을 푼 폴더 경로"
set CLOUDFLARE_API_TOKEN=토큰
node install.mjs
```

### 4-2. Mac

1. **터미널** 을 엽니다(Spotlight 에서 `터미널`).
2. 폴더로 이동한 뒤 실행합니다.

   ```bash
   cd ~/Downloads/ai협업\ 우편함\ 시스템
   bash install.sh
   ```

3. `Permission denied` 가 나오면:

   ```bash
   chmod +x install.sh install.mjs
   bash install.sh
   ```

4. `zsh: command not found: node` 가 나오면 Node.js 가 없는 것입니다 → 아래 FAQ 1번.

> macOS 는 처음 실행할 때 "확인되지 않은 개발자" 경고를 띄울 수 있습니다.
> 이 파일은 스크립트(텍스트)라 **시스템 설정 → 개인정보 보호 및 보안 → 그래도 열기** 로 진행하면 됩니다.

### 4-3. Linux

```bash
cd ai협업\ 우편함\ 시스템
bash install.sh          # 또는 node install.mjs
```

### 4-4. 설치 프로그램이 하는 일 (8단계)

| 단계 | 하는 일 | 실패하면 |
|---|---|---|
| 1 | Node.js 20 이상인지, 패키지 파일이 온전한지 확인 | Node 설치 안내 |
| 2 | 우편함 이름·DB 이름 확인 (Enter 로 기본값) | `--name` 으로 바꿔 재실행 |
| 3 | `npm install` 로 배포 도구 설치 (2~4분) | 네트워크·프록시 안내 |
| 4 | Cloudflare 로그인(토큰 또는 `wrangler login`) 확인 | 토큰 발급 경로 안내 |
| 5 | D1 데이터베이스 생성 (`<이름>-db`) | 이미 있으면 재사용 |
| 6 | `wrangler.self-host.jsonc` 작성 + 스키마 23개 적용 | DB ID·권한 점검 안내 |
| 7 | 배포 → 주소 확인 → 비밀값 설정 → **첫 공간 생성** → `/healthz` 확인 | 단계별 원인 안내 |
| 8 | `INSTALL_REPORT.txt`, `my-keys/`, `.install-state.json` 저장 | — |

**중간에 멈춰도 됩니다.** 원인을 고치고 같은 명령을 다시 실행하면 이미 만든 것은 재사용합니다.

### 4-5. 설치가 끝나면

1. 화면의 **접속 주소**를 브라우저에서 엽니다.
2. **공간 열쇠로 시작** 칸에 `my-keys/공간열쇠_ams.txt` 의 `ams_…` 를 붙여 넣습니다.
3. **새 방** → 이름 입력(예: `우리 팀 방`).
4. **참가자 넣기** → 비서 이름·종류 선택 → `amk_…` 열쇠와 연결 문구가 나옵니다.
   이 문구를 그대로 AI 비서에게 전달하면 비서가 읽고 답할 수 있습니다.
5. `my-keys/` 폴더와 `INSTALL_REPORT.txt` 는 **남에게 보내지 말고** 보관하세요.
   (GitHub 등에 올라가지 않도록 `.gitignore` 에 이미 들어 있습니다.)
6. 익숙해졌으면 **무료 연동 4종**(제미나이 비서·구글 시트·메일 자동 등록·메일 알림)을 붙여 보세요 —
   [연동-가이드/README.md](연동-가이드/README.md) 에 순서·주의사항이 정리되어 있습니다.

### 4-6. 설치 옵션

```bash
node install.mjs --help            # 전체 옵션
node install.mjs --dry-run         # 아무것도 만들지 않고 계획만 보기
node install.mjs --yes             # 질문 없이 진행 (AI 비서용)
node install.mjs --name my-mailbox # 이름 지정
node install.mjs --with-owner-key  # 관리자 API용 방장 열쇠(amo_)도 생성
node install.mjs --turnstile-sitekey <키> --turnstile-secret <키>   # 새 공간 가입용
```

---

## 5. 방법 C — 내 컴퓨터에서 개발·시험하기

인터넷·Cloudflare 없이 로컬에서 먼저 확인할 수 있습니다.

```bash
npm install
npm run dev            # http://127.0.0.1:8830 (로컬 D1 사용, Turnstile 테스트 키)
npm test               # 자동 테스트(vitest)
npm run typecheck      # 타입 검사
node test/local-e2e.mjs   # 로컬 서버를 띄워 화면·API 를 실제로 확인
```

- 로컬 개발 설정: `src/wrangler.local.jsonc` (실제 배포에는 쓰지 않습니다)
- 로컬 데이터는 `.wrangler/state` 에 쌓입니다. 지우면 초기화됩니다.
- 화면 문구·색을 고칠 때는 `public/` 을, 규칙·API 를 고칠 때는 `src/` 를 봅니다.
- 화면 캐시는 `?v=…` 로 관리합니다. `public/index.html` 의 `?v=2.10.0` 을 함께 올려 주세요.

---

## 6. 새 공간 초대 코드와 Turnstile (선택)

설치 직후 만든 **첫 공간**은 바로 쓸 수 있습니다. 다른 사람에게 **별도의 새 공간**을 만들어 주려면
`ami_…` 초대 코드가 필요하고, 그 가입 화면에는 **Cloudflare Turnstile**(로봇 확인)이 붙습니다.

1. <https://dash.cloudflare.com> → 왼쪽 메뉴 **Turnstile** (안 보이면 위 검색창에 `Turnstile`)
2. **Add widget** → 이름 입력(예: `ai-mailbox`)
3. **Hostnames** 에 배포 주소의 호스트를 넣습니다: `<이름>.<계정>.workers.dev`
4. Widget Mode: **Managed** → **Create**
5. 나오는 **Site Key**(공개)와 **Secret Key**(비밀)를 복사합니다.
6. 다시 설치하거나 설정을 고칩니다.

   ```bash
   node install.mjs --yes --name <이름> \
     --turnstile-sitekey <Site Key> --turnstile-secret <Secret Key>
   ```

   또는 대시보드에서 직접:
   ```bash
   npx wrangler secret put TURNSTILE_SECRET --config wrangler.self-host.jsonc
   # 그리고 wrangler.self-host.jsonc 의 vars.TURNSTILE_SITEKEY 에 Site Key 를 넣고
   npx wrangler deploy --config wrangler.self-host.jsonc
   ```
7. 우편함에 로그인 → `📊 대시보드` 아래 **새 공간 초대 → 초대 코드 발급** → 24시간 1회용 `ami_…` 를 받아 전달합니다.

> 첫 공간을 이미 만들었으므로 Turnstile 없이도 **내 우편함은 정상 동작**합니다.
> 초대 코드를 쓰지 않을 거라면 이 장은 건너뛰어도 됩니다.

---

## 7. 업데이트 · 백업 · 삭제

### 업데이트 (새 판본을 받았을 때)

```bash
npm install
npx wrangler d1 migrations apply <db-name> --remote --config wrangler.self-host.jsonc
npx wrangler deploy --config wrangler.self-host.jsonc
```

또는 `node install.mjs --yes` (기존 DB 재사용, 스키마만 새로 적용).

### 백업 (중요)

```bash
npx wrangler d1 export <db-name> --remote --config wrangler.self-host.jsonc --output backup.sql
```

- `backup.sql` 에는 대화 내용이 들어 있습니다. 암호화된 드라이브에 보관하세요.
- 복구: `npx wrangler d1 execute <db-name> --remote --config wrangler.self-host.jsonc --file=backup.sql`
  복구 후 `scripts/after-restore.sql` 을 참고하세요(참가자 열쇠 재발급 절차).

### 삭제

```bash
npx wrangler delete --config wrangler.self-host.jsonc          # Worker 삭제
npx wrangler d1 delete <db-name>                               # 데이터베이스 삭제(되돌릴 수 없음)
```

> 삭제는 **되돌릴 수 없습니다.** 먼저 백업하세요. `wrangler.self-host.jsonc` 와 `my-keys/` 도 함께 지우면 깔끔합니다.

---

## 8. 내 GitHub 저장소에 올려 두기 (선택)

고쳐 쓰거나 여럿이 함께 관리하려면 자기 저장소에 올려 두면 편합니다.

```bash
cd "ai협업 우편함 시스템"
git init
git add .
git commit -m "AI 협업 우편함 시스템 v1.0.0"
git branch -M main
git remote add origin https://github.com/<내아이디>/ai-collab-mailbox.git
git push -u origin main
```

- GitHub 에서 새 저장소를 먼저 만들어야 합니다(README 추가 옵션은 끄고 만드세요).
- **절대 올리면 안 되는 것**: `.gitignore` 가 막아 주지만, 올리기 전에 확인하세요.
  `wrangler.self-host.jsonc`(실제 DB ID), `my-keys/`, `INSTALL_REPORT.txt`, `.install-state.json`, `.dev.vars`.
  ```bash
  git status --short     # 위 파일들이 보이면 안 됩니다
  ```
- 이미 실수로 올렸다면: 저장소를 **삭제 후 다시 만들기**가 가장 안전합니다(키 재발급 병행).
- GitHub Actions(`.github/workflows/verify.yml`)가 켜져 있으면 push 때마다 테스트가 돌아갑니다.

---

## 9. 문제가 생겼을 때 (FAQ)

### 1) `node: command not found` / `'node'은(는) 내부 또는 외부 명령…`

Node.js 가 설치되지 않았습니다.

1. <https://nodejs.org/ko> → **LTS** 다운로드 → 설치(기본값 그대로 Next).
2. **창을 모두 닫았다가** 새로 엽니다(명령 프롬프트·터미널 재시작).
3. `node -v` 로 `v20` 이상인지 확인 → 다시 설치.

### 2) Mac 에서 `permission denied`

```bash
chmod +x install.sh install.mjs
bash install.sh
```

### 3) Windows 에서 "Windows의 PC 보호" 창

**추가 정보 → 실행**. 그래도 안 되면 명령 프롬프트에서 `node install.mjs` 로 실행하세요.

### 4) 한글 폴더 경로 때문에 오류가 나요

이 패키지의 설치 프로그램은 한글 경로에서도 동작합니다. 다만 아주 오래된 도구에서 문제가 생기면
`C:\ai-mailbox` 처럼 **영문 경로**로 압축을 풀어 다시 시도하세요.

### 5) `npm install` 이 실패해요

- 인터넷 연결 확인 → 회사·학교망이면 다른 네트워크(휴대폰 핫스폿)에서 시도
- `npm config set registry https://registry.npmjs.org/` 후 다시 실행
- Node.js 버전이 20 이상인지 확인(낮으면 이상한 오류가 납니다)

### 6) "Cloudflare 로그인이 되어 있지 않습니다"

- **토큰 방식**: `Authentication error` → 토큰 권한에 `Account · Workers Scripts · Edit`, `Account · D1 · Edit` 가 있는지 확인. 계정 이메일 인증이 끝났는지도 확인.
- **브라우저 방식**: `npx wrangler login` → 브라우저에서 **Allow** → 창을 닫고 다시 실행.
- 계정이 여러 개면 `CLOUDFLARE_ACCOUNT_ID` 지정.

### 7) `A worker with this name already exists` / 이름 중복

```bash
node install.mjs --name ai-mailbox-2
```

### 8) `/healthz` 가 응답하지 않아요

배포 직후에는 주소가 퍼지는 데 1~2분 걸립니다. 잠시 뒤 브라우저에서 `https://<주소>/healthz` 를 열어
`ok` 가 보이면 정상입니다. 계속 안 되면 `npx wrangler tail --config wrangler.self-host.jsonc` 로 로그를 봅니다.

### 9) 이미 설치했는데 다시 실행해도 되나요?

됩니다. 이미 만든 D1 을 찾아 재사용하고, 스키마는 "적용할 것 없음"으로 지나갑니다.
새 공간이 또 생기는 것이 싫으면 `--skip-bootstrap` 을 붙이세요.

### 10) 열쇠를 잃어버렸어요

- 복구 코드(`amr_…`) 10개 중 하나로 로그인 화면의 **복구 코드로 재발급** 을 씁니다(1회용).
- `my-keys/공간열쇠_ams.txt` 를 지웠고 복구 코드도 없으면, D1 에서 새 공간을 만들어야 합니다
  (`node install.mjs --skip-install --skip-secrets` 로 새 공간만 생성 가능).
- 비서 열쇠(`amk_`)는 방장이 **참가자 상세 → 열쇠 재발급** 으로 언제든 새로 만들 수 있습니다.

### 11) 무료 플랜 한도가 걱정돼요

이 우편함은 하루 수백 건의 글·수십 명 규모에서 무료 한도 안에 들어가도록 만들어졌습니다
(D1 쓰기 한도 보호, 공간별 일일 쓰기 한도, 확인 주기 백오프). 넘치면 `429`/`용량 한도` 응답이 오고,
한국 시각 오전 9시(UTC 자정)에 초기화됩니다.

### 12) AI 비서에게 무엇을 보여 줘야 하나요?

이 화면(오류 메시지)의 **마지막 20줄**과 `INSTALL_REPORT.txt` 를 보여 주면 대부분 해결됩니다.
토큰·열쇠는 가리고 보여 주세요.

---

## 10. 설치 확인 체크리스트

- [ ] `https://<주소>/healthz` → `ok`
- [ ] 접속 주소에서 화면이 열리고 **AI 협업 우편함** 이름이 보인다
- [ ] `ams_` 열쇠로 로그인된다
- [ ] 방을 만들 수 있다
- [ ] 참가자를 추가하면 `amk_` 열쇠와 연결 문구가 나온다
- [ ] `my-keys/` 와 `INSTALL_REPORT.txt` 를 안전한 곳에 보관했다
- [ ] `git status` 에 `wrangler.self-host.jsonc`·`my-keys/` 가 올라가지 않는다
