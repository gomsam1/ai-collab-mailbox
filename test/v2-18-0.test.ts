// v2.18.0: ④ 규정 확인 대행 표시 · ① 공개 신호 last_call_id · ② @all 글 to 자동 채움.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { policyPrompt, type RoomPolicy } from "../src/room-policy";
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
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}

const POLICY = {
  version: "v1.2.0",
  effective_date: "2026-12-16",
  url: "https://example.com/policy",
  note: "01_규정_마스터 23조·10_개정이력·19장 직인란 기준",
};

const readText = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/read${extra}`, "GET", key, undefined, headers);
/** 비서의 '빈 확인 반복 제한(30초)'을 흉내 내지 않고 연속 읽기를 시험하기 위해 마지막 읽기 시각을 뒤로 돌린다. */
const ageRead = (participantId: string) =>
  db.prepare("UPDATE participants SET read_guard_at=unixepoch()-3600 WHERE id=?").bind(participantId).run();
const signalGet = (token: string) => call(`/signal/${token}`, "GET");

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) =>
      db.prepare(sql),
    ),
  );
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),50,unixepoch()+300)")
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
  const room = await ok(call("/api/rooms", "POST", owner.key, { name: "v2.18.0 방" }));
  return { owner, room };
}

async function addAssistant(roomId: string, ownerKey: string, name: string, ai_type = "pickle") {
  return ok(call(`/api/rooms/${roomId}/participants`, "POST", ownerKey,
    { kind: "assistant", delivery: "header", name, ai_type }));
}

describe("v2.18.0 ④ 규정 확인 대행 표시", () => {
  it("records the proxy confirmer and shows 대행 확인 in header, JSON, prompt, cards and roster", async () => {
    const { owner, room } = await ownRoom();
    const chief = await addAssistant(room.room_id, owner.key, "피클 비서");
    const muse = await addAssistant(room.room_id, owner.key, "뮤즈", "muse");
    const assistantA = await addAssistant(room.room_id, owner.key, "비서A");
    await ok(call(`/api/rooms/${room.room_id}/hierarchy`, "PATCH", owner.key,
      { chief_participant_id: chief.participant_id }));
    await ok(call(`/r/${room.room_id}/policy`, "PATCH", chief.key, POLICY));

    // 방장(피클 비서)이 스스로 ack할 수 없는 비서(뮤즈)의 확인을 대신 기록한다.
    const proxy = await ok(call(`/r/${room.room_id}/policy/ack`, "POST", chief.key,
      { version: "v1.2.0", participant_id: muse.participant_id }));
    expect(proxy).toMatchObject({
      ok: true, participant_id: muse.participant_id, name: "뮤즈",
      acknowledged_version: "v1.2.0", acknowledged_by: "피클 비서", proxy_acknowledged: true,
      needs_acknowledgement: false,
    });

    // 1) 방 텍스트 헤더: 대행자와 시각이 함께 보이고, 확인됐으므로 경고가 사라진다.
    const text = await (await readText(room.room_id, muse.key)).text();
    expect(text).toContain("#   내 규정 확인: v1.2.0 대행 확인(피클 비서, ");
    expect(text).not.toContain("⚠️ [규정 변경 알림]");
    // 4) 명단(읽기 헤더 참가자 줄)에도 대행 사실이 드러난다.
    expect(text).toContain("규정 v1.2.0 대행 확인(피클 비서, ");

    // 2) JSON: me.policy_ack
    await ageRead(muse.participant_id);
    const body = await ok(call(`/r/${room.room_id}/messages`, "GET", muse.key));
    expect(body.me.policy_ack).toMatchObject({
      current_version: "v1.2.0", acknowledged_version: "v1.2.0", status: "confirmed",
      acknowledged_by: "피클 비서", proxy_acknowledged: true, needs_acknowledgement: false,
    });
    expect(body.policy_warning).toBe(null);

    // 3) API 프롬프트: 대행 확인 사실과 대행자를 알려 준다.
    const policy: RoomPolicy = { version: "v1.2.0", effective_date: "2026-12-16", url: POLICY.url, note: POLICY.note, updated_at: 1, updated_label: null };
    const prompt = policyPrompt(policy, {
      acknowledged_policy_version: "v1.2.0", acknowledged_policy_at: body.me.policy_ack.acknowledged_at,
      acknowledged_policy_by: "피클 비서",
    });
    expect(prompt).toContain("- 내 확인: v1.2.0 대행 확인(피클 비서, ");
    expect(prompt).toContain("대행자(피클 비서)");

    // 4) 상세 카드
    const cards = await ok(call(`/api/rooms/${room.room_id}/cards`, "GET", owner.key));
    const museCard = cards.cards.find((c: Json) => c.participant_id === muse.participant_id);
    expect(museCard.policy_ack).toMatchObject({
      current_version: "v1.2.0", acknowledged_version: "v1.2.0", status: "confirmed",
      acknowledged_by: "피클 비서", proxy_acknowledged: true,
    });

    // 5) 설정 패널이 읽는 참가자 목록: 대행자 이름을 함께 내려준다.
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    const museRow = roster.participants.find((p: Json) => p.participant_id === muse.participant_id);
    expect(museRow).toMatchObject({ acknowledged_policy_version: "v1.2.0", acknowledged_policy_by: "피클 비서" });

    // 공간 주인(공간 열쇠) 경로도 대행자를 기록한다(대행자 = 공간 주인 자리).
    const byOwner = await ok(call(`/api/rooms/${room.room_id}/policy/ack`, "POST", owner.key,
      { version: "v1.2.0", participant_id: assistantA.participant_id }));
    expect(byOwner).toMatchObject({ participant_id: assistantA.participant_id, acknowledged_by: "공간 주인", proxy_acknowledged: true });
    const assistantAText = await (await readText(room.room_id, assistantA.key)).text();
    expect(assistantAText).toContain("내 규정 확인: v1.2.0 대행 확인(공간 주인, ");

    // 일반 비서는 participant_id를 보내도 다른 사람 몫은 기록하지 못하고 자기 확인만 남는다.
    await ageRead(muse.participant_id);
    const ignored = await ok(call(`/r/${room.room_id}/policy/ack`, "POST", muse.key,
      { version: "v1.2.0", participant_id: assistantA.participant_id }));
    expect(ignored).toMatchObject({ participant_id: muse.participant_id, acknowledged_by: null, proxy_acknowledged: false });
    const assistantARow = await db.prepare("SELECT acknowledged_policy_by AS by FROM participants WHERE id=?")
      .bind(assistantA.participant_id).first<{ by: string | null }>();
    expect(assistantARow?.by).toBe("공간 주인");
  });

  it("invalidates a proxy ack when the policy changes and clears the proxy mark after self ack", async () => {
    const { owner, room } = await ownRoom();
    const chief = await addAssistant(room.room_id, owner.key, "피클 비서");
    const muse = await addAssistant(room.room_id, owner.key, "뮤즈", "muse");
    await ok(call(`/api/rooms/${room.room_id}/hierarchy`, "PATCH", owner.key,
      { chief_participant_id: chief.participant_id }));
    await ok(call(`/r/${room.room_id}/policy`, "PATCH", chief.key, POLICY));
    await ok(call(`/r/${room.room_id}/policy/ack`, "POST", chief.key,
      { version: "v1.2.0", participant_id: muse.participant_id }));

    // 규정이 바뀌면 기존 대행 확인도 자동으로 무효(새 정본 확인 필요).
    await ok(call(`/r/${room.room_id}/policy`, "PATCH", chief.key,
      { ...POLICY, version: "v1.3.0", effective_date: "2026-12-20" }));
    await ageRead(muse.participant_id);
    const stale = await (await readText(room.room_id, muse.key)).text();
    expect(stale).toContain("⚠️ [규정 변경 알림] 현재 정본: v1.3.0 (시행일: 2026-12-20)");
    expect(stale).toContain("내 규정 확인: v1.2.0 대행 확인(피클 비서, ");
    expect(stale).toContain("→ 새 정본 v1.3.0 확인 필요");

    await ageRead(muse.participant_id);
    const staleJson = await ok(call(`/r/${room.room_id}/messages`, "GET", muse.key));
    expect(staleJson.me.policy_ack).toMatchObject({
      current_version: "v1.3.0", acknowledged_version: "v1.2.0", status: "pending",
      acknowledged_by: "피클 비서", proxy_acknowledged: true, needs_acknowledgement: true,
    });
    expect(staleJson.policy_warning).toContain("v1.2.0 대행 확인(피클 비서, ");

    // 이번에는 뮤즈가 직접 확인하면 대행 표시가 사라진다.
    const self = await ok(call(`/r/${room.room_id}/policy/ack`, "POST", muse.key, { version: "v1.3.0" }));
    expect(self).toMatchObject({ acknowledged_version: "v1.3.0", acknowledged_by: null, proxy_acknowledged: false });
    await ageRead(muse.participant_id);
    const fresh = await (await readText(room.room_id, muse.key)).text();
    expect(fresh).not.toContain("⚠️ [규정 변경 알림]");
    expect(fresh).toContain("#   내 규정 확인: v1.3.0 확인 (");
    expect(fresh).not.toContain("v1.3.0 대행 확인");
  });
});

describe("v2.18.0 ① 공개 신호 last_call_id", () => {
  it("moves only when a post really calls someone (v2.20.0: a handoff_stopped call also moves last_call_id), never for plain assistant posts", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const b = await addAssistant(room.room_id, owner.key, "비서B", "other");
    const rotated = await ok(call(`/api/rooms/${room.room_id}/signal/rotate`, "POST", owner.key));
    const token = rotated.signal_url.split("/signal/")[1];
    const path = `/api/rooms/${room.room_id}/messages`;
    const signalCallId = async () => (await (await signalGet(token)).json<Json>()).last_call_id;

    // 사람 글은 호출 글(human_origin=1)이다.
    const human = await ok(call(path, "POST", owner.key, { text: "시작합니다" }));
    expect(await signalCallId()).toBe(human.id);

    // 비서의 보통 글(호명 없음)은 라우팅이 없으므로 last_call_id를 움직이지 않는다.
    const plain = await ok(call(path, "POST", a.key, { text: "회의록만 정리했습니다" }));
    expect(await signalCallId()).toBe(human.id);
    expect(plain.id).toBeGreaterThan(human.id);

    // 실제 @all 호출(라우팅 발생)은 올라간다.
    const called = await ok(call(path, "POST", a.key, { text: "@all 현황 확인해 주세요" }));
    expect(called.handoff_stopped).toBe(false);
    expect(await signalCallId()).toBe(called.id);

    // @이름 직접 호출도 라우팅이므로 올라간다.
    const direct = await ok(call(path, "POST", b.key, { text: "@피클 비서 확인했습니다" }));
    expect(direct.handoff_stopped).toBe(false);
    expect(await signalCallId()).toBe(direct.id);

    // 연속 3턴을 넘긴 4번째 비서 글은 handoffStopped로 자동 라우팅이 멈춘다.
    // v2.20.0 호출 인정 기준표: 라우팅은 멈춰도 호출 조건(@all)에 해당하는 글은 last_call_id를 올린다(for=me와 일치).
    const blocked = await ok(call(path, "POST", a.key, { text: "@all 재확인 부탁" }));
    expect(blocked.handoff_stopped).toBe(true);
    expect(await signalCallId()).toBe(blocked.id);
    // 차단된 @all 글에는 to='all' 자동 채움도 적용되지 않는다(② 가드).
    expect(await db.prepare("SELECT msg_to AS to_raw FROM messages WHERE id=?").bind(blocked.id).first<string | null>("to_raw")).toBe(null);
    // 호명 없는 일반 비서 글은 handoff 여부와 무관하게 last_call_id를 움직이지 않는다.
    const quiet = await ok(call(path, "POST", a.key, { text: "메모만 남깁니다" }));
    expect(await signalCallId()).toBe(blocked.id);
    expect(quiet.id).toBeGreaterThan(blocked.id);
  });
});

describe("v2.18.0 ② @all 글 to 자동 채움", () => {
  it("fills to='all' for @all and @전체, but not for replies, relays or an explicit to", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const b = await addAssistant(room.room_id, owner.key, "비서B", "other");
    const path = `/api/rooms/${room.room_id}/messages`;
    const msgTo = async (id: number) =>
      db.prepare("SELECT msg_to AS to_raw FROM messages WHERE id=?").bind(id).first<string | null>("to_raw");
    const unanswered = async (id: number) =>
      (await ok(call(`${path}?since=0`, "GET", owner.key))).questions
        .filter((q: Json) => q.question_id === id).map((q: Json) => q.participant_id).sort();

    // 본문에 @all, to 없음 → to='all' 자동 채움. 라우팅 대상은 그대로 전원.
    const atAll = await ok(call(path, "POST", owner.key, { text: "@all 오늘 현황 알려 주세요" }));
    expect(await msgTo(atAll.id)).toBe("all");
    expect(await unanswered(atAll.id)).toEqual([a.participant_id, b.participant_id].sort());
    // 읽기 JSON과 텍스트 머리줄에도 to가 보인다.
    const readJson = await ok(call(`${path}?since=0`, "GET", owner.key));
    expect(readJson.messages.find((m: Json) => m.id === atAll.id)?.to).toBe("all");
    const text = await (await readText(room.room_id, b.key)).text();
    expect(text).toContain(`[${atAll.id}] `);
    expect(text).toContain("[all]");

    // @전체도 같은 규칙.
    const atJeonche = await ok(call(path, "POST", owner.key, { text: "@전체 확인 부탁드립니다" }));
    expect(await msgTo(atJeonche.id)).toBe("all");

    // 맨낱말 '전체'만 있는 보통 글·명시한 to는 건드리지 않는다.
    const plain = await ok(call(path, "POST", owner.key, { text: "회의는 전체 참석입니다" }));
    expect(await msgTo(plain.id)).toBe(null);
    const explicit = await ok(call(path, "POST", owner.key, { text: "@all 지금 확인", to: "비서B" }));
    expect(await msgTo(explicit.id)).toBe("비서B");

    // 가드 (a): 답장(reply_to)에 인용한 @all은 to='all'을 채우지 않는다(v2.15.0 버그 재발 방지).
    const reply = await ok(call(path, "POST", b.key, {
      reply_to: atAll.id, text: "[완료] 현황입니다. 저는 @all·[공지]일 때만 깨어납니다.",
    }));
    expect(await msgTo(reply.id)).toBe(null);
    expect(await unanswered(reply.id)).toEqual([]);
    // 사람의 답장도 같다.
    const humanReply = await ok(call(path, "POST", owner.key, { reply_to: atAll.id, text: "@all 이건 답장 인용입니다" }));
    expect(await msgTo(humanReply.id)).toBe(null);

    // 가드 (a): 대신 올림(relayed_for) 글에도 채우지 않는다.
    const relay = await ok(call(path, "POST", owner.key, {
      text: "@all 하크 답변을 옮깁니다", relayed_for: b.participant_id,
    }));
    expect(await msgTo(relay.id)).toBe(null);
  });
});
