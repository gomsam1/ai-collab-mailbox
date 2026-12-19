// 공개 신호 주소(signal URL): 로그인 없이 마지막 글 번호·시각 두 필드만, 토큰 교체 시 옛 주소 무효, 호출 제한.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { resetSignalLimits } from "../src/signal";

const local: Env = {
  ...env,
  KEY_EPOCH: "0",
  SIGNUP_OPEN: "invite",
  SOURCE_HASH_KEY: "source-hash-test-fixture",
  TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
};
const db = env.DB;
const invite = newKey("ami_");
const testToken = "XXXX.DUMMY.TOKEN.XXXX";

type Json = Record<string, any>;

function call(path: string, method = "GET", key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const merged: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key?.startsWith("amk_")) merged["x-mailbox-key"] = key;
  else if (key) merged.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, { method, headers: merged, body: body === undefined ? undefined : JSON.stringify(body) }),
    local,
  );
}
async function ok(response: Promise<Response>): Promise<Json> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<Json>();
}
/** 공개 신호 주소 호출: 열쇠·인증 헤더를 절대 붙이지 않는다. */
const signalGet = (token: string, headers: Record<string, string> = {}) => call(`/signal/${token}`, "GET", undefined, undefined, headers);

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) =>
      db.prepare(sql),
    ),
  );
  await db
    .prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),50,unixepoch()+300)")
    .bind(await sha256hex(invite))
    .run();
  resetSignalLimits();
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) =>
    Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function ownRoom() {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name: "신호방" }));
  return { owner, room };
}

describe("공개 신호 주소", () => {
  it("returns only last_id, last_created_at and last_call_id — no body, author, room id or room name", async () => {
    const { owner, room } = await ownRoom();
    const first = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "첫 번째 글 alpha" }));
    const second = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "두 번째 글 beta" }));
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];
    expect(rotated.signal_url).toBe(`https://mailbox.example.test/signal/${token}`);
    expect(token).toMatch(/^sig_[A-Za-z0-9_-]{40,}$/);

    const response = await signalGet(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const raw = await response.text();
    const body = JSON.parse(raw) as Json;
    expect(Object.keys(body).sort()).toEqual(["last_call_id", "last_created_at", "last_id"]);
    expect(body.last_id).toBe(second.id);
    // 사람이 쓴 글도 호출 글(last_call_id)이다.
    expect(body.last_call_id).toBe(second.id);
    expect(Number.isSafeInteger(body.last_created_at)).toBe(true);
    expect(body.last_created_at).toBeGreaterThan(0);
    // 글 내용·작성자·방 정보가 어떤 형태로도 나가지 않는다.
    expect(raw).not.toContain("alpha");
    expect(raw).not.toContain("beta");
    expect(raw).not.toContain(room.room_id);
    expect(raw).not.toContain("신호방");
    expect(raw).not.toContain("공간 주인");
    expect(first.id).toBeLessThan(second.id);
    // 마지막 글 시각은 실제 글 생성 시각과 같다(가짜 값이 아니다).
    const row = await db.prepare("SELECT created_at FROM messages WHERE id=?").bind(second.id).first<{ created_at: number }>();
    expect(body.last_created_at).toBe(row!.created_at);
  });

  it("answers 0/null for an empty room and skips expired messages", async () => {
    const { owner, room } = await ownRoom();
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];
    expect(await (await signalGet(token)).json()).toEqual({ last_id: 0, last_created_at: null, last_call_id: 0 });

    const live = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "살아 있는 글" }));
    const expired = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key,
      { text: "만료된 글", expires: "2020-01-01" }));
    expect(expired.id).toBeGreaterThan(live.id);
    // 만료된 글은 '삭제되지 않은 최신 글'이 아니므로 그 앞 글을 알린다.
    // last_call_id는 마지막 호출 글(만료된 글)을 가리키지만, 읽을 수 있는 마지막 글 번호로 잘라 준다.
    expect(await (await signalGet(token)).json()).toEqual({
      last_id: live.id, last_created_at: expect.any(Number), last_call_id: live.id,
    });
  });

  it("rejects an unknown or malformed token with 404", async () => {
    const { owner, room } = await ownRoom();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "글" }));
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];
    const wrong = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");

    for (const candidate of [wrong, "sig_short", "amk_" + "a".repeat(32), "not-a-token"]) {
      const response = await signalGet(candidate);
      expect(response.status, candidate).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    // 원래 주소는 계속 살아 있다.
    expect((await signalGet(token)).status).toBe(200);
  });

  it("rotating invalidates the old address at once and the new one keeps working", async () => {
    const { owner, room } = await ownRoom();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "글" }));
    const first = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const oldToken = first.signal_url.split("/signal/")[1];
    expect((await signalGet(oldToken)).status).toBe(200);

    const status = await ok(call(`/api/rooms/${room.room_id}/signal`, "GET", owner.key));
    expect(status.enabled).toBe(true);
    expect(status.created_at).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain("sig_");

    const second = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const newToken = second.signal_url.split("/signal/")[1];
    expect(newToken).not.toBe(oldToken);
    expect((await signalGet(oldToken)).status).toBe(404);
    expect((await signalGet(newToken)).status).toBe(200);

    // 일반 목록·방 정보 어디에도 토큰 원문은 없다.
    const list = await (await call("/api/rooms", "GET", owner.key)).text();
    expect(list).not.toContain("sig_");
    const patch = await (await call(`/api/rooms/${room.room_id}`, "PATCH", owner.key, { name: "신호방2" })).text();
    expect(patch).not.toContain("sig_");
  });

  it("limits calls per source address and returns 429 with retry-after", async () => {
    const { owner, room } = await ownRoom();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "글" }));
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];

    for (let i = 0; i < 180; i += 1) expect((await signalGet(token)).status, `call ${i + 1}`).toBe(200);
    const limited = await signalGet(token);
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(await limited.json()).toEqual({ error: "rate_limited", retry_after: retryAfter });
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    // 다른 출발지는 영향받지 않는다(비서마다 따로 폴링해도 서로 막지 않는다).
    expect((await signalGet(token, { "cf-connecting-ip": "203.0.113.9" })).status).toBe(200);
  });

  it("caps one signal token at 240 calls per minute across source addresses", async () => {
    const { owner, room } = await ownRoom();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "글" }));
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];

    // 출발지 3곳(100+100+40)으로 240번까지는 통과한다(각 출발지는 180번 미만).
    const sources = ["203.0.113.1", "203.0.113.2", "203.0.113.3"];
    const counts = [100, 100, 40];
    for (let s = 0; s < sources.length; s += 1) {
      for (let i = 0; i < counts[s]; i += 1) {
        expect((await signalGet(token, { "cf-connecting-ip": sources[s] })).status, `${sources[s]} ${i + 1}`).toBe(200);
      }
    }
    const limited = await signalGet(token, { "cf-connecting-ip": "203.0.113.4" });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited", retry_after: Number(limited.headers.get("retry-after")) });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("keeps rotate and status to the space owner and never exposes the token to members", async () => {
    const { owner, room } = await ownRoom();
    const member = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
      { kind: "assistant", delivery: "header", name: "비서" }));

    const rotate = await call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", member.key);
    expect(rotate.status).toBeGreaterThanOrEqual(400);
    expect([403, 401]).toContain(rotate.status);
    const status = await call(`/api/rooms/${room.room_id}/signal`, "GET", member.key);
    expect([403, 401]).toContain(status.status);
    // 손님 키로 다른 방의 신호를 만들 수 없다.
    const other = await ok(call("/api/rooms", "POST", owner.key, { name: "다른 방" }));
    const stolen = await call(`/api/rooms/${other.room_id}/signal/rotate`, "POST", member.key);
    expect([403, 401]).toContain(stolen.status);
    // 발급 전 상태는 enabled=false 이고, 응답에 토큰이 없다.
    const fresh = await ok(call(`/api/rooms/${room.room_id}/signal`, "GET", owner.key));
    expect(fresh).toEqual({ enabled: false, created_at: null });
  });
});
