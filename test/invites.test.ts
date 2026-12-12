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
type Reply = { code: string; expires_at: number; max_uses: number; can_issue_invites: boolean; room_id: string; key: string; error: string };

function call(path: string, options: {
  method?: string; key?: string; body?: unknown; bindings?: Env; headers?: Record<string, string>;
} = {}) {
  const { method = "GET", key, body, bindings = local, headers = {} } = options;
  const all: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key?.startsWith("amk_")) all["x-mailbox-key"] = key;
  else if (key) all.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, {
      method,
      headers: all,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    bindings,
  );
}
async function ok<T = Reply>(response: Promise<Response>) {
  const r = await response;
  expect(r.status).toBe(200);
  return r.json<T>();
}
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status).toBe(status);
  expect((await r.json<Reply>()).error).toBe(code);
}
const signup = (bindings: Env = local) => ok<Space>(call("/api/spaces", { method: "POST", body: { invite, turnstile: testToken }, bindings }));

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

it("lets only the first space issue a one-use, 24-hour invite code", async () => {
  const first = await signup();
  const second = await signup();
  const now = Math.floor(Date.now() / 1000);

  const issued = await ok(call("/api/invites", { method: "POST", key: first.key, body: {} }));
  expect(issued.code).toMatch(/^ami_[\w-]{32}$/);
  expect(issued.max_uses).toBe(1);
  expect(issued.expires_at).toBeGreaterThanOrEqual(now + 86390);
  expect(issued.expires_at).toBeLessThanOrEqual(now + 86500);

  const row = await db.prepare("SELECT code_hash,max_uses,expires_at FROM invite_codes WHERE code_hash=?")
    .bind(await sha256hex(issued.code))
    .first<{ code_hash: string; max_uses: number; expires_at: number }>();
  expect(row).toMatchObject({ max_uses: 1, expires_at: issued.expires_at });
  // 원문은 저장하지 않는다
  expect(await db.prepare("SELECT count(*) AS n FROM invite_codes WHERE code_hash LIKE 'ami_%'").first("n")).toBe(0);

  // 두 번째 공간은 403
  await denied(call("/api/invites", { method: "POST", key: second.key, body: {} }), 403, "forbidden");
  // 인증 없는 요청·참가자 열쇠·GET은 거절
  await denied(call("/api/invites", { method: "POST", body: {} }), 401, "unauthorized");
  await denied(call("/api/invites", { key: first.key }), 404, "not_found");
});

it("tells the app which space may show the invite button", async () => {
  const first = await signup();
  const second = await signup();
  expect((await ok(call("/api/me", { key: first.key }))).can_issue_invites).toBe(true);
  expect((await ok(call("/api/me", { key: second.key }))).can_issue_invites).toBe(false);
});

it("honours OWNER_SPACE_ID when it is configured", async () => {
  const first = await signup();
  const second = await signup();
  const pinned = { ...local, OWNER_SPACE_ID: second.space_id };
  expect((await ok(call("/api/me", { key: second.key, bindings: pinned }))).can_issue_invites).toBe(true);
  expect((await ok(call("/api/me", { key: first.key, bindings: pinned }))).can_issue_invites).toBe(false);
  await denied(call("/api/invites", { method: "POST", key: first.key, body: {}, bindings: pinned }), 403, "forbidden");
  expect((await ok(call("/api/invites", { method: "POST", key: second.key, body: {}, bindings: pinned }))).code).toMatch(/^ami_/);
});

it("issues a code that actually creates a new space", async () => {
  const first = await signup();
  const issued = await ok(call("/api/invites", { method: "POST", key: first.key, body: {} }));
  const created = await ok<Space>(call("/api/spaces", {
    method: "POST", body: { invite: issued.code, turnstile: testToken },
  }));
  expect(created.space_id).toBeTruthy();
  expect(created.space_id).not.toBe(first.space_id);
  // 일회용: 같은 코드는 두 번 쓸 수 없다
  await denied(call("/api/spaces", { method: "POST", body: { invite: issued.code, turnstile: testToken } }), 403, "forbidden");
  // 새로 만든 공간은 그 자체로 첫 공간이 아니다
  expect((await ok(call("/api/me", { key: created.key }))).can_issue_invites).toBe(false);
});
