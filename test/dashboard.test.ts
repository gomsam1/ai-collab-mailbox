import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";

const local = {
  ...env,
  KEY_EPOCH: "0",
  SIGNUP_OPEN: "invite",
  SOURCE_HASH_KEY: "source-hash-test-fixture",
  TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
};
const db = env.DB;
const invite = newKey("ami_");
const testToken = "XXXX.DUMMY.TOKEN.XXXX";

type Space = { space_id: string; key: string; recovery_codes: string[] };
type Dashboard = {
  dashboard: Record<string, unknown> | null;
  updated_at: number | null;
  updated_by: string | null;
  ok: boolean;
  token: string;
  error: string;
};

function call(path: string, options: {
  method?: string;
  key?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  bindings?: Env;
} = {}) {
  const { method = "GET", key, token, body, headers = {}, bindings = local } = options;
  const all: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key?.startsWith("amk_")) all["x-mailbox-key"] = key;
  else if (key) all.authorization = "Bearer " + key;
  if (token) all["x-dashboard-token"] = token;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, {
      method,
      headers: all,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    bindings,
  );
}

async function ok<T = Dashboard>(response: Promise<Response>) {
  const r = await response;
  expect(r.status).toBe(200);
  return r.json<T>();
}

async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status).toBe(status);
  expect((await r.json<Dashboard>()).error).toBe(code);
}

function payload() {
  return {
    version: 1,
    updated_by: "피클",
    summary: { date: "2026-12-01", headline: "오늘은 강의가 하나 있습니다", weather: "맑음 9도", air: "보통 32", lines: ["어제 방문 1,204명"] },
    schedule: {
      today: [{ time: "14:00~17:00", title: "귀촌계획서 강의", note: "경기귀농귀촌센터" }],
      week: [{ date: "12-03", time: "10:00", title: "발행인 회의" }],
    },
    tasks: [{ title: "12월 1일자 기사 등록", status: "진행", note: "새벽 등록 완료" }],
    channels: [{ name: "example.com", value: "방문 1,204", note: "어제 발행 3편" }],
    note: "오후 일정은 이동 시간 40분을 넣어 잡았습니다.",
  };
}

const signup = async (): Promise<Space> =>
  ok<Space>(call("/api/spaces", { method: "POST", body: { invite, turnstile: testToken } }));

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) =>
      db.prepare(sql),
    ),
  );
  await db
    .prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),20,unixepoch()+300)")
    .bind(await sha256hex(invite))
    .run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, options: RequestInit) => {
      expect(input).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
      expect(options.method).toBe("POST");
      return Response.json({ success: (options.body as URLSearchParams).get("response") === testToken });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the dashboard closed to anyone without a space credential", async () => {
  const space = await signup();
  const room = await ok<{ room_id: string }>(call("/api/rooms", { method: "POST", key: space.key, body: { name: "비서실" } }));
  const guest = await ok<{ key: string }>(
    call(`/api/rooms/${room.room_id}/participants`, {
      method: "POST", key: space.key, body: { name: "손님", kind: "human" },
    }),
  );
  await denied(call("/api/dashboard"), 401, "unauthorized");
  await denied(call("/api/dashboard", { method: "PUT", body: payload() }), 401, "unauthorized");
  // 참가자 열쇠로는 읽지도 쓰지도 못한다
  await denied(call("/api/dashboard", { key: guest.key }), 403, "forbidden");
  await denied(call("/api/dashboard", { method: "PUT", key: guest.key, body: payload() }), 403, "forbidden");
  // 잘못된 푸시 토큰
  await denied(call("/api/dashboard", { token: "amd_" + "a".repeat(32) }), 403, "forbidden");
  await denied(call("/api/dashboard", { method: "PUT", token: "not-a-token", body: payload() }), 403, "forbidden");
});

it("stores one dashboard per space and returns the newest JSON to the space key", async () => {
  const a = await signup();
  const b = await signup();
  expect((await ok(call("/api/dashboard", { key: a.key }))).dashboard).toBeNull();

  const saved = await ok(call("/api/dashboard", { method: "PUT", key: a.key, body: payload() }));
  expect(saved).toMatchObject({ ok: true, updated_by: "피클" });
  const read = await ok(call("/api/dashboard", { key: a.key }));
  expect(read.updated_at).toBe(saved.updated_at);
  expect(read.dashboard).toMatchObject({
    version: 1,
    updated_by: "피클",
    summary: { headline: "오늘은 강의가 하나 있습니다" },
    schedule: { today: [{ time: "14:00~17:00", title: "귀촌계획서 강의" }] },
    tasks: [{ title: "12월 1일자 기사 등록", status: "진행" }],
    channels: [{ name: "example.com" }],
  });
  // 다른 공간은 이 대시보드를 보지 못한다
  expect((await ok(call("/api/dashboard", { key: b.key }))).dashboard).toBeNull();
  // 같은 공간의 두 번째 저장은 덮어쓴다(행은 하나)
  await ok(call("/api/dashboard", { method: "PUT", key: a.key, body: { summary: { headline: "두 번째" } } }));
  expect((await ok(call("/api/dashboard", { key: a.key }))).dashboard).toMatchObject({ summary: { headline: "두 번째" } });
  expect(await db.prepare("SELECT count(*) AS n FROM space_dashboards").first("n")).toBe(1);
});

it("lets a space-issued push token update and read only that space's dashboard", async () => {
  const a = await signup();
  const b = await signup();
  await denied(call("/api/dashboard/token", { method: "POST", token: "amd_" + "b".repeat(32) }), 403, "forbidden");
  const issued = await ok(call("/api/dashboard/token", { method: "POST", key: a.key }));
  expect(issued.token).toMatch(/^amd_[\w-]{32}$/);
  expect(await db.prepare("SELECT count(*) AS n FROM space_dashboard_tokens").first("n")).toBe(1);
  // 원문은 저장하지 않는다
  const stored = await db.prepare("SELECT token_hash FROM space_dashboard_tokens").first<string>("token_hash");
  expect(stored).not.toContain(issued.token);
  expect(stored).toBe(await sha256hex(issued.token));

  const saved = await ok(call("/api/dashboard", { method: "PUT", token: issued.token, body: payload() }));
  expect(saved.ok).toBe(true);
  expect((await ok(call("/api/dashboard", { token: issued.token }))).dashboard).toMatchObject({ version: 1 });
  // 토큰은 발급한 공간 밖에서는 통하지 않는다
  expect((await ok(call("/api/dashboard", { key: b.key }))).dashboard).toBeNull();

  // 새로 발급하면 이전 토큰은 즉시 무효
  const next = await ok(call("/api/dashboard/token", { method: "POST", key: a.key }));
  expect(next.token).not.toBe(issued.token);
  await denied(call("/api/dashboard", { token: issued.token }), 403, "forbidden");
  expect((await ok(call("/api/dashboard", { token: next.token }))).dashboard).toMatchObject({ version: 1 });
  // 토큰으로는 새 토큰을 발급할 수 없다
  await denied(call("/api/dashboard/token", { method: "POST", token: next.token }), 403, "forbidden");
});

it("accepts only the fixed card slots and never stores secret-looking values", async () => {
  const space = await signup();
  const path = "/api/dashboard";
  await denied(call(path, { method: "PUT", key: space.key, body: { ...payload(), contacts: [{ name: "010-1234-5678" }] } }), 400, "invalid");
  await denied(call(path, { method: "PUT", key: space.key, body: { summary: { headline: "a", house: "계산동" } } }), 400, "invalid");
  await denied(call(path, { method: "PUT", key: space.key, body: { tasks: [{ note: "제목 없음" }] } }), 400, "invalid");
  await denied(call(path, { method: "PUT", key: space.key, body: { tasks: [{ title: "확인", status: 3 }] } }), 400, "invalid");
  await denied(
    call(path, { method: "PUT", key: space.key, body: { summary: { lines: ["비밀번호: abcd1234"] } } }),
    422,
    "text_sensitive",
  );
  await denied(
    call(path, { method: "PUT", key: space.key, body: { tasks: [{ title: "키 보관", note: "sk-live-abcdefghijklmn" }] } }),
    422,
    "text_sensitive",
  );
  // 본문 상한(32KB) 초과
  const huge = { summary: { lines: Array.from({ length: 12 }, () => "가".repeat(3000)) } };
  await denied(call(path, { method: "PUT", key: space.key, body: huge }), 413, "body_too_large");
  // 아무것도 저장되지 않았다
  expect((await ok(call(path, { key: space.key }))).dashboard).toBeNull();
});

it("refuses a cross-origin write and an unknown dashboard path", async () => {
  const space = await signup();
  await denied(call("/api/dashboard", { method: "PUT", key: space.key, body: payload(), headers: { origin: "https://evil.test" } }), 403, "forbidden");
  await denied(call("/api/dashboard/other", { key: space.key }), 404, "not_found");
  await denied(call("/api/dashboard/token", { key: space.key }), 404, "not_found");
});
