#!/usr/bin/env node
// AI 협업 우편함 시스템 — 원클릭 설치 도구
//
// 이 파일 하나로 Cloudflare에 우편함(Worker + D1 데이터베이스)을 만듭니다.
// Node.js 20 이상만 있으면 됩니다. 외부 라이브러리는 쓰지 않습니다(내장 모듈만 사용).
//
//   node install.mjs              설치 시작 (대화형 안내)
//   node install.mjs --yes        묻지 않고 기본값으로 진행 (AI 비서가 실행할 때)
//   node install.mjs --dry-run    실제로 만들지 않고 "무엇을 할지"만 확인
//   node install.mjs --help       사용법 보기
//
// 설치가 끝나면 INSTALL_REPORT.txt 에 결과가, my-keys/ 폴더에 열쇠가 저장됩니다.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = "wrangler.self-host.jsonc";
const REPORT_FILE = "INSTALL_REPORT.txt";
const KEY_DIR = "my-keys";
const STATE_FILE = ".install-state.json";
const TOTAL_STEPS = 8;
const STARTED = new Date();
let currentAuth = "";

// ---------------------------------------------------------------------------
// 화면 출력 도우미 (Windows 한글 콘솔에서도 깨지지 않도록 기호를 최소화합니다)
// ---------------------------------------------------------------------------
const line = () => console.log("-".repeat(64));
const blank = () => console.log("");
function title(text) {
  blank();
  line();
  console.log(text);
  line();
}
function step(n, text) {
  blank();
  console.log(`[${n}/${TOTAL_STEPS}] ${text}`);
}
function ok(text) {
  console.log(`  [OK] ${text}`);
}
function info(text) {
  for (const row of String(text).split("\n")) console.log(`       ${row}`);
}
function warn(text) {
  for (const row of String(text).split("\n")) console.log(`  [!]  ${row}`);
}

/**
 * 실패를 "무엇이 빠졌는지 + 지금 무엇을 하면 되는지" 두 묶음으로 보여 주고 끝냅니다.
 * 설치를 중간에 멈춰도 이미 만든 것(D1 등)은 그대로 남으므로, 고친 뒤 다시 실행하면 이어서 진행합니다.
 */
function fail(headline, causes, nexts) {
  blank();
  line();
  console.log(`설치를 끝내지 못했습니다: ${headline}`);
  line();
  console.log("\n무엇이 문제인가요?");
  for (const row of causes) console.log(`  - ${row}`);
  console.log("\n지금 이렇게 하세요:");
  nexts.forEach((row, index) => console.log(`  ${index + 1}) ${row}`));
  console.log("\n고친 뒤 같은 명령을 다시 실행하면 됩니다. 이미 만든 데이터베이스는 다시 만들지 않습니다.");
  blank();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 명령행 옵션
// ---------------------------------------------------------------------------
const HELP = `
AI 협업 우편함 시스템 — 원클릭 설치 도구 (v1.0.0)

사용법
  node install.mjs                 대화형으로 설치합니다 (권장)
  node install.mjs --yes           묻지 않고 기본값으로 설치합니다 (AI 비서용)
  node install.mjs --dry-run       실제로 만들지 않고 계획만 확인합니다
  node install.mjs --help          이 도움말을 봅니다

자주 쓰는 옵션
  --name <이름>        우편함(Worker) 이름. 기본값 ai-collab-mailbox
  --db-name <이름>     D1 데이터베이스 이름. 기본값 <우편함 이름>-db
  --url <주소>         이미 정한 주소가 있을 때 (예: https://mail.example.com)
  --turnstile-sitekey <키>   Cloudflare Turnstile 사이트 키 (새 공간 가입 화면용)
  --turnstile-secret <키>    Cloudflare Turnstile 비밀 키
  --with-owner-key     관리자용 방장 열쇠(amo_)도 함께 만듭니다 (고급)
  --skip-install       npm install 을 건너뜁니다 (이미 설치한 경우)
  --skip-secrets       비밀값(SOURCE_HASH_KEY) 설정을 건너뜁니다 (고급)
  --skip-bootstrap     첫 공간 자동 생성을 건너뜁니다
  --yes, -y            확인 질문 없이 진행
  --dry-run            아무것도 만들지 않고 계획만 출력

준비물
  1. Cloudflare 무료 계정 (https://dash.cloudflare.com/sign-up)
  2. Cloudflare API 토큰 또는 브라우저 로그인 (방법은 INSTALL_GUIDE.md 참고)
  3. Node.js 20 이상 (https://nodejs.org)

설치가 끝나면
  - 접속 주소와 공간 열쇠(ams_)를 화면에 보여 주고 my-keys/ 폴더에도 저장합니다.
  - 결과는 INSTALL_REPORT.txt 에 남습니다.
`.trimStart();

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}

function option(name, fallback = null) {
  const at = args.findIndex((a) => a === name);
  if (at === -1) return fallback;
  const value = args[at + 1];
  return value && !value.startsWith("--") ? value : fallback;
}
const flags = new Set(args.filter((a) => a.startsWith("--") || a === "-y"));
const DRY_RUN = flags.has("--dry-run");
const YES = flags.has("--yes") || flags.has("-y");
const SKIP_INSTALL = flags.has("--skip-install");
const SKIP_SECRETS = flags.has("--skip-secrets");
const SKIP_BOOTSTRAP = flags.has("--skip-bootstrap");
const WITH_OWNER_KEY = flags.has("--with-owner-key");
const WORKER_NAME = (option("--name", "ai-collab-mailbox") || "").trim();
const DB_NAME = (option("--db-name", `${WORKER_NAME}-db`) || "").trim();
const GIVEN_URL = (option("--url", "") || "").replace(/\/+$/, "");
const TURNSTILE_SITEKEY = (option("--turnstile-sitekey", "") || "").trim();
const TURNSTILE_SECRET = (option("--turnstile-secret", "") || "").trim();

// ---------------------------------------------------------------------------
// 작은 도우미들
// ---------------------------------------------------------------------------
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const newKey = (prefix) => prefix + randomBytes(24).toString("base64url");
const newSpaceId = () => randomBytes(9).toString("base64url");

function ask(question, fallback) {
  if (!process.stdin.isTTY || YES || DRY_RUN) return Promise.resolve(fallback);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`  ${question}${fallback ? ` [${fallback}]` : ""}: `, (answer) => {
      rl.close();
      resolve(answer.trim() || fallback);
    });
  });
}

/** 명령을 실행하고 출력을 모읍니다. 셸을 거치지 않아 공백·한글 경로에서도 안전합니다. */
function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, {
    cwd: ROOT,
    input: options.input,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
    timeout: options.timeout ?? 15 * 60 * 1000,
    shell: false,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    ok: result.status === 0,
    status: result.status,
    stdout,
    stderr,
    all: `${stdout}\n${stderr}`,
    error: result.error,
  };
}

function wranglerCommand() {
  const local = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  if (existsSync(local)) return { command: process.execPath, prefix: [local] };
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", prefix: ["wrangler"] };
}
function wrangler(argv, options) {
  const { command, prefix } = wranglerCommand();
  return run(command, [...prefix, ...argv], options);
}

/** wrangler whoami 는 로그인이 안 되어 있어도 종료 코드 0 을 돌려줄 때가 있어 출력 문구로 판단합니다. */
function authState(result) {
  const text = `${result.all}`;
  if (!result.ok && /authentication|unauthorized|10000/i.test(text)) return "bad-token";
  if (/not authenticated|not logged in|please run `?wrangler login`?/i.test(text)) return "no-login";
  if (/you are logged in/i.test(text) || /account name/i.test(text)) return "ok";
  return result.ok ? "unknown" : "failed";
}

function authLine(result) {
  const rows = `${result.all}`.split("\n").map((r) => r.trim());
  const hit = rows.find((r) => /logged in with|api token|@/i.test(r) && !/token:/i.test(r));
  return (hit ?? "").replace(/\s+/g, " ").slice(0, 160);
}

function looksLikeLoginProblem(result) {
  return /not authenticated|not logged in|authentication error|unauthorized|wrangler login|10000/i.test(`${result.all}`);
}

/** 실패 출력에서 사람이 읽을 만한 마지막 줄만 골라 냅니다(비밀값이 섞일 수 있는 줄은 버립니다). */
function tailOf(result, count = 6) {
  const rows = `${result.all}`.split("\n")
    .map((r) => r.replace(/\u001b\[[0-9;]*m/g, "").trimEnd())
    .filter((r) => r && !/token|secret|bearer|password/i.test(r) && !/^[\s─━=*_>.-]+$/u.test(r));
  return rows.slice(-count).join("\n");
}

function writePrivate(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows 에서는 권한 개념이 달라 무시합니다. */
  }
}

function configText({ databaseId, publicBaseUrl }) {
  const vars = {
    IMAGE_UPLOADS: "on",
    KEY_EPOCH: "0",
    SIGNUP_OPEN: "invite",
  };
  if (publicBaseUrl) vars.PUBLIC_BASE_URL = publicBaseUrl;
  if (TURNSTILE_SITEKEY) vars.TURNSTILE_SITEKEY = TURNSTILE_SITEKEY;
  const body = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: WORKER_NAME,
    main: "src/index.ts",
    compatibility_date: "2026-08-01",
    workers_dev: true,
    preview_urls: false,
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: true, html_handling: "none" },
    observability: { enabled: false, logs: { enabled: false, invocation_logs: false } },
    logpush: false,
    triggers: { crons: ["17 * * * *"] },
    d1_databases: [
      { binding: "DB", database_name: DB_NAME, database_id: databaseId, migrations_dir: "migrations" },
    ],
    vars,
  };
  const header = [
    "// 이 파일은 install.mjs 가 자동으로 만듭니다. 직접 고쳐도 되지만, 다시 설치하면 덮어씁니다.",
    "// 실제 데이터베이스 ID 가 들어 있으므로 GitHub 등에 올리지 마세요(.gitignore 에 들어 있습니다).",
  ].join("\n");
  return `${header}\n${JSON.stringify(body, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// 설치 단계
// ---------------------------------------------------------------------------
const report = {
  started: STARTED.toISOString(),
  mode: DRY_RUN ? "dry-run" : "install",
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  workerName: WORKER_NAME,
  dbName: DB_NAME,
  databaseId: null,
  url: GIVEN_URL || null,
  steps: [],
  keys: [],
  warnings: [],
};
function record(name, status, note = "") {
  report.steps.push({ name, status, note });
  if (status === "ok") ok(note || name);
  else if (status === "skip") info(`건너뜀: ${note}`);
  else warn(`${name}: ${note}`);
}

function writeReport(extra = {}) {
  Object.assign(report, extra, { finished: new Date().toISOString() });
  const rows = [
    "AI 협업 우편함 시스템 — 설치 결과 보고서",
    "========================================",
    `만든 시각: ${report.finished}  (시작 ${report.started})`,
    `실행 방식: ${report.mode}`,
    `Node.js: ${report.node} / ${report.platform}`,
    "",
    `우편함 이름(Worker): ${report.workerName}`,
    `데이터베이스(D1): ${report.dbName}`,
    `데이터베이스 ID: ${report.databaseId ?? "(아직 없음)"}`,
    `접속 주소: ${report.url ?? "(아직 없음)"}`,
    "",
    "단계별 결과",
    ...report.steps.map((s, i) => `  ${i + 1}. [${s.status}] ${s.name} — ${s.note}`),
    "",
    "열쇠 파일",
    ...(report.keys.length ? report.keys.map((k) => `  ${k}`) : ["  (없음)"]),
    "",
    "주의",
    "  - 이 보고서와 my-keys/ 폴더에는 접속 열쇠가 들어 있습니다. 남에게 보내지 말고 안전하게 보관하세요.",
    "  - wrangler.self-host.jsonc 와 my-keys/, 이 보고서는 .gitignore 에 들어 있어 GitHub 에 올라가지 않습니다.",
    "",
    "다음에 할 일",
    "  1) 접속 주소를 열고 '공간 열쇠로 시작'에 ams_ 열쇠를 붙여 넣습니다.",
    "  2) 방을 만들고 '참가자 넣기'로 AI 비서 열쇠(amk_)를 발급해 각 비서에게 전달합니다.",
    "  3) 새 공간을 초대 코드(ami_)로 만들려면 Cloudflare Turnstile 위젯을 만들고 --turnstile-sitekey/--turnstile-secret 로 다시 설치하거나, 대시보드에서 직접 값을 넣습니다.",
    "  4) 자세한 사용법은 MANUAL_USER.md, AI 비서에게 맡길 때는 MANUAL_FOR_AI.md 를 보세요.",
    "",
  ];
  writeFileSync(join(ROOT, REPORT_FILE), rows.join("\n"), "utf8");
}

async function main() {
  title("AI 협업 우편함 시스템 — 설치를 시작합니다");
  info("사람과 여러 AI 비서가 한 방에서 일하는 우편함을 내 Cloudflare 계정에 만듭니다.");
  info("중간에 멈춰도 괜찮습니다. 원인을 고친 뒤 다시 실행하면 이어서 진행합니다.");
  if (DRY_RUN) {
    blank();
    console.log("  지금은 --dry-run(미리보기) 모드입니다. 실제로는 아무것도 만들지 않습니다.");
  }

  // --- 1. Node.js 와 패키지 파일 확인 -------------------------------------
  step(1, "준비물 확인 (Node.js 버전, 패키지 파일)");
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 20) {
    fail(
      "Node.js 버전이 낮습니다",
      [`지금 버전은 ${process.version} 이고, 20 이상이 필요합니다.`],
      [
        "https://nodejs.org 에서 LTS 버전을 내려받아 설치하세요.",
        "설치 후 터미널(명령 프롬프트)을 껐다 켜고 node -v 로 버전을 확인하세요.",
        "다시 node install.mjs 를 실행하세요.",
      ],
    );
  }
  ok(`Node.js ${process.version}`);
  const required = ["package.json", "src/index.ts", "migrations", "public/index.html", "wrangler.example.jsonc"];
  const missing = required.filter((p) => !existsSync(join(ROOT, p)));
  if (missing.length) {
    fail(
      "패키지 파일이 빠져 있습니다",
      [`없는 항목: ${missing.join(", ")}`],
      [
        "압축 파일을 다시 풀어 주세요(압축을 푼 폴더 안에서 실행해야 합니다).",
        "install.mjs 가 있는 폴더에서 실행하고 있는지 확인하세요.",
      ],
    );
  }
  ok("패키지 파일 확인 완료");
  record("준비물 확인", "ok", `Node.js ${process.version}`);

  if (!WORKER_NAME || !/^[a-z0-9][a-z0-9-]{0,52}[a-z0-9]$/.test(WORKER_NAME)) {
    fail(
      "우편함 이름이 올바르지 않습니다",
      [`지금 값: "${WORKER_NAME}"`, "이름은 영문 소문자·숫자·하이픈만 쓸 수 있습니다(2~54자)."],
      ["node install.mjs --name ai-collab-mailbox 처럼 영문 이름을 직접 지정하세요."],
    );
  }
  // --- 2. 설치 계획 확인 ---------------------------------------------------
  step(2, "설치 계획 확인");
  info(`우편함(Worker) 이름 : ${WORKER_NAME}`);
  info(`데이터베이스(D1) 이름: ${DB_NAME}`);
  info(`접속 주소           : ${GIVEN_URL || "(배포한 뒤 자동으로 확인)"}`);
  info(`Turnstile 사이트 키 : ${TURNSTILE_SITEKEY || "(없음 — 새 공간 가입 화면은 나중에 설정)"}`);
  const proceed = await ask("이 이름으로 설치할까요? (y/n)", "y");
  if (proceed && !/^y(es)?$/i.test(proceed)) {
    blank();
    console.log("  설치를 멈췄습니다. 이름을 바꾸려면 --name <이름> 을 붙여 다시 실행하세요.");
    process.exit(0);
  }
  record("설치 계획 확인", "ok", `${WORKER_NAME} / ${DB_NAME}`);

  // --- 3. npm install ------------------------------------------------------
  step(3, "필요한 도구 설치 (npm install)");
  if (SKIP_INSTALL) {
    record("도구 설치", "skip", "--skip-install 로 건너뜀");
  } else if (DRY_RUN) {
    info("미리보기: npm install 을 실행합니다 (지금은 실행하지 않음).");
    record("도구 설치", "skip", "미리보기");
  } else {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const install = run(npm, ["install", "--no-audit", "--no-fund"], { timeout: 20 * 60 * 1000 });
    if (!install.ok) {
      fail(
        "npm install 이 실패했습니다",
        tailOf(install).split("\n").filter(Boolean),
        [
          "인터넷 연결을 확인하세요(회사·학교 네트워크는 npm 저장소가 막혀 있을 수 있습니다).",
          "Windows 라면 명령 프롬프트를 관리자로 열지 않아도 되지만, 폴더 경로에 특수문자가 없는지 확인하세요.",
          "그래도 안 되면 npm config set registry https://registry.npmjs.org/ 를 실행한 뒤 다시 시도하세요.",
        ],
      );
    }
    ok("도구 설치 완료");
    record("도구 설치", "ok", "npm install 완료");
  }

  // --- 4. Cloudflare 인증 확인 --------------------------------------------
  step(4, "Cloudflare 로그인 확인");
  const token = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  if (DRY_RUN) {
    info(`미리보기: CLOUDFLARE_API_TOKEN ${token ? "감지됨" : "없음"} / wrangler whoami 로 확인합니다.`);
    if (!token) {
      info("토큰이 없으면 브라우저 로그인(npx wrangler login)을 먼저 해 두어야 합니다.");
    }
    record("Cloudflare 인증", "skip", "미리보기");
  } else {
    if (!SKIP_INSTALL && !existsSync(join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"))) {
      fail(
        "wrangler(Cloudflare 배포 도구)가 없습니다",
        ["npm install 이 끝나지 않았거나 node_modules 폴더가 지워졌습니다."],
        ["node install.mjs 를 다시 실행해 npm install 부터 진행하세요."],
      );
    }
    const who = wrangler(["whoami"]);
    const state = authState(who);
    if (state !== "ok") {
      fail(
        state === "no-login" ? "Cloudflare 로그인이 되어 있지 않습니다" : "Cloudflare 인증을 확인하지 못했습니다",
        [
          state === "bad-token" || token
            ? "CLOUDFLARE_API_TOKEN 값을 Cloudflare가 받아들이지 않았습니다(만료·권한 부족일 수 있습니다)."
            : "API 토큰이 없고, 브라우저 로그인(npx wrangler login)도 되어 있지 않습니다.",
          ...tailOf(who, 4).split("\n").filter(Boolean),
        ],
        [
          "방법 A(권장, AI 비서도 가능): Cloudflare 대시보드 오른쪽 위 프로필 → My Profile → API Tokens → Create Token → 'Edit Cloudflare Workers' 템플릿 → 계정 선택 → Create. 나온 토큰을 환경변수 CLOUDFLARE_API_TOKEN 에 넣고 다시 실행하세요.",
          "방법 B(직접 설치): 터미널에서 npx wrangler login 을 실행하면 브라우저가 열립니다. Allow 를 누른 뒤 다시 node install.mjs 를 실행하세요.",
          "계정이 여러 개라면 CLOUDFLARE_ACCOUNT_ID 도 함께 지정하세요.",
        ],
      );
    }
    currentAuth = authLine(who) || (token ? "API 토큰으로 인증" : "wrangler 로그인");
    ok("Cloudflare 로그인 확인");
    record("Cloudflare 인증", "ok", currentAuth);
  }

  // --- 5. D1 데이터베이스 만들기 ------------------------------------------
  step(5, "데이터베이스(D1) 만들기");
  let databaseId = report.databaseId;
  if (DRY_RUN) {
    info(`미리보기: wrangler d1 create ${DB_NAME} → 돌려받은 ID 를 ${CONFIG_FILE} 에 기록합니다.`);
    databaseId = "<배포 뒤 자동으로 채워질 D1 ID>";
    record("D1 만들기", "skip", "미리보기");
  } else {
    const created = wrangler(["d1", "create", DB_NAME]);
    const found = (created.all.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [])[0];
    if (found) {
      databaseId = found;
      ok(`데이터베이스 생성: ${DB_NAME}`);
    } else {
      // 이미 있으면 목록에서 찾아 재사용합니다(재실행 시 안전).
      const list = wrangler(["d1", "list", "--json"]);
      let rows = [];
      try {
        const text = list.stdout.slice(list.stdout.indexOf("["));
        rows = JSON.parse(text);
      } catch {
        rows = [];
      }
      const hit = rows.find((r) => (r.name ?? r.database_name) === DB_NAME);
      if (hit) {
        databaseId = hit.uuid ?? hit.database_id;
        warn(`이미 있는 데이터베이스 "${DB_NAME}" 를 다시 사용합니다.`);
      } else if (looksLikeLoginProblem(created)) {
        fail(
          "Cloudflare 로그인이 풀렸습니다",
          tailOf(created, 4).split("\n").filter(Boolean),
          [
            "터미널에서 npx wrangler whoami 로 로그인 상태를 확인하세요.",
            "npx wrangler login 을 다시 실행하거나, CLOUDFLARE_API_TOKEN 을 새로 넣어 주세요.",
            "그 뒤 node install.mjs 를 다시 실행하면 이어서 진행합니다.",
          ],
        );
      } else {
        fail(
          "데이터베이스를 만들지 못했습니다",
          tailOf(created, 6).split("\n").filter(Boolean),
          [
            "API 토큰에 D1 편집 권한이 있는지 확인하세요('Edit Cloudflare Workers' 템플릿에 포함되어 있습니다).",
            "이미 같은 이름이 있는데 보이지 않는다면 Cloudflare 대시보드 → Storage & Databases → D1 에서 이름을 확인하세요.",
            "--db-name <다른이름> 으로 다시 시도할 수도 있습니다.",
          ],
        );
      }
    }
    report.databaseId = databaseId;
    record("D1 만들기", "ok", `${DB_NAME} (${databaseId})`);
  }

  // --- 6. 설정 파일 작성 + 마이그레이션 적용 ------------------------------
  step(6, "설정 파일 작성과 데이터베이스 구조 만들기");
  if (DRY_RUN) {
    info(`미리보기: ${CONFIG_FILE} 를 아래 내용으로 만듭니다.`);
    blank();
    console.log(configText({ databaseId, publicBaseUrl: GIVEN_URL }).split("\n").map((r) => `       ${r}`).join("\n"));
    blank();
    info(`미리보기: wrangler d1 migrations apply ${DB_NAME} --remote (${"0001~0023"} 전체 적용)`);
    record("설정 파일", "skip", "미리보기");
    record("마이그레이션", "skip", "미리보기");
  } else {
    writeFileSync(join(ROOT, CONFIG_FILE), configText({ databaseId, publicBaseUrl: GIVEN_URL }), "utf8");
    ok(`${CONFIG_FILE} 작성`);
    record("설정 파일", "ok", CONFIG_FILE);

    const applied = wrangler(
      ["d1", "migrations", "apply", DB_NAME, "--remote", "--config", CONFIG_FILE],
      { input: "y\n" },
    );
    if (!applied.ok) {
      fail(
        "데이터베이스 구조(테이블)를 만들지 못했습니다",
        tailOf(applied, 8).split("\n").filter(Boolean),
        [
          "위 5단계에서 만든 데이터베이스 ID 가 설정 파일에 제대로 들어갔는지 확인하세요.",
          "npx wrangler d1 migrations apply " + DB_NAME + " --remote --config " + CONFIG_FILE + " 를 직접 실행해 오류 문구를 확인하세요.",
          "이미 적용된 구조가 있으면 이 단계는 '적용할 마이그레이션 없음'으로 지나갑니다.",
        ],
      );
    }
    ok("데이터베이스 구조 준비 완료");
    record("마이그레이션", "ok", "migrations 0001~0023 적용");
  }

  // --- 7. 배포 + 비밀값 + 첫 공간 ------------------------------------------
  step(7, "Cloudflare에 배포하고 첫 공간 만들기");
  let baseUrl = GIVEN_URL || null;
  let spaceKey = null;
  const recoveryCodes = [];
  if (DRY_RUN) {
    info(`미리보기: wrangler deploy --config ${CONFIG_FILE} → 주소 확인 → 비밀값 설정 → 첫 공간 생성 → /healthz 확인`);
    record("배포", "skip", "미리보기");
  } else {
    const deploy = wrangler(["deploy", "--config", CONFIG_FILE]);
    const deployedUrl = (deploy.all.match(/https:\/\/[A-Za-z0-9._-]+\.workers\.dev/) || [])[0];
    if (!deploy.ok && !deployedUrl) {
      fail(
        "배포(deploy)에 실패했습니다",
        tailOf(deploy, 10).split("\n").filter(Boolean),
        [
          "API 토큰에 Workers Scripts 편집 권한이 있는지 확인하세요.",
          "이미 같은 이름의 Worker 가 있다면 --name <다른이름> 으로 다시 실행하세요.",
          `직접 실행해 오류를 보려면: npx wrangler deploy --config ${CONFIG_FILE}`,
        ],
      );
    }
    if (!baseUrl && deployedUrl) {
      baseUrl = deployedUrl.replace(/\/+$/, "");
      // 배포 주소를 알았으니 PUBLIC_BASE_URL 을 넣고 한 번 더 배포합니다.
      writeFileSync(join(ROOT, CONFIG_FILE), configText({ databaseId, publicBaseUrl: baseUrl }), "utf8");
      const redeploy = wrangler(["deploy", "--config", CONFIG_FILE]);
      if (!redeploy.ok) warn("주소를 설정 파일에 넣은 뒤 다시 배포하는 데 실패했습니다. 나중에 다시 배포해 주세요.");
    }
    report.url = baseUrl;
    ok(`배포 완료: ${baseUrl}`);
    record("배포", "ok", baseUrl);

    if (!SKIP_SECRETS) {
      const sourceHashKey = randomBytes(32).toString("base64url");
      const putSource = wrangler(["secret", "put", "SOURCE_HASH_KEY", "--config", CONFIG_FILE], {
        input: `${sourceHashKey}\n`,
      });
      if (!putSource.ok) {
        warn("비밀값 SOURCE_HASH_KEY 설정에 실패했습니다. npx wrangler secret put SOURCE_HASH_KEY --config " + CONFIG_FILE + " 로 직접 넣어 주세요.");
        record("비밀값", "warn", "SOURCE_HASH_KEY 설정 실패");
      } else {
        writePrivate(join(ROOT, KEY_DIR, "SOURCE_HASH_KEY.txt"), `${sourceHashKey}\n`);
        report.keys.push(`${KEY_DIR}/SOURCE_HASH_KEY.txt (서버 비밀값 — 바꾸면 기존 암호화가 풀립니다)`);
        ok("비밀값 SOURCE_HASH_KEY 설정");
        record("비밀값", "ok", "SOURCE_HASH_KEY");
      }
      if (TURNSTILE_SECRET) {
        const putTurnstile = wrangler(["secret", "put", "TURNSTILE_SECRET", "--config", CONFIG_FILE], {
          input: `${TURNSTILE_SECRET}\n`,
        });
        if (putTurnstile.ok) {
          ok("비밀값 TURNSTILE_SECRET 설정");
          record("비밀값", "ok", "TURNSTILE_SECRET");
        } else {
          warn("TURNSTILE_SECRET 설정에 실패했습니다. 나중에 직접 넣어 주세요.");
          record("비밀값", "warn", "TURNSTILE_SECRET 설정 실패");
        }
      }
      if (WITH_OWNER_KEY) {
        const ownerKey = newKey("amo_");
        const putOwner = wrangler(["secret", "put", "OWNER_KEY_SHA256", "--config", CONFIG_FILE], {
          input: `${sha256(ownerKey)}\n`,
        });
        if (putOwner.ok) {
          writePrivate(join(ROOT, KEY_DIR, "방장열쇠_amo.txt"), `${ownerKey}\n`);
          report.keys.push(`${KEY_DIR}/방장열쇠_amo.txt (관리자 API용)`);
          ok("관리자 방장 열쇠 생성");
          record("비밀값", "ok", "OWNER_KEY_SHA256");
        } else {
          warn("OWNER_KEY_SHA256 설정에 실패했습니다.");
          record("비밀값", "warn", "OWNER_KEY_SHA256 설정 실패");
        }
      }
    } else {
      record("비밀값", "skip", "--skip-secrets");
    }

    // 첫 공간(첫 번째 주인 공간)을 데이터베이스에 직접 만듭니다.
    // 이렇게 하면 Turnstile(사람 확인) 설정 전에도 바로 로그인해 쓸 수 있습니다.
    if (!SKIP_BOOTSTRAP) {
      const spaceId = newSpaceId();
      spaceKey = newKey("ams_");
      for (let i = 0; i < 10; i += 1) recoveryCodes.push(newKey("amr_"));
      const sql = [
        `INSERT INTO spaces(id,key_hash,key_epoch,created_at,created_ip_hash,last_seen_at) VALUES('${spaceId}','${sha256(spaceKey)}',0,unixepoch(),NULL,unixepoch());`,
        `INSERT INTO mailbox_meta(key,value) VALUES('epoch_floor',0) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value);`,
        `INSERT INTO recovery_codes(space_id,code_hash,created_at,key_epoch) VALUES ${recoveryCodes
          .map((code) => `('${spaceId}','${sha256(code)}',unixepoch(),0)`)
          .join(",")};`,
      ].join("\n");
      const sqlFile = join(ROOT, ".install-bootstrap.sql");
      writeFileSync(sqlFile, sql, { mode: 0o600 });
      const boot = wrangler(
        ["d1", "execute", DB_NAME, "--remote", "--config", CONFIG_FILE, `--file=${sqlFile}`],
        { input: "y\n" },
      );
      try {
        rmSync(sqlFile);
      } catch {
        /* 남아도 열쇠는 들어 있지 않습니다(해시만). */
      }
      if (!boot.ok) {
        fail(
          "첫 공간을 만들지 못했습니다",
          tailOf(boot, 6).split("\n").filter(Boolean),
          [
            "마이그레이션이 모두 적용됐는지 6단계 로그를 확인하세요.",
            "npx wrangler d1 execute " + DB_NAME + " --remote --config " + CONFIG_FILE + ' --command "SELECT count(*) FROM spaces;" 로 직접 확인할 수 있습니다.',
            "이미 공간이 있다면 --skip-bootstrap 으로 이 단계를 건너뛰고 기존 열쇠로 로그인하세요.",
          ],
        );
      }
      const keyText = [
        "AI 협업 우편함 — 첫 공간 열쇠",
        "================================",
        `접속 주소: ${baseUrl}`,
        "",
        `공간 열쇠(영구, 로그인용):`,
        spaceKey,
        "",
        "로그인 방법: 접속 주소를 연 뒤 '공간 열쇠로 시작'에 위 열쇠를 붙여 넣습니다.",
        "",
        "복구 코드(1회용, 공간 열쇠를 잃었을 때):",
        ...recoveryCodes,
        "",
        "※ 위 값을 남에게 보내지 말고 이 파일을 안전하게 보관하세요.",
      ].join("\n");
      writePrivate(join(ROOT, KEY_DIR, "공간열쇠_ams.txt"), `${keyText}\n`);
      report.keys.unshift(`${KEY_DIR}/공간열쇠_ams.txt (공간 열쇠 + 복구 코드 10개)`);
      ok("첫 공간 생성");
      record("첫 공간", "ok", "공간 열쇠와 복구 코드 10개 생성");
    } else {
      record("첫 공간", "skip", "--skip-bootstrap");
    }

    // --- 서비스 확인 ------------------------------------------------------
    let healthy = false;
    let meOk = false;
    for (let attempt = 0; attempt < 12 && baseUrl; attempt += 1) {
      try {
        const health = await fetch(`${baseUrl}/healthz`, { headers: { "user-agent": "ai-collab-mailbox-installer" } });
        const text = await health.text();
        if (health.ok && text.trim() === "ok") {
          healthy = true;
          break;
        }
      } catch {
        /* 배포 직후에는 주소가 아직 퍼지지 않을 수 있어 잠시 기다립니다. */
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (healthy) {
      ok("/healthz 정상 응답 (200 ok)");
      record("서비스 확인", "ok", "GET /healthz → 200 ok");
    } else {
      warn("/healthz 확인에 실패했습니다. 1~2분 뒤 브라우저에서 주소를 열어 확인해 주세요.");
      record("서비스 확인", "warn", "healthz 응답 없음");
    }
    if (spaceKey && baseUrl) {
      try {
        const me = await fetch(`${baseUrl}/api/me`, { headers: { authorization: `Bearer ${spaceKey}` } });
        meOk = me.ok;
      } catch {
        meOk = false;
      }
      if (meOk) {
        ok("공간 열쇠로 로그인 확인 (/api/me 200)");
        record("열쇠 확인", "ok", "GET /api/me → 200");
      } else {
        warn("공간 열쇠 로그인 확인에 실패했습니다. 주소가 퍼진 뒤 다시 열어 보세요.");
        record("열쇠 확인", "warn", "/api/me 응답 없음");
      }
    }
  }

  // --- 8. 마무리 ----------------------------------------------------------
  step(8, "마무리 정리");
  const state = {
    workerName: WORKER_NAME,
    dbName: DB_NAME,
    databaseId: report.databaseId,
    url: report.url,
    installedAt: new Date().toISOString(),
    version: "1.1.0",
  };
  if (!DRY_RUN) {
    writePrivate(join(ROOT, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
    writeReport();
    ok(`${REPORT_FILE} 저장`);
    ok(`${STATE_FILE} 저장 (다음에 재실행할 때 이어서 진행)`);
  } else {
    info(`미리보기: ${REPORT_FILE}, ${STATE_FILE}, ${KEY_DIR}/ 저장 예정`);
  }

  title(DRY_RUN ? "미리보기 끝 — 실제로는 아무것도 만들지 않았습니다" : "설치가 끝났습니다");
  if (!DRY_RUN) {
    console.log(`  접속 주소 : ${report.url ?? "(주소를 확인하지 못했습니다)"}`);
    if (spaceKey) {
      console.log("  공간 열쇠 : my-keys/공간열쇠_ams.txt 파일에 있습니다");
      blank();
      console.log("  지금 바로 할 일");
      console.log("   1) 위 접속 주소를 브라우저에서 엽니다.");
      console.log("   2) '공간 열쇠로 시작' 칸에 my-keys/공간열쇠_ams.txt 의 ams_ 열쇠를 붙여 넣습니다.");
      console.log("   3) 방 이름을 정하고 방을 만든 뒤, '참가자 넣기'로 AI 비서 열쇠(amk_)를 발급합니다.");
      console.log("   4) 그 열쇠를 각 AI 비서(피클·뮤즈·ChatGPT·Claude 등)에게 전달합니다.");
    } else {
      console.log("  기존 공간 열쇠로 로그인하거나, --skip-bootstrap 없이 다시 실행해 새 공간을 만드세요.");
    }
    blank();
    console.log("  더 자세한 안내: INSTALL_GUIDE.md (설치) · MANUAL_USER.md (사용) · MANUAL_FOR_AI.md (AI 비서)");
  } else {
    console.log("  실제 설치를 하려면 --dry-run 을 빼고 다시 실행하세요: node install.mjs --yes");
  }
  blank();
}

main().catch((error) => {
  fail(
    "예상하지 못한 오류가 났습니다",
    [String(error?.message ?? error)],
    [
      "같은 명령을 한 번 더 실행해 보세요(일시적인 네트워크 오류일 수 있습니다).",
      "INSTALL_GUIDE.md 의 '문제가 생겼을 때' 항목을 확인하세요.",
      "AI 비서에게 이 화면의 마지막 20줄을 그대로 보여 주면 대부분 해결됩니다.",
    ],
  );
});
