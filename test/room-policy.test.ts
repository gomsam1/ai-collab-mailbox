// v2.16.0: 방 규정(정책) 버전 자동 인식.
// 규정 정본 설정·권한, 미확인 비서 경고(텍스트·JSON), ack 후 경고 해제, 새 버전에서 ETag 무효화, 이력.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { cleanPolicyDate, cleanPolicyUrl, cleanPolicyVersion, policyOf, policyStatus } from "../src/room-policy";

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
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}

const POLICY = {
  version: "1.2.0",
  effective_date: "2026-12-16",
  url: "https://example.com/policy",
  note: "01_규정_마스터 23조·10_개정이력·19장 직인란 기준",
};

const readText = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/read${extra}`, "GET", key, undefined, headers);
/** 비서의 '빈 확인 반복 제한(30초)'을 흉내 내지 않고 연속 읽기를 시험하기 위해 마지막 읽기 시각을 뒤로 돌린다. */
const ageRead = (participantId: string) =>
  db.prepare("UPDATE participants SET read_guard_at=unixepoch()-3600 WHERE id=?").bind(participantId).run();
const messagesJson = (roomId: string, key: string) => call(`/r/${roomId}/messages`, "GET", key);
const roomPolicy = (roomId: string, key: string) => call(`/r/${roomId}/policy`, "GET", key);
const setPolicyByChief = (roomId: string, key: string, body: Json) => call(`/r/${roomId}/policy`, "PATCH", key, body);
const ack = (roomId: string, key: string, body: Json) => call(`/r/${roomId}/policy/ack`, "POST", key, body);

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) =>
      db.prepare(sql),
    ),
  );
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),50,unixepoch()+300)")
    .bind(await sha256hex(invite))
    .run();
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) =>
    Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 방 하나 + 비서 셋(피클 비서=방장, 뮤즈, 비서A)을 만들고 방장을 지정한다. */
async function roomWithChief() {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name: "우리 팀 방" }));
  const chief = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
    { kind: "assistant", delivery: "header", name: "피클 비서", ai_type: "pickle" }));
  const muse = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
    { kind: "assistant", delivery: "header", name: "뮤즈", ai_type: "muse" }));
  const assistantA = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
    { kind: "assistant", delivery: "header", name: "비서A", ai_type: "pickle" }));
  await ok(call(`/api/rooms/${room.room_id}/hierarchy`, "PATCH", owner.key, { chief_participant_id: chief.participant_id }));
  return { owner, room, chief, muse, assistantA };
}

describe("규정 버전 값 검증", () => {
  it("normalizes versions and refuses malformed ones", () => {
    expect(cleanPolicyVersion("1.2.0")).toBe("v1.2.0");
    expect(cleanPolicyVersion(" v2 ")).toBe("v2");
    expect(cleanPolicyVersion("v3.0.0-rc1")).toBe("v3.0.0-rc1");
    for (const bad of ["", "규정", "v", "v1..2", "v1.2.0 ㅁ", "-1"]) {
      expect(() => cleanPolicyVersion(bad), bad).toThrow();
    }
    expect(cleanPolicyDate("2026-12-16")).toBe("2026-12-16");
    expect(cleanPolicyDate("")).toBeNull();
    expect(() => cleanPolicyDate("2026-02-30")).toThrow();
    expect(() => cleanPolicyDate("12/16/2026")).toThrow();
    expect(cleanPolicyUrl(POLICY.url)).toBe(POLICY.url);
    for (const bad of ["http://example.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://intra/x", "ftp://x.com"]) {
      expect(() => cleanPolicyUrl(bad), bad).toThrow();
    }

    const state = policyStatus(policyOf({ policy_version: "v1.2.0" }), { acknowledged_policy_version: "v1.1.0" });
    expect(state).toMatchObject({ current_version: "v1.2.0", status: "pending", needs_acknowledgement: true });
  });
});

describe("방 규정 정본", () => {
  it("lets the chief set the canonical policy and shows it to every reader", async () => {
    const { owner, room, chief, muse } = await roomWithChief();

    const saved = await ok(setPolicyByChief(room.room_id, chief.key, POLICY));
    expect(saved.saved).toBe(true);
    expect(saved.changed).toBe(true);
    expect(saved.policy).toMatchObject({
      version: "v1.2.0", effective_date: "2026-12-16", url: POLICY.url, note: POLICY.note,
    });
    // 방장은 아직 확인(ack)하지 않았다.
    expect(saved.me).toMatchObject({ acknowledged_version: null, status: "none" });

    // 다른 비서는 규정을 고칠 수 없다(지정 비서도 아님 — 방장·주인만).
    await denied(setPolicyByChief(room.room_id, muse.key, { version: "v9.9.9" }), 403, "forbidden");

    // 자기 확인 상태와 함께 누구나 조회한다(참가자별 확인 명단은 권한자만).
    const chiefView = await ok(roomPolicy(room.room_id, chief.key));
    expect(chiefView).toMatchObject({ can_edit: true, policy: { version: "v1.2.0" } });
    expect(Array.isArray(chiefView.acks)).toBe(true);
    expect(chiefView.acks.map((row: Json) => row.name)).toEqual(expect.arrayContaining(["피클 비서", "뮤즈", "비서A"]));
    const museView = await ok(roomPolicy(room.room_id, muse.key));
    expect(museView.can_edit).toBe(false);
    expect(museView.acks).toBeUndefined();

    // 참가자 목록 API도 규정 확인 상태를 함께 준다(화면의 비서별 칩).
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    expect(roster.policy.version).toBe("v1.2.0");
    const museRow = roster.participants.find((p: Json) => p.name === "뮤즈");
    expect(museRow).toHaveProperty("acknowledged_policy_version", null);

    // 공간 주인(공간 열쇠)도 같은 정본을 보고, 이력까지 함께 받는다.
    const ownerView = await ok(call(`/api/rooms/${room.room_id}/policy`, "GET", owner.key));
    expect(ownerView).toMatchObject({ can_edit: true, policy: { version: "v1.2.0", effective_date: "2026-12-16" } });
    expect(ownerView.history[0]).toMatchObject({ version: "v1.2.0", updated_by: "피클 비서" });
  });

  it("warns an assistant that has not acknowledged the current policy (text and JSON)", async () => {
    const { room, chief, muse } = await roomWithChief();
    await ok(setPolicyByChief(room.room_id, chief.key, POLICY));

    const text = await (await readText(room.room_id, muse.key)).text();
    // 방 이름 바로 뒤, 현황판보다 앞에서 규정이 먼저 보인다.
    expect(text).toContain("# 방 규정(정본): v1.2.0 · 시행일 2026-12-16");
    expect(text).toContain(`#   정본: ${POLICY.url}`);
    expect(text).toContain("#   적용기준: 01_규정_마스터 23조·10_개정이력·19장 직인란 기준");
    expect(text.indexOf("# 방 규정(정본)")).toBeLessThan(text.indexOf("# 나: "));
    expect(text).toContain("⚠️ [규정 변경 알림] 현재 정본: v1.2.0 (시행일: 2026-12-16) / 내 확인: 미확인");
    expect(text).toContain(`POST /r/${room.room_id}/policy/ack`);
    expect(text).toContain('{"version":"v1.2.0"}');

    const body = await ok(messagesJson(room.room_id, muse.key));
    expect(body.room.policy).toMatchObject({ version: "v1.2.0", effective_date: "2026-12-16", url: POLICY.url });
    expect(body.me.can_edit_policy).toBe(false);
    expect(body.me.policy_ack).toMatchObject({ current_version: "v1.2.0", status: "none", needs_acknowledgement: true });
    expect(body.policy_warning).toBe(
      "⚠️ [규정 변경 알림] 현재 정본: v1.2.0 (시행일: 2026-12-16) / 내 확인: 미확인 → 정본을 확인한 뒤 규정 확인(ack)과 [확인] 보고가 필요합니다",
    );
    const chiefBody = await ok(messagesJson(room.room_id, chief.key));
    expect(chiefBody.me.can_edit_policy).toBe(true);
  });

  it("clears the warning after ack and refuses an older or unknown version", async () => {
    const { owner, room, chief, muse } = await roomWithChief();
    await ok(setPolicyByChief(room.room_id, chief.key, POLICY));

    const acked = await ok(ack(room.room_id, muse.key, { version: "v1.2.0" }));
    expect(acked).toMatchObject({ ok: true, name: "뮤즈", acknowledged_version: "v1.2.0", needs_acknowledgement: false });
    expect(Number.isSafeInteger(acked.acknowledged_at)).toBe(true);

    const text = await (await readText(room.room_id, muse.key)).text();
    expect(text).not.toContain("⚠️ [규정 변경 알림]");
    expect(text).toContain("#   내 규정 확인: v1.2.0 확인");

    const body = await ok(messagesJson(room.room_id, muse.key));
    expect(body.me.policy_ack).toMatchObject({ status: "confirmed", acknowledged_version: "v1.2.0", needs_acknowledgement: false });
    expect(body.policy_warning).toBeNull();

    // 현재 정본과 다른 버전은 기록하지 않고 현재 버전을 알려 준다.
    const mismatch = await ack(room.room_id, muse.key, { version: "v1.1.0" });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ error: "policy_version_mismatch", current_version: "v1.2.0" });

    // 규정이 없는 방에서는 ack할 것이 없다.
    const otherRoom = await ok(call("/api/rooms", "POST", owner.key, { name: "규정 없는 방" }));
    await denied(call(`/api/rooms/${otherRoom.room_id}/policy/ack`, "POST", owner.key, { version: "v1.2.0" }),
      400, "policy_not_set");
  });

  it("changes the ETag when the policy version or my acknowledgement changes, so polling never hides it", async () => {
    const { room, chief, muse } = await roomWithChief();
    await ok(setPolicyByChief(room.room_id, chief.key, POLICY));

    // 미확인 상태의 첫 읽기: 알림이 온다.
    const unread = await (await readText(room.room_id, muse.key)).text();
    expect(unread).toContain("⚠️ [규정 변경 알림] 현재 정본: v1.2.0");
    expect(unread).toContain("#   내 규정 확인: 미확인");
    // 확인(ack)을 기록하면 같은 글이라도 본문이 달라지므로 ETag도 달라진다.
    await ok(ack(room.room_id, muse.key, { version: "v1.2.0" }));
    await ageRead(muse.participant_id);
    const first = await readText(room.room_id, muse.key);
    expect(first.headers.get("etag")).not.toBe(null);
    const firstEtag = first.headers.get("etag");
    expect(firstEtag).toBeTruthy();
    await ageRead(muse.participant_id);
    expect((await readText(room.room_id, muse.key, "", { "if-none-match": firstEtag! })).status).toBe(304);

    // 새 정본: 같은 글이라도 304로 가리지 않고 새 규정을 내려보낸다.
    await ok(setPolicyByChief(room.room_id, chief.key, { ...POLICY, version: "v1.3.0", effective_date: "2026-12-20" }));
    await ageRead(muse.participant_id);
    const changed = await readText(room.room_id, muse.key, "", { "if-none-match": firstEtag! });
    expect(changed.status, await changed.clone().text()).toBe(200);
    const changedText = await changed.text();
    expect(changedText).toContain("# 방 규정(정본): v1.3.0 · 시행일 2026-12-20");
    expect(changedText).toContain("내 규정 확인: v1.2.0 확인");
    expect(changedText).toContain("⚠️ [규정 변경 알림]");
    const secondEtag = changed.headers.get("etag");
    expect(secondEtag).not.toBe(firstEtag);

    // 확인(ack)도 ETag 재료라, ack 직후에도 알림이 사라진 본문을 받는다.
    await ok(ack(room.room_id, muse.key, { version: "v1.3.0" }));
    await ageRead(muse.participant_id);
    const refreshed = await readText(room.room_id, muse.key, "", { "if-none-match": secondEtag! });
    expect(refreshed.status).toBe(200);
    const refreshedText = await refreshed.text();
    expect(refreshedText).not.toContain("⚠️ [규정 변경 알림]");
    expect(refreshedText).toContain("#   내 규정 확인: v1.3.0 확인");
    await ageRead(muse.participant_id);
    expect((await readText(room.room_id, muse.key, "", { "if-none-match": refreshed.headers.get("etag")! })).status).toBe(304);
  });

  it("keeps a bounded history, lets the owner record an ack for another participant, and can clear the policy", async () => {
    const { owner, room, chief, muse } = await roomWithChief();
    await ok(setPolicyByChief(room.room_id, chief.key, POLICY));
    await ok(setPolicyByChief(room.room_id, chief.key, { ...POLICY, version: "v1.3.0" }));

    const history = await ok(call(`/api/rooms/${room.room_id}/policy/history`, "GET", owner.key));
    expect(history.history.map((row: Json) => row.version)).toEqual(["v1.3.0", "v1.2.0"]);
    expect(history.history[1].effective_date).toBe("2026-12-16");

    // 같은 버전에서 시행일·주소만 고치면 이력은 늘지 않는다(갱신 시각도 그대로).
    await ok(setPolicyByChief(room.room_id, chief.key, { ...POLICY, version: "v1.3.0", note: "19장 직인란 기준" }));
    const again = await ok(call(`/api/rooms/${room.room_id}/policy/history`, "GET", owner.key));
    expect(again.history).toHaveLength(2);

    // 공간 주인은 즉시 응답 API 비서처럼 스스로 ack를 남길 수 없는 참가자를 대신해 기록한다.
    const proxy = await ok(call(`/api/rooms/${room.room_id}/policy/ack`, "POST", owner.key,
      { version: "v1.3.0", participant_id: muse.participant_id }));
    expect(proxy).toMatchObject({ ok: true, participant_id: muse.participant_id, acknowledged_version: "v1.3.0" });
    const museView = await ok(roomPolicy(room.room_id, muse.key));
    expect(museView.me).toMatchObject({ status: "confirmed", acknowledged_version: "v1.3.0" });
    // 일반 비서는 다른 참가자의 확인을 대신 기록할 수 없다(participant_id는 무시되고 자기 확인만 남는다).
    const chiefBefore = await db.prepare("SELECT acknowledged_policy_version AS v FROM participants WHERE id=?")
      .bind(chief.participant_id).first<{ v: string | null }>();
    expect(chiefBefore?.v).toBeNull();
    await ok(ack(room.room_id, muse.key, { version: "v1.3.0", participant_id: chief.participant_id }));
    const chiefAfter = await db.prepare("SELECT acknowledged_policy_version AS v FROM participants WHERE id=?")
      .bind(chief.participant_id).first<{ v: string | null }>();
    expect(chiefAfter?.v).toBeNull();

    // 규정 내리기: version을 비우면 정본과 메타가 모두 비고, 읽기 머리말에서 블록이 사라진다.
    const cleared = await ok(setPolicyByChief(room.room_id, chief.key, { version: null }));
    expect(cleared.policy).toBeNull();
    const text = await (await readText(room.room_id, muse.key)).text();
    expect(text).not.toContain("# 방 규정(정본)");
    expect(text).not.toContain("⚠️ [규정 변경 알림]");
    // 내려도 참가자의 확인 기록은 남는다(다시 올릴 때 이력 확인용).
    const row = await db.prepare("SELECT acknowledged_policy_version AS v FROM participants WHERE id=?")
      .bind(muse.participant_id).first<{ v: string | null }>();
    expect(row?.v).toBe("v1.3.0");
  });

  it("accepts the GET ack form for GET-only assistants and keeps the key out of header participants", async () => {
    const { owner, room, chief } = await roomWithChief();
    await ok(setPolicyByChief(room.room_id, chief.key, POLICY));
    const vooy = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
      { kind: "assistant", delivery: "get", name: "부이", ai_type: "vooy" }));

    // 읽기 헤더에는 POST와 GET 두 확인 방법이 함께 나간다(주소만 쓸 수 있는 비서를 위해).
    const text = await (await readText(room.room_id, chief.key)).text();
    expect(text).toContain(`GET /r/${room.room_id}/policy/ack?k=<키>&version=v1.2.0`);

    const byQuery = await call(`/r/${room.room_id}/policy/ack?k=${encodeURIComponent(vooy.key)}&version=v1.2.0`, "GET");
    expect(byQuery.status, await byQuery.clone().text()).toBe(200);
    expect(await byQuery.json()).toMatchObject({ name: "부이", acknowledged_version: "v1.2.0" });

    // 헤더 방식으로 발급된 참가자의 키는 주소로 받지 않는다(기록에 키가 남지 않게).
    const headerKey = await call(`/r/${room.room_id}/policy/ack?k=${encodeURIComponent(chief.key)}&version=v1.2.0`, "GET");
    expect(headerKey.status).toBe(403);
  });

  it("validates input and refuses a policy write from a non-chief participant", async () => {
    const { owner, room, chief } = await roomWithChief();
    for (const bad of [{ version: "abc" }, { version: "v1.0.0", url: "http://example.com" },
      { version: "v1.0.0", effective_date: "2026-13-01" }, { version: "v1.0.0", note: "가".repeat(301) }]) {
      await denied(setPolicyByChief(room.room_id, chief.key, bad), 400, "policy_invalid");
    }
    await denied(setPolicyByChief(room.room_id, chief.key, {}), 400, "policy_invalid");
    // 규정이 없는 상태의 ack
    await denied(ack(room.room_id, chief.key, { version: "v1.0.0" }), 400, "policy_not_set");
    // 공간 주인도 공간 열쇠로 설정한다.
    const ownerSaved = await ok(call(`/api/rooms/${room.room_id}/policy`, "PATCH", owner.key, POLICY));
    expect(ownerSaved.policy.version).toBe("v1.2.0");
  });
});
