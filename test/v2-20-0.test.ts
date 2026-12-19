// v2.20.0: 호출 인정 기준표·last_call_id 정확도, /messages·/read 응답 메타(count·last_message_id·has_more·
// response_hash·cursor_max), 커서 숫자 선검증, dry_run 미리보기, 인증 /me의 ack.processed_id,
// 429 Retry-After+retry_after 병기, 만료 questions 정리, thread_status(open/closed).
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, purge, sha256hex, type Env } from "../src/app";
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
    Response.json({ success: (options?.body as URLSearchParams | undefined)?.get("response") === testToken, ok: true, choices: [] })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function ownRoom(name = "v2.20.0 방") {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name }));
  return { owner, room };
}
async function addAssistant(roomId: string, ownerKey: string, name: string, ai_type = "pickle") {
  return ok(call(`/api/rooms/${roomId}/participants`, "POST", ownerKey, { kind: "assistant", delivery: "header", name, ai_type }));
}
const post = (roomId: string, key: string, body: unknown) => ok(call(`/r/${roomId}/send`, "POST", key, body));
/** 사람(공간 주인) 글은 /api 경로로 쓴다(공간 열쇠는 /r 참가자 자리에 쓰지 않는다). */
const humanPost = (roomId: string, ownerKey: string, body: unknown) =>
  ok(call(`/api/rooms/${roomId}/messages`, "POST", ownerKey, body));
const ageRead = (participantId: string) =>
  db.prepare("UPDATE participants SET read_guard_at=unixepoch()-3600 WHERE id=?").bind(participantId).run();

async function signalToken(ownerKey: string, roomId: string) {
  const rotated = await ok(call(`/api/rooms/${roomId}/signal/rotate`, "POST", ownerKey));
  return rotated.signal_url.split("/signal/")[1] as string;
}
async function signalBody(token: string): Promise<Json> {
  const response = await call(`/signal/${token}`, "GET");
  expect(response.status).toBe(200);
  return response.json<Json>();
}

describe("v2.20.0 호출 인정 기준표 · last_call_id 정확도", () => {
  it("handoff_stopped로 라우팅이 멈춘 호명 글도 last_call_id를 올리고, 잡담·호명 없는 보고는 올리지 않는다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const b = await addAssistant(room.room_id, owner.key, "뮤즈 비서B", "muse");
    const token = await signalToken(owner.key, room.room_id);

    // 사람 글은 언제나 호출 글.
    const human = await humanPost(room.room_id, owner.key, { text: "시작합니다" });
    expect((await signalBody(token)).last_call_id).toBe(human.id);

    // 호명 없는 비서 글(잡담·완료 보고)은 last_call_id를 움직이지 않는다.
    const quiet = await post(room.room_id, b.key, { text: "[완료] 회의록만 정리했습니다" });
    expect(quiet.handoff_stopped).toBe(false);
    expect((await signalBody(token)).last_call_id).toBe(human.id);

    // 비서끼리 연속 4번째 글부터는 3턴 컷으로 자동 라우팅이 멈춘다(handoff_stopped: true).
    // 앞의 호명 없는 보고(quiet)까지 1턴이라 c1=2턴, c2=3턴은 통과하고 c3=4턴에서 멈춘다.
    const c1 = await post(room.room_id, a.key, { text: "@뮤즈 비서B 1번 확인" });
    expect(c1.handoff_stopped).toBe(false);
    expect((await signalBody(token)).last_call_id).toBe(c1.id);
    const c2 = await post(room.room_id, a.key, { text: "@뮤즈 비서B 2번 확인" });
    expect(c2.handoff_stopped).toBe(false);
    expect((await signalBody(token)).last_call_id).toBe(c2.id);
    const blocked = await post(room.room_id, a.key, { text: "@뮤즈 비서B 3번 확인" });
    expect(blocked.handoff_stopped).toBe(true);
    // v2.20.0: 라우팅은 멈췄어도 호출 조건(@이름)에 해당하는 글은 last_call_id를 올린다(for=me와 일치).
    expect((await signalBody(token)).last_call_id).toBe(blocked.id);

    // 반면 호명 없는 글은 계속 last_call_id를 올리지 않는다.
    const chat = await post(room.room_id, a.key, { text: "잠깐 메모만 남깁니다" });
    expect(chat.id).toBeGreaterThan(blocked.id);
    expect((await signalBody(token)).last_call_id).toBe(blocked.id);
  });

  it("순서 릴레이(→)의 다음 차례가 열리는 답장도 last_call_id를 올린다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const b = await addAssistant(room.room_id, owner.key, "뮤즈 비서B", "muse");
    const token = await signalToken(owner.key, room.room_id);

    // 사람이 순서를 지정해 묻는다: 피클 비서 → 뮤즈 비서B.
    const ordered = await humanPost(room.room_id, owner.key,
      { text: "@피클 비서 → @뮤즈 비서B 순서대로 확인 부탁" });
    expect((await signalBody(token)).last_call_id).toBe(ordered.id);

    // 피클 비서이 호명 없이(답장만) 답하면 다음 차례(뮤즈 비서B)가 열린다 — 이 답장도 호출이다.
    const reply = await post(room.room_id, a.key, { reply_to: ordered.id, text: "[확인] 1번 답입니다. 이상 없습니다." });
    expect(reply.handoff_stopped).toBe(false);
    expect((await signalBody(token)).last_call_id).toBe(reply.id);

    // 뮤즈 비서B의 for=me 응답에 이어서 답할 차례(relay_turns)가 잡힌다.
    await ageRead(b.participant_id);
    const inbox = await ok(call(`/r/${room.room_id}/messages?for=me`, "GET", b.key));
    expect(inbox.relay_turns.length).toBeGreaterThanOrEqual(1);
    expect(inbox.relay_turns[0].question_id).toBe(ordered.id);
    expect(inbox.relay_turns[0].preceding_reply_id).toBe(reply.id);

    // 보통 질문에 대한 답장(차례 없음)은 호출이 아니므로 last_call_id를 올리지 않는다.
    const single = await humanPost(room.room_id, owner.key, { text: "@뮤즈 비서B 이것만 확인" });
    expect((await signalBody(token)).last_call_id).toBe(single.id);
    const answer = await post(room.room_id, b.key, { reply_to: single.id, text: "[확인] 확인했습니다" });
    expect(answer.handoff_stopped).toBe(false);
    expect((await signalBody(token)).last_call_id).toBe(single.id);
  });
});

describe("v2.20.0 /messages·/read 응답 완전성 메타", () => {
  it("/messages는 count·last_message_id·has_more·more·next·cursor_max·response_hash·query.since를 준다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const m1 = await humanPost(room.room_id, owner.key, { text: "첫 글입니다" });
    const m2 = await humanPost(room.room_id, owner.key, { text: "@피클 비서 두 번째 글" });
    const m3 = await ok(call(`/r/${room.room_id}/send`, "POST", a.key, { text: "[확인] 세 번째 글" }));
    await ageRead(a.participant_id);
    const body = await ok(call(`/r/${room.room_id}/messages?since=0`, "GET", a.key));
    expect(body.count).toBe(body.messages.length);
    expect(body.count).toBe(3);
    expect(body.last_message_id).toBe(m3.id);
    expect(body.cursor_max).toBe(m3.id);
    expect(body.has_more).toBe(body.more);
    expect(body.more).toBe(false);
    expect(body.query).toEqual({ since: 0, for: null });
    // next는 다음 조회에 쓸 커서(마지막으로 전달한 글 번호).
    expect(body.next).toBe(m3.id);
    const expectedHash = await sha256hex(JSON.stringify(body.messages.map((m: Json) => [m.id, m.created_at, m.text])));
    expect(body.response_hash).toBe(expectedHash);
    expect(body.response_hash).toMatch(/^[0-9a-f]{64}$/);
    // 돌려준 id 순서가 m1, m2, m3임을 확인(응답 누락 검증의 바탕).
    expect(body.messages.map((m: Json) => m.id)).toEqual([m1.id, m2.id, m3.id]);

    // for=me도 count는 실제로 돌려준(내게 온) 글 수와 같다.
    await ageRead(a.participant_id);
    const forMe = await ok(call(`/r/${room.room_id}/messages?since=0&for=me`, "GET", a.key));
    expect(forMe.count).toBe(forMe.messages.length);
    expect(forMe.last_message_id).toBe(forMe.messages[forMe.messages.length - 1].id);
    expect(forMe.query.for).toBe("me");
    expect(forMe.response_hash).toBe(
      await sha256hex(JSON.stringify(forMe.messages.map((m: Json) => [m.id, m.created_at, m.text]))));
  });

  it("/read 텍스트에도 응답 해시·조회 기준·마지막 글 번호가 있고, 질문 글에 [진행 중]/[종결]이 붙는다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const asked = await humanPost(room.room_id, owner.key, { text: "@피클 비서 이거 확인해 줘" });
    await ageRead(a.participant_id);
    const first = await (await call(`/r/${room.room_id}/read?since=0`, "GET", a.key)).text();
    expect(first).toContain("# 응답 해시: ");
    expect(first).toMatch(new RegExp(`# 조회 기준: since 0 .*글 수 1 .*마지막 글 번호: ${asked.id} .*커서 최대: ${asked.id}`));
    expect(first).toContain(`[${asked.id}] `);
    const askedLine = first.split("\n").find((line) => line.startsWith(`[${asked.id}] `));
    expect(askedLine, first.slice(0, 1500)).toBeTruthy();
    expect(askedLine).toContain("[진행 중]");

    // 답장이 달리면 같은 질문 글이 [종결]로 바뀐다.
    await post(room.room_id, a.key, { reply_to: asked.id, text: "[확인] 확인했습니다" });
    await ageRead(a.participant_id);
    const second = await (await call(`/r/${room.room_id}/read?since=0`, "GET", a.key)).text();
    const askedLine2 = second.split("\n").find((line) => line.startsWith(`[${asked.id}] `));
    expect(askedLine2, second.slice(0, 1500)).toBeTruthy();
    expect(askedLine2).toContain("[종결]");
  });

  it("메시지마다 thread_status(open/closed/null)를 준다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const asked = await humanPost(room.room_id, owner.key, { text: "@피클 비서 확인 부탁" });
    await ageRead(a.participant_id);
    let body = await ok(call(`/r/${room.room_id}/messages?since=0`, "GET", a.key));
    expect(body.messages.find((m: Json) => m.id === asked.id).thread_status).toBe("open");
    await post(room.room_id, a.key, { reply_to: asked.id, text: "[확인] 답했습니다" });
    await ageRead(a.participant_id);
    body = await ok(call(`/r/${room.room_id}/messages?since=0`, "GET", a.key));
    expect(body.messages.find((m: Json) => m.id === asked.id).thread_status).toBe("closed");
    expect(body.messages.find((m: Json) => m.id !== asked.id).thread_status).toBe(null);
  });
});

describe("v2.20.0 커서 입력 숫자 선검증", () => {
  it("since·after·previous_last_id·last_id가 숫자가 아니면 커서를 건드리지 않고 400과 복구 안내를 준다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "큐 베타");
    const m1 = await humanPost(room.room_id, owner.key, { text: "첫 글" });
    await ageRead(a.participant_id);

    for (const param of ["since", "after", "previous_last_id", "last_id"]) {
      const response = await call(`/r/${room.room_id}/messages?${param}=${encodeURIComponent("{{payload}}")}`, "GET", a.key);
      expect(response.status, param).toBe(400);
      const body = await response.json<Json>();
      expect(body.error, param).toBe("since_invalid");
      expect(body.hint, param).toContain("/signal/");
      const plain = await call(`/r/${room.room_id}/read?${param}=abc`, "GET", a.key);
      expect(plain.status, param).toBe(400);
      expect(await plain.text()).toContain("error: since_invalid");
    }

    // 이상값 요청 뒤에도 읽기 커서(last_read_id)는 그대로다 — 커서가 망가지지 않는다.
    const row = await db.prepare("SELECT last_read_id AS p FROM participants WHERE id=?").bind(a.participant_id).first<{ p: number }>();
    const before = row?.p ?? 0;
    await call(`/r/${room.room_id}/messages?previous_last_id=${encodeURIComponent("{{payload}}")}`, "GET", a.key);
    const after = await db.prepare("SELECT last_read_id AS p FROM participants WHERE id=?").bind(a.participant_id).first<{ p: number }>();
    expect(after?.p).toBe(before);

    // 숫자 별칭은 since처럼 동작한다(0 이상의 글 번호).
    await ageRead(a.participant_id);
    const alias = await ok(call(`/r/${room.room_id}/messages?after=0`, "GET", a.key));
    expect(alias.messages.map((m: Json) => m.id)).toContain(m1.id);
    expect(alias.query.since).toBe(0);
    await ageRead(a.participant_id);
    const lastAlias = await ok(call(`/r/${room.room_id}/messages?last_id=0`, "GET", a.key));
    expect(lastAlias.query.since).toBe(0);
  });
});

describe("v2.20.0 dry_run 발송 전 미리보기", () => {
  it("dry_run은 실제 글·알림 없이 깨울 대상(참가자 id 포함)만 돌려준다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const b = await addAssistant(room.room_id, owner.key, "뮤즈 비서B", "muse");
    const before = (await db.prepare("SELECT count(*) AS n FROM messages WHERE room_id=?").bind(room.room_id).first<number>("n")) ?? 0;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callsBefore = fetchMock.mock.calls.length;

    // 사람(주인) 발송 미리보기: /api 경로의 dry_run.
    const preview = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key,
      { text: "@피클 비서 이거 확인해 줘", dry_run: true }));
    expect(preview.ok).toBe(true);
    expect(preview.dry_run).toBe(true);
    expect(preview.would_call).toBe(true);
    expect(preview.targets).toHaveLength(1);
    expect(preview.targets[0]).toMatchObject({ participant_id: a.participant_id, name: "피클 비서", direct: true });
    expect(preview.handoff_stopped).toBe(false);

    // to=all·@all은 전원이 대상이다.
    const all = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key,
      { text: "@all 모두 확인 부탁", dry_run: true }));
    expect(all.targets.map((t: Json) => t.participant_id).sort()).toEqual([a.participant_id, b.participant_id].sort());
    expect(all.notice).toBe(false);

    // 호명 없는 비서 잡담은 대상도 없고 호출도 아니다(사람 글은 주인님 글이라 언제나 호출로 본다).
    const chat = await ok(call(`/r/${room.room_id}/send`, "POST", a.key, { text: "그냥 메모", dry_run: true }));
    expect(chat.targets).toEqual([]);
    expect(chat.would_call).toBe(false);
    const humanMemo = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "그냥 메모", dry_run: true }));
    expect(humanMemo.targets).toEqual([]);
    expect(humanMemo.would_call).toBe(true);

    // 비서 참가자 경로(/r/{방}/send dry_run)도 같다: 피클 비서이 뮤즈 비서B를 호명하면 대상은 뮤즈 비서B 하나.
    const byAssistant = await ok(call(`/r/${room.room_id}/send`, "POST", a.key,
      { text: "@뮤즈 비서B 확인해 줘", dry_run: true }));
    expect(byAssistant.targets).toEqual([expect.objectContaining({ participant_id: b.participant_id, name: "뮤즈 비서B" })]);

    // 실제로 글이 등록되지 않았고, 알림(웹훅/API) fetch도 일어나지 않았다.
    const after = await db.prepare("SELECT count(*) AS n FROM messages WHERE room_id=?").bind(room.room_id).first<number>("n");
    expect(after).toBe(before);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);

    // GET /send?dry_run=1도 확인값(c) 없이 미리보기만 준다.
    const getPreview = await ok(call(`/r/${room.room_id}/send?dry_run=1&text=${encodeURIComponent("@뮤즈 비서B 미리보기")}`, "GET", a.key));
    expect(getPreview.dry_run).toBe(true);
    expect(getPreview.targets[0].participant_id).toBe(b.participant_id);
    // 미리보기 뒤에도 실제 발송이 정상 동작한다(미리보기가 아무것도 소모하지 않음).
    const real = await ok(call(`/r/${room.room_id}/send`, "POST", a.key, { text: "[확인] 실제 발송 확인" }));
    expect(real.ok).toBe(true);
    expect(typeof real.id).toBe("number");
    const realAfter = await db.prepare("SELECT count(*) AS n FROM messages WHERE room_id=?").bind(room.room_id).first<number>("n");
    expect(realAfter).toBe(before + 1);
  });
});

describe("v2.20.0 인증 /me · 공개 신호 경계", () => {
  it("GET /me는 내 ack.processed_id·last_call_id를 주고, 공개 신호에는 개인 ACK가 없다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "큐 알파");
    const m1 = await humanPost(room.room_id, owner.key, { text: "첫 글" });
    const m2 = await humanPost(room.room_id, owner.key, { text: "둘째 글" });
    const token = await signalToken(owner.key, room.room_id);

    const me0 = await ok(call(`/r/${room.room_id}/me`, "GET", a.key));
    expect(me0.ok).toBe(true);
    expect(me0.me).toMatchObject({ participant_id: a.participant_id, name: "큐 알파", kind: "assistant" });
    expect(me0.ack).toMatchObject({ processed_id: 0, last_id: m2.id, next_since: 0 });
    expect(me0.ack.rule).toContain("연속 구간");

    await ok(call(`/r/${room.room_id}/ack`, "POST", a.key, { processed_id: m1.id }));
    const me1 = await ok(call(`/r/${room.room_id}/me`, "GET", a.key));
    expect(me1.ack.processed_id).toBe(m1.id);
    expect(me1.ack.next_since).toBe(m1.id);
    expect(me1.ack.last_call_id).toBe(m2.id);
    expect(me1.ack.last_call_id).toBeLessThanOrEqual(me1.ack.last_id);

    // GET /ack 응답에도 규약과 next_since가 붙는다(기존 필드는 그대로).
    const ack = await ok(call(`/r/${room.room_id}/ack`, "GET", a.key));
    expect(ack).toMatchObject({ ok: true, processed_id: m1.id, last_id: m2.id, next_since: m1.id });
    expect(ack.ack_rule).toContain("연속 구간");

    // /messages me에도 processed_id·last_call_id가 나란히 보인다.
    const messages = await ok(call(`/r/${room.room_id}/messages`, "GET", a.key));
    expect(messages.me.processed_id).toBe(m1.id);
    expect(messages.me.last_call_id).toBe(m2.id);

    // 키 없이 /me → 401, 다른 방 키 → 403.
    expect((await call(`/r/${room.room_id}/me`, "GET")).status).toBe(401);

    // 공개 신호는 여전히 세 필드만 — participant·processed 같은 값이 없다.
    const signalResponse = await call(`/signal/${token}`, "GET");
    const raw = await signalResponse.text();
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["last_call_id", "last_created_at", "last_id"]);
    expect(raw).not.toContain("processed");
    expect(raw).not.toContain(a.participant_id);
  });
});

describe("v2.20.0 429 Retry-After·retry_after 병기", () => {
  it("참가자별 ACK 한도를 넘으면 429 헤더 retry-after와 본문 retry_after가 같은 값으로 온다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "큐 알파");
    const m1 = await humanPost(room.room_id, owner.key, { text: "글" });
    const original = LIMITS.ack;
    try {
      LIMITS.ack = [1, 60];
      resetAckLimits();
      expect((await call(`/r/${room.room_id}/ack`, "POST", a.key, { processed_id: m1.id })).status).toBe(200);
      const limited = await call(`/r/${room.room_id}/ack`, "GET", a.key);
      expect(limited.status).toBe(429);
      const header = Number(limited.headers.get("retry-after"));
      const body = await limited.json<Json>();
      expect(body.error).toBe("rate_limited");
      expect(body.retry_after).toBe(header);
      expect(body.retry_after).toBeGreaterThan(0);
    } finally {
      LIMITS.ack = original;
      resetAckLimits();
    }
  });

  it("안내값이 없는 429도 기본 60초를 헤더와 본문에 함께 준다(참가자 send 한도 소진)", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "큐 베타");
    const sendWindow = Math.floor(Date.now() / 1000 / 60) * 60;
    await db.prepare("INSERT INTO rate_hits(bucket,subject,window_start,count) VALUES('send',?,?,999)" +
      " ON CONFLICT(bucket,subject,window_start) DO UPDATE SET count=999").bind(a.participant_id, sendWindow).run();
    const limited = await call(`/r/${room.room_id}/send`, "POST", a.key, { text: "한도 밖 글" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    const body = await limited.json<Json>();
    expect(body).toMatchObject({ error: "rate_limited", retry_after: 60 });
  });

  it("공개 신호 429에도 retry_after가 본문과 헤더에 함께 온다", async () => {
    const { owner, room } = await ownRoom();
    await humanPost(room.room_id, owner.key, { text: "글" });
    const token = await signalToken(owner.key, room.room_id);
    const original = LIMITS.signal;
    try {
      LIMITS.signal = [1, 60];
      resetSignalLimits();
      expect((await call(`/signal/${token}`, "GET")).status).toBe(200);
      const limited = await call(`/signal/${token}`, "GET");
      expect(limited.status).toBe(429);
      const header = Number(limited.headers.get("retry-after"));
      const body = await limited.json<Json>();
      expect(body).toEqual({ error: "rate_limited", retry_after: header });
      expect(header).toBeGreaterThan(0);
    } finally {
      LIMITS.signal = original;
      resetSignalLimits();
    }
  });
});

describe("v2.20.0 만료·종결 questions 정리", () => {
  it("expires_at이 지난 질문은 읽기 응답의 questions에서 빠지고, cron 정리(purge)가 question_targets를 지운다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const ask = await humanPost(room.room_id, owner.key, { text: "@피클 비서 만료된 질문입니다", expires: "2020-01-01T00:00" });
    expect(ask.id).toBeGreaterThan(0);
    const targetRow = await db.prepare("SELECT count(*) AS n FROM question_targets WHERE question_id=?")
      .bind(ask.id).first<number>("n");
    expect(targetRow).toBe(1);

    await ageRead(a.participant_id);
    const body = await ok(call(`/r/${room.room_id}/messages?since=0`, "GET", a.key));
    expect(body.messages.find((m: Json) => m.id === ask.id).expired).toBe(true);
    expect(body.questions.some((q: Json) => q.question_id === ask.id)).toBe(false);
    await ageRead(a.participant_id);
    const text = await (await call(`/r/${room.room_id}/read?since=0`, "GET", a.key)).text();
    expect(text).toContain("[만료됨]");
    expect(text).not.toContain(`# 나를 부른 질문: #${ask.id}`);

    await purge(local);
    const after = await db.prepare("SELECT count(*) AS n FROM question_targets WHERE question_id=?")
      .bind(ask.id).first<number>("n");
    expect(after).toBe(0);
  });

  it("답장이 달린 지 7일을 넘긴 종결 질문 대상도 cron 정리에서 지워진다", async () => {
    const { owner, room } = await ownRoom();
    const a = await addAssistant(room.room_id, owner.key, "피클 비서");
    const ask = await humanPost(room.room_id, owner.key, { text: "@피클 비서 오래된 질문" });
    const reply = await post(room.room_id, a.key, { reply_to: ask.id, text: "[확인] 답했습니다" });
    const before = await db.prepare("SELECT count(*) AS n FROM question_targets WHERE question_id=?")
      .bind(ask.id).first<number>("n");
    expect(before).toBe(1);
    // 답장 글의 작성 시각을 8일 전으로 돌린다(질문은 아직 보관 기간 안).
    await db.prepare("UPDATE messages SET created_at=created_at-8*86400 WHERE id=?").bind(reply.id).run();
    await purge(local);
    const after = await db.prepare("SELECT count(*) AS n FROM question_targets WHERE question_id=?")
      .bind(ask.id).first<number>("n");
    expect(after).toBe(0);
  });
});
