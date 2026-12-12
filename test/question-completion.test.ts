// 답변 완료 자동 판정(2026-12-12 보완): 비서가 reply_to 없이 답을 올려도 열린 질문을 완료로 기록한다.
// ① 본문이 가리킨 #번호, ② #번호가 없을 때 최근 미답변 질문 하나, ③ reply_to를 붙인 기존 동작.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { assistantText } from "../src/guide";

const BASE = "https://mailbox.example.test";
// 스페이스 가입은 테스트용 Turnstile 비밀키(dummy)를 쓰므로 로컬 주소에서만 열린다(v2 테스트와 같은 방식).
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
type Question = {
  question_id: number;
  participant_id: string;
  step: number | null;
  reply_id: number | null;
  answered_at: number | null;
  asked_at: number;
  awaiting_previous: number;
};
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
const room = (key: string) => ok<{ room_id: string }>(call("/api/rooms", "POST", key, { name: "답변방" }));
const member = (roomId: string, key: string, name: string, kind = "assistant") =>
  ok<Issued>(call(`/api/rooms/${roomId}/participants`, "POST", key, { name, kind }));
const post = (roomId: string, key: string, body: object) =>
  ok<Sent>(call(`/api/rooms/${roomId}/messages`, "POST", key, body));

/** 질문 한 건의 완료 상태(question_targets.reply_id·답 글의 created_at). */
function target(roomId: string, questionId: number, participantId: string) {
  return db.prepare(
    "SELECT t.step,t.reply_id,q.created_at AS asked_at,a.created_at AS answered_at" +
      " FROM question_targets t JOIN messages q ON q.id=t.question_id" +
      " LEFT JOIN messages a ON a.id=t.reply_id" +
      " WHERE t.question_id=? AND t.participant_id=? AND q.room_id=?",
  ).bind(questionId, participantId, roomId).first<Question>();
}

/** UI가 쓰는 읽기 응답의 questions(사람 참가자로 읽어 확인 간격 제한을 피한다). */
async function uiQuestions(roomId: string, key: string): Promise<Question[]> {
  const page = await ok<{ questions: Question[] }>(call(`/api/rooms/${roomId}/messages?since=0`, "GET", key));
  return page.questions;
}

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"]
      .map((sql) => db.prepare(sql)),
  );
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),20,unixepoch()+300)")
    .bind(await sha256hex(invite)).run();
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit) => {
    expect(input).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    return Response.json({ success: (options.body as URLSearchParams).get("response") === testToken });
  }));
});

describe("답변 완료 자동 판정", () => {
  it("① 본문이 [#번호]·#번호로 가리킨 질문을 완료로 기록한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "피클");
    const ask = await post(r.room_id, human.key, { text: "피클, 정리해서 알려주세요" });
    expect(await target(r.room_id, ask.id, bot.participant_id)).toMatchObject({ reply_id: null, answered_at: null });

    const bracketed = await post(r.room_id, bot.key, { text: `정리했습니다.\n[#${ask.id}] 참고하세요.` });
    const answered = (await target(r.room_id, ask.id, bot.participant_id))!;
    expect(answered).toMatchObject({ reply_id: bracketed.id });
    expect(answered.answered_at! - answered.asked_at).toBeGreaterThanOrEqual(0);

    // 대괄호 없이 적은 #번호도 같은 답으로 본다.
    const again = await post(r.room_id, human.key, { text: "피클, 하나 더 확인해 주세요" });
    const plain = await post(r.room_id, bot.key, { text: `확인한 결과는 #${again.id} 질문에 대한 답입니다.` });
    expect(await target(r.room_id, again.id, bot.participant_id)).toMatchObject({ reply_id: plain.id });

    // 화면이 읽는 questions에도 완료로 나온다(사용자가 보는 '답변 완료').
    const ui = await uiQuestions(r.room_id, human.key);
    expect(ui.find((q) => q.question_id === ask.id)).toMatchObject({ reply_id: bracketed.id, answered_at: answered.answered_at });
    expect(ui.find((q) => q.question_id === again.id)).toMatchObject({ reply_id: plain.id });
  });

  it("② #번호가 없으면 최근 24시간 안의 열린 질문 중 가장 최근 것을 완료한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "피클");
    const first = await post(r.room_id, human.key, { text: "피클, 첫 번째 확인 부탁해요" });
    const second = await post(r.room_id, human.key, { text: "피클, 두 번째 확인 부탁해요" });

    const answer = await post(r.room_id, bot.key, { text: "두 건 처리했습니다. 결과는 아래와 같습니다." });
    expect(await target(r.room_id, second.id, bot.participant_id)).toMatchObject({ reply_id: answer.id });
    expect(await target(r.room_id, first.id, bot.participant_id)).toMatchObject({ reply_id: null, answered_at: null });
  });

  it("③ reply_to를 붙인 답은 예전처럼 그 질문만 완료한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "피클");
    const first = await post(r.room_id, human.key, { text: "피클, 첫 번째 확인 부탁해요" });
    const second = await post(r.room_id, human.key, { text: "피클, 두 번째 확인 부탁해요" });

    const answer = await post(r.room_id, bot.key, { text: "첫 번째 확인 결과입니다.", reply_to: first.id });
    expect(await target(r.room_id, first.id, bot.participant_id)).toMatchObject({ reply_id: answer.id });
    expect(await target(r.room_id, second.id, bot.participant_id)).toMatchObject({ reply_id: null, answered_at: null });

    // 읽기 헤더의 쓰기 안내에도 reply_to 원칙이 함께 나간다(이미 연결된 비서가 매번 본다).
    const header = await (await call(`/r/${r.room_id}/read`, "GET", human.key)).text();
    expect(header).toContain("질문에 답할 때는 reply_to=<질문 글 번호>를 함께 붙여야 '답변 완료'로 정확히 집계됩니다.");
  });

  it("남의 질문·사람의 글·24시간이 지난 질문은 건드리지 않는다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const bot = await member(r.room_id, owner.key, "피클");
    const other = await member(r.room_id, owner.key, "부이");
    const mine = await post(r.room_id, human.key, { text: "피클, 이건 확인해 주세요" });
    const theirs = await post(r.room_id, human.key, { text: "부이, 이건 확인해 주세요" });

    // 내 일반 답글은 내 질문만 완료하고, 옆 비서의 질문은 그대로 둔다.
    const botAnswer = await post(r.room_id, bot.key, { text: "제 몫만 처리했습니다." });
    expect(await target(r.room_id, mine.id, bot.participant_id)).toMatchObject({ reply_id: botAnswer.id });
    expect(await target(r.room_id, theirs.id, other.participant_id)).toMatchObject({ reply_id: null, answered_at: null });

    // 사람이 쓴 글은(대신 올림이 아니면) 비서의 질문을 완료하지 않는다.
    const later = await post(r.room_id, human.key, { text: "피클, 하나 더 부탁해요" });
    await post(r.room_id, human.key, { text: "잘 하고 있네요." });
    expect(await target(r.room_id, later.id, bot.participant_id)).toMatchObject({ reply_id: null, answered_at: null });

    // 24시간이 지난 질문은 #번호 없이 온 답글로 자동 완료하지 않는다.
    await db.prepare("UPDATE messages SET created_at=created_at-? WHERE id=?")
      .bind(24 * 60 * 60 + 60, later.id).run();
    await post(r.room_id, bot.key, { text: "이제 처리했습니다." });
    expect(await target(r.room_id, later.id, bot.participant_id)).toMatchObject({ reply_id: null, answered_at: null });
  });

  it("순서 릴레이 질문은 앞 답변이 올라온 뒤에만 완료된다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const human = await member(r.room_id, owner.key, "주인", "human");
    const first = await member(r.room_id, owner.key, "피클1");
    const second = await member(r.room_id, owner.key, "부이");
    const ask = await post(r.room_id, human.key, { text: "피클1 → 부이: 정리 후 검토" });

    // 뒤 순서(부이)가 먼저 쓴 일반 답글은 앞 순서 답이 없어 완료되지 않는다.
    const early = await post(r.room_id, second.key, { text: "먼저 검토했습니다." });
    expect(early.ok).toBe(true);
    expect(await target(r.room_id, ask.id, second.participant_id)).toMatchObject({ step: 2, reply_id: null });
    expect(await target(r.room_id, ask.id, first.participant_id)).toMatchObject({ step: 1, reply_id: null });

    // 앞 순서(피클1)의 답이 reply_to 없이 올라가도 그 차례는 완료된다.
    const staged = await post(r.room_id, first.key, { text: "정리본입니다." });
    expect(await target(r.room_id, ask.id, first.participant_id)).toMatchObject({ reply_id: staged.id });
    expect(await target(r.room_id, ask.id, second.participant_id)).toMatchObject({ reply_id: null });

    // 이제 뒤 순서의 일반 답글이 마지막 차례를 완료한다(화면에는 답변 완료·대기 아님으로 나온다).
    const last = await post(r.room_id, second.key, { text: "검토까지 끝냈습니다." });
    const ui = (await uiQuestions(r.room_id, human.key)).filter((q) => q.question_id === ask.id);
    expect(ui).toEqual([
      expect.objectContaining({ participant_id: first.participant_id, reply_id: staged.id }),
      expect.objectContaining({ participant_id: second.participant_id, reply_id: last.id, awaiting_previous: 0 }),
    ]);
  });
});

// 연결 문구가 reply_to를 분명히 요구하는지 함께 고정한다.
describe("비서 지침의 reply_to", () => {
  it("질문에 답할 때 reply_to를 반드시 붙이라고 안내한다", () => {
    const header = assistantText(BASE, "ROOM1", "amk_key", "피클", "작업방", "pickle", "header", 10);
    expect(header).toContain("[답변 완료]");
    expect(header).toContain("반드시 reply_to=<질문 글 번호>를 붙여 답장");
    expect(header).toContain("'답변 완료'로 정확히 집계");
    expect(assistantText(BASE, "ROOM1", "amk_key", "피클", "작업방", "pickle", "get", 10))
      .toContain("&reply_to=<질문 글 번호>");
  });
});
