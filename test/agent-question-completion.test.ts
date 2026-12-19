// 즉시 응답 API 비서의 답변 완료 판정(2026-12-14 보완): API 비서가 답을 저장할 때도
// ① 본문이 가리킨 #번호의 열린 질문, ② reply_to가 가리킨 열린 질문, ③ 둘 다 없을 때 최근 24시간 열린 질문을
// 사람·연결 비서의 답과 같이 '답변 완료'로 기록한다.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { runAgentCalls, type AgentBatch, type AgentTarget } from "../src/agents";

// 스페이스 가입은 테스트용 Turnstile 비밀키(dummy)를 쓰므로 로컬 주소에서만 열린다.
const LOCAL_BASE = "http://127.0.0.1";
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

type Sent = { ok: boolean; id: number };
type Space = { key: string; room_id: string; participant_id: string };
type Issued = { participant_id: string; key: string };

function call(path: string, method = "GET", key?: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key?.startsWith("amk_")) headers["x-mailbox-key"] = key;
  else if (key) headers.authorization = "Bearer " + key;
  return worker.fetch(
    new Request(LOCAL_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    local as Env,
  );
}
async function ok<T>(response: Promise<Response>): Promise<T> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<T>();
}

const signup = () => ok<Space>(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
const room = (key: string) => ok<{ room_id: string }>(call("/api/rooms", "POST", key, { name: "API방" }));
const member = (roomId: string, key: string, name: string, kind = "assistant") =>
  ok<Issued>(call(`/api/rooms/${roomId}/participants`, "POST", key, { name, kind }));
const post = (roomId: string, key: string, body: object) =>
  ok<Sent>(call(`/api/rooms/${roomId}/messages`, "POST", key, body));

/** API 비서에게 질문을 만든 뒤에 API 설정을 붙인다(질문을 올릴 때 자동 호출이 끼어들지 않게). */
const attachApi = (roomId: string, key: string, participantId: string) =>
  ok<unknown>(call(`/api/rooms/${roomId}/participants/${participantId}`, "PATCH", key, {
    api_provider: "openai", api_key: "sk-plain-123456",
  }));

/** API 비서가 쓴 답 한 건의 완료 상태. */
function target(roomId: string, questionId: number, participantId: string) {
  return db.prepare(
    "SELECT t.step,t.reply_id,q.created_at AS asked_at,a.created_at AS answered_at" +
      " FROM question_targets t JOIN messages q ON q.id=t.question_id" +
      " LEFT JOIN messages a ON a.id=t.reply_id" +
      " WHERE t.question_id=? AND t.participant_id=? AND q.room_id=?",
  ).bind(questionId, participantId, roomId).first<{ step: number | null; reply_id: number | null; asked_at: number }>();
}

/** 방에 저장된 API 비서 설정으로 호출 묶음을 만든다(답 저장 경로는 runAgentCalls 그대로). */
async function agentBatch(roomId: string, participantId: string, messageId: number, text = "이 글에 답해 주세요"): Promise<AgentBatch> {
  const row = await db.prepare(
    "SELECT id,name,api_provider,api_model,api_key,api_base_url,role_prompt FROM participants WHERE id=?",
  ).bind(participantId).first<{
    id: string; name: string; api_provider: AgentTarget["provider"]; api_model: string | null;
    api_key: string | null; api_base_url: string | null; role_prompt: string | null;
  }>();
  return {
    roomId, roomName: "API방", messageId, sender: "주인", isNotice: false, text, guide: null,
    targets: [{
      participantId: row!.id, name: row!.name, provider: row!.api_provider, model: row!.api_model,
      sealedKey: row!.api_key, baseUrl: row!.api_base_url, rolePrompt: row!.role_prompt,
    }],
  };
}

function stubFetch(reply: string) {
  const calls: { url: string; body: Record<string, any> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.includes("challenges.cloudflare.com")) return Response.json({ success: true });
    calls.push({ url, body: JSON.parse(String(options?.body ?? "{}")) });
    return Response.json({ choices: [{ message: { content: reply } }] });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"]
      .map((sql) => db.prepare(sql)),
  );
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),20,unixepoch()+300)")
    .bind(await sha256hex(invite)).run();
});

describe("API 비서 답변의 완료 판정", () => {
  it("본문 [#번호]가 가리킨 열린 질문을 완료로 기록한다(reply_to가 다른 비서 글이어도)", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const other = await member(r.room_id, owner.key, "비서A");
    const ask = await post(r.room_id, human.key, { text: "제미나이, 자료 정리해 주세요" });
    const relayed = await post(r.room_id, other.key, { text: "제가 먼저 확인했습니다." });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    const calls = stubFetch(`정리했습니다.\n[#${ask.id}] 참고하세요.`);
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, relayed.id));
    expect(calls).toHaveLength(1);

    const answer = await db.prepare("SELECT id FROM messages WHERE participant_id=? ORDER BY id DESC LIMIT 1")
      .bind(bot.participant_id).first<number>("id");
    expect(await target(r.room_id, ask.id, bot.participant_id)).toMatchObject({ reply_id: answer });
  });

  it("reply_to가 열린 질문이면 그 질문을 완료로 기록한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const ask = await post(r.room_id, human.key, { text: "제미나이, 확인해 주세요" });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    stubFetch("확인했습니다.");
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, ask.id));

    const answer = await db.prepare("SELECT id FROM messages WHERE participant_id=? ORDER BY id DESC LIMIT 1")
      .bind(bot.participant_id).first<number>("id");
    expect(await target(r.room_id, ask.id, bot.participant_id)).toMatchObject({ reply_id: answer });
  });

  it("#번호가 없으면 최근 24시간 안의 열린 질문 하나를 완료한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const first = await post(r.room_id, human.key, { text: "제미나이, 첫 번째 확인 부탁해요" });
    const second = await post(r.room_id, human.key, { text: "제미나이, 두 번째 확인 부탁해요" });
    const neutral = await post(r.room_id, human.key, { text: "오늘 회의는 여기까지입니다." });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    stubFetch("두 건 모두 처리했습니다.");
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, neutral.id));

    expect(await target(r.room_id, second.id, bot.participant_id)).toMatchObject({ reply_id: expect.any(Number) });
    expect(await target(r.room_id, first.id, bot.participant_id)).toMatchObject({ reply_id: null });
  });

  it("reply_to로 이미 완료한 질문이 있으면 다른 열린 질문까지 닫지 않는다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const older = await post(r.room_id, human.key, { text: "제미나이, 어제 일 확인 부탁해요" });
    const asked = await post(r.room_id, human.key, { text: "제미나이, 이건 바로 답해 주세요" });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    stubFetch("확인했습니다.");
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, asked.id));

    expect(await target(r.room_id, asked.id, bot.participant_id)).toMatchObject({ reply_id: expect.any(Number) });
    expect(await target(r.room_id, older.id, bot.participant_id)).toMatchObject({ reply_id: null });
  });

  it("남의 질문은 건드리지 않는다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const other = await member(r.room_id, owner.key, "비서A");
    const theirs = await post(r.room_id, human.key, { text: "비서A, 이건 확인해 주세요" });
    const neutral = await post(r.room_id, human.key, { text: "모두 수고하셨습니다." });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    stubFetch("제 몫만 처리했습니다.");
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, neutral.id));
    expect(await target(r.room_id, theirs.id, other.participant_id)).toMatchObject({ reply_id: null });
  });

  it("화면이 읽는 questions에도 API 비서의 답이 '답변 완료'로 나온다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "제미나이");
    const ask = await post(r.room_id, human.key, { text: "제미나이, 확인 부탁해요" });
    const neutral = await post(r.room_id, human.key, { text: "잘 부탁드립니다." });
    await attachApi(r.room_id, owner.key, bot.participant_id);

    stubFetch("답변드립니다.");
    await runAgentCalls(local as Env, await agentBatch(r.room_id, bot.participant_id, neutral.id));

    const page = await ok<{ questions: { question_id: number; reply_id: number | null; answered_at: number | null }[] }>(
      call(`/api/rooms/${r.room_id}/messages?since=0`, "GET", human.key),
    );
    expect(page.questions.find((q) => q.question_id === ask.id)).toMatchObject({ reply_id: expect.any(Number) });
  });
});
