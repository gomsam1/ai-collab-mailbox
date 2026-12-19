// v2.19.0: 감시기-AI 분리 환경을 위한 최소 메시지 배치 ACK — GET/POST /r/{방}/ack, me.processed_id.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { resetAckLimits } from "../src/ack";
import { LIMITS } from "../src/policy";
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
  return callWith(local, path, method, key, body, headers);
}
function callWith(
  target: Env, path: string, method = "GET", key?: string, body?: unknown, headers: Record<string, string> = {},
) {
  const merged: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key?.startsWith("amk_")) merged["x-mailbox-key"] = key;
  else if (key) merged.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, { method, headers: merged, body: body === undefined ? undefined : JSON.stringify(body) }),
    target,
  );
}
async function ok(response: Promise<Response>): Promise<Json> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<Json>();
}
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}

/** D1 쓰기(SQL INSERT/UPDATE/DELETE)를 세는 프록시. 무변경 ACK 가 정말 쓰기 0회인지 확인한다. */
function spyingDb() {
  const writes: string[] = [];
  const database = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) writes.push(sql);
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
  return { database, writes };
}

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) => db.prepare(sql)),
  );
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),50,unixepoch()+300)")
    .bind(await sha256hex(invite))
    .run();
  resetAckLimits();
  resetSignalLimits();
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) =>
    Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function ownRoom(name = "ACK 방") {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name }));
  return { owner, room };
}
async function addAssistant(roomId: string, ownerKey: string, name: string) {
  return ok(call(`/api/rooms/${roomId}/participants`, "POST", ownerKey, { kind: "assistant", delivery: "header", name }));
}
const post = (roomId: string, ownerKey: string, text: string) =>
  ok(call(`/api/rooms/${roomId}/messages`, "POST", ownerKey, { text }));

describe("v2.19.0 최소 메시지 배치 ACK", () => {
  it("GET /ack는 자기 processed_id와 방 last_id·last_call_id를 주고, /messages me에도 processed_id가 나온다", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const assistantB = await addAssistant(room.room_id, owner.key, "큐 베타");
    const first = await post(room.room_id, owner.key, "첫 번째 글");
    const second = await post(room.room_id, owner.key, "두 번째 글");

    const initial = await ok(call(`/r/${room.room_id}/ack`, "GET", assistantA.key));
    expect(initial).toMatchObject({ ok: true, processed_id: 0, last_id: second.id, last_call_id: second.id });
    expect(initial.last_call_id).toBeLessThanOrEqual(initial.last_id);

    const updated = await ok(call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: first.id }));
    expect(updated).toEqual({ ok: true, processed_id: first.id, updated: true });

    const after = await ok(call(`/r/${room.room_id}/ack`, "GET", assistantA.key));
    expect(after).toMatchObject({ processed_id: first.id, last_id: second.id });

    // /messages JSON me.processed_id 노출(본인 값).
    const messages = await ok(call(`/r/${room.room_id}/messages`, "GET", assistantA.key));
    expect(messages.me.processed_id).toBe(first.id);
    expect(messages.me.name).toBe("큐 알파");

    // 다른 참가자(큐 베타)의 processed_id는 0 그대로 — 내 ack가 남에게 새지 않는다.
    const other = await ok(call(`/r/${room.room_id}/ack`, "GET", assistantB.key));
    expect(other.processed_id).toBe(0);
    const otherMessages = await ok(call(`/r/${room.room_id}/messages`, "GET", assistantB.key));
    expect(otherMessages.me.processed_id).toBe(0);
  });

  it("멱등·단조 증가: 같은 값·작은 값은 D1 쓰기 0회로 updated:false, 큰 값만 갱신한다", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const m1 = await post(room.room_id, owner.key, "하나");
    const m2 = await post(room.room_id, owner.key, "둘");
    const m3 = await post(room.room_id, owner.key, "셋");

    // GET /ack은 조회만으로 D1 쓰기가 0회다.
    const spy = spyingDb();
    const readOnly = await callWith({ ...local, DB: spy.database }, `/r/${room.room_id}/ack`, "GET", assistantA.key);
    expect(readOnly.status).toBe(200);
    expect(spy.writes).toEqual([]);

    const advance = await ok(call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m3.id }));
    expect(advance).toEqual({ ok: true, processed_id: m3.id, updated: true });

    // 같은 값 재전송 → updated:false, UPDATE 실행 없음.
    spy.writes.length = 0;
    const same = await callWith({ ...local, DB: spy.database }, `/r/${room.room_id}/ack`, "POST", assistantA.key,
      { processed_id: m3.id });
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual({ ok: true, processed_id: m3.id, updated: false });
    expect(spy.writes.filter((sql) => /UPDATE participants/i.test(sql))).toEqual([]);

    // 역행 시도(작은 값) → updated:false, 저장값 유지, 쓰기 0회.
    const backwards = await callWith({ ...local, DB: spy.database }, `/r/${room.room_id}/ack`, "POST", assistantA.key,
      { processed_id: m1.id });
    expect(backwards.status).toBe(200);
    expect(await backwards.json()).toEqual({ ok: true, processed_id: m3.id, updated: false });
    expect(spy.writes.filter((sql) => /UPDATE participants/i.test(sql))).toEqual([]);

    const row = await db.prepare("SELECT processed_message_id AS p FROM participants WHERE id=?")
      .bind(assistantA.participant_id).first<{ p: number }>();
    expect(row?.p).toBe(m3.id);

    // 더 큰 값으로는 다시 올라간다(단조 증가).
    // m2.id > m3.id 인 새 글을 만들어 확인.
    const m4 = await post(room.room_id, owner.key, "넷");
    const forward = await ok(call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m4.id }));
    expect(forward).toEqual({ ok: true, processed_id: m4.id, updated: true });
    expect(m4.id).toBeGreaterThan(Math.max(m1.id, m2.id, m3.id));
  });

  it("잘못된 processed_id(문자열·0·음수·소수·불리언·배열·과대값·방 범위 밖)는 400, 다른 참가자 지정은 무시된다", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const assistantB = await addAssistant(room.room_id, owner.key, "큐 베타");
    const m1 = await post(room.room_id, owner.key, "글 하나");

    const invalid: unknown[] = [
      undefined, null, "1", `${m1.id}`, true, [], {}, 0, -1, 1.5, m1.id + 0.5,
      Number.MAX_SAFE_INTEGER + 1, 1e20, "  1",
    ];
    for (const value of invalid) {
      const response = await call(`/r/${room.room_id}/ack`, "POST", assistantA.key,
        value === undefined ? {} : { processed_id: value });
      expect(response.status, `value=${String(value)}`).toBe(400);
      expect((await response.json<Json>()).error).toBe("processed_id_invalid");
    }
    // JSON으로 NaN·Infinity는 보낼 수 없다 — 깨진 JSON은 bad_request 400.
    const broken = await worker.fetch(new Request(`http://127.0.0.1/r/${room.room_id}/ack`, {
      method: "POST", headers: { "content-type": "application/json", "x-mailbox-key": assistantA.key }, body: '{"processed_id": NaN}',
    }), local);
    expect(broken.status).toBe(400);
    expect((await broken.json<Json>()).error).toBe("bad_request");

    // 이 방의 글 번호 범위를 넘는 값 → 400(앞선 값으로 커서가 영구히 막히는 것 방지).
    const beyond = await call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id + 100000 });
    expect(beyond.status).toBe(400);
    expect((await beyond.json<Json>()).error).toBe("processed_id_invalid");

    // 유효한 값 + participant_id(남의 id)를 섞어 보내도 자기 값만 바뀐다.
    const mixed = await ok(call(`/r/${room.room_id}/ack`, "POST", assistantA.key,
      { processed_id: m1.id, participant_id: assistantB.participant_id }));
    expect(mixed).toEqual({ ok: true, processed_id: m1.id, updated: true });
    const assistantBRow = await db.prepare("SELECT processed_message_id AS p FROM participants WHERE id=?")
      .bind(assistantB.participant_id).first<{ p: number }>();
    expect(assistantBRow?.p).toBe(0);
    const assistantARow = await db.prepare("SELECT processed_message_id AS p FROM participants WHERE id=?")
      .bind(assistantA.participant_id).first<{ p: number }>();
    expect(assistantARow?.p).toBe(m1.id);
  });

  it("권한 경계: 미인증·잘못된 키·폐기 키·재발급 옛 키·다른 방 키는 401/403으로 거절된다", async () => {
    const { owner, room } = await ownRoom("방 A");
    const other = await ownRoom("방 B");
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const otherAssistant = await addAssistant(other.room.room_id, other.owner.key, "남의 비서");
    const m1 = await post(room.room_id, owner.key, "글 하나");
    const otherMsg = await post(other.room.room_id, other.owner.key, "남의 방 글");

    // 키 없음 → 401 key_missing
    await denied(call(`/r/${room.room_id}/ack`, "GET"), 401, "key_missing");
    await denied(call(`/r/${room.room_id}/ack`, "POST", undefined, { processed_id: m1.id }), 401, "key_missing");
    // 잘못된 키 → 403 forbidden
    await denied(call(`/r/${room.room_id}/ack`, "GET", "amk_" + "A".repeat(32)), 403, "forbidden");
    // 다른 방 키로 이 방 ack 조회·수정 → 403
    await denied(call(`/r/${room.room_id}/ack`, "GET", otherAssistant.key), 403, "forbidden");
    await denied(call(`/r/${room.room_id}/ack`, "POST", otherAssistant.key, { processed_id: m1.id }), 403, "forbidden");
    // 이 방 키로 다른 방 ack 조회·수정 → 403
    await denied(call(`/r/${other.room.room_id}/ack`, "GET", assistantA.key), 403, "forbidden");
    await denied(call(`/r/${other.room.room_id}/ack`, "POST", assistantA.key, { processed_id: otherMsg.id }), 403, "forbidden");
    // 공간 주인 키(ams_)를 참가자 키 자리에 넣어도 참가자 ack 대상이 아니다(403).
    await denied(call(`/r/${room.room_id}/ack`, "GET", undefined, undefined, { "x-mailbox-key": owner.key }), 403, "forbidden");

    // 폐기된 키 → 403
    await ok(call(`/api/rooms/${room.room_id}/participants/${assistantA.participant_id}/revoke`, "POST", owner.key));
    await denied(call(`/r/${room.room_id}/ack`, "GET", assistantA.key), 403, "forbidden");
    await denied(call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id }), 403, "forbidden");

    // 재발급 후 옛 키 → 403, 새 키 → 200
    const reissued = await ok(call(`/api/rooms/${room.room_id}/participants/${assistantA.participant_id}/reissue`, "POST", owner.key));
    await denied(call(`/r/${room.room_id}/ack`, "GET", assistantA.key), 403, "forbidden");
    const fresh = await ok(call(`/r/${room.room_id}/ack`, "GET", reissued.key));
    expect(fresh.processed_id).toBe(0);
  });

  it("공개 신호(/signal)에는 참가자별 ACK 상태가 섞이지 않고 기존 3필드만 남는다", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const m1 = await post(room.room_id, owner.key, "신호 글");
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];
    await ok(call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id }));

    const response = await call(`/signal/${token}`, "GET");
    expect(response.status).toBe(200);
    const raw = await response.text();
    const body = JSON.parse(raw) as Json;
    expect(Object.keys(body).sort()).toEqual(["last_call_id", "last_created_at", "last_id"]);
    expect(raw).not.toContain("processed");
    expect(body.last_id).toBe(m1.id);
  });

  it("속도 제한: 참가자별·출발지별 메모리 창을 넘으면 429와 retry_after를 준다(쓰기 없음)", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    const assistantB = await addAssistant(room.room_id, owner.key, "큐 베타");
    const m1 = await post(room.room_id, owner.key, "글");
    const originalAck = LIMITS.ack;
    const originalSource = LIMITS.ack_source;
    try {
      LIMITS.ack = [3, 60];
      resetAckLimits();
      for (let i = 0; i < 3; i += 1) {
        const r = await call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id });
        expect(r.status, `call ${i + 1}`).toBe(200);
      }
      const limited = await call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id });
      expect(limited.status).toBe(429);
      expect((await limited.json<Json>()).error).toBe("rate_limited");
      const retryAfter = Number(limited.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
      const body = await (await call(`/r/${room.room_id}/ack`, "POST", assistantA.key, { processed_id: m1.id })).json<Json>();
      expect(body.retry_after).toBeGreaterThan(0);

      // 다른 참가자는 영향받지 않는다(출발지 창은 shared — 출발지를 바꿔 확인).
      const otherSource = await call(`/r/${room.room_id}/ack`, "GET", assistantB.key, undefined,
        { "cf-connecting-ip": "203.0.113.7" });
      expect(otherSource.status).toBe(200);

      // 출발지별 제한.
      LIMITS.ack = originalAck;
      LIMITS.ack_source = [2, 60];
      resetAckLimits();
      expect((await call(`/r/${room.room_id}/ack`, "GET", assistantA.key, undefined, { "cf-connecting-ip": "203.0.113.8" })).status).toBe(200);
      expect((await call(`/r/${room.room_id}/ack`, "GET", assistantB.key, undefined, { "cf-connecting-ip": "203.0.113.8" })).status).toBe(200);
      const sourceLimited = await call(`/r/${room.room_id}/ack`, "GET", assistantA.key, undefined, { "cf-connecting-ip": "203.0.113.8" });
      expect(sourceLimited.status).toBe(429);
      expect((await sourceLimited.json<Json>()).error).toBe("rate_limited");
    } finally {
      LIMITS.ack = originalAck;
      LIMITS.ack_source = originalSource;
      resetAckLimits();
    }
  });

  it("허용 메서드만 받는다(GET/POST 외 405)", async () => {
    const { owner, room } = await ownRoom();
    const assistantA = await addAssistant(room.room_id, owner.key, "큐 알파");
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const response = await call(`/r/${room.room_id}/ack`, method, assistantA.key, { processed_id: 1 });
      expect(response.status, method).toBe(405);
      expect((await response.json<Json>()).error).toBe("method_not_allowed");
    }
  });
});
