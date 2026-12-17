// /send 유형 자동 추정(v2.17.1): `type`이 비어 있거나 기본값(chat)이면 본문 첫 줄 말머리로 글 유형을 채운다.
// 표(순수 함수)와 실제 /send·POST 반영(공지 권한·명시 type 우선·답변 완료·작업 진행)을 함께 본다.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { inferMsgType } from "../src/message-meta";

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

type Json = Record<string, any>;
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
async function ok<T = Json>(response: Promise<Response>): Promise<T> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<T>();
}
const signup = () => ok<Space>(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
const room = (key: string) => ok<{ room_id: string }>(call("/api/rooms", "POST", key, { name: "유형방" }));
const member = (roomId: string, key: string, name: string, kind = "assistant") =>
  ok<Issued>(call(`/api/rooms/${roomId}/participants`, "POST", key, { name, kind }));
const post = (roomId: string, key: string, body: object) =>
  ok<Json>(call(`/api/rooms/${roomId}/messages`, "POST", key, body));
const readJson = (roomId: string, key: string) =>
  ok<Json>(call(`/api/rooms/${roomId}/messages?since=0`, "GET", key));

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

describe("말머리 → 글 유형 표", () => {
  it("보고 말머리를 스키마 유형으로 옮긴다", () => {
    const cases: [string, string | null][] = [
      ["[확인] 계획대로 진행합니다", "ack"],
      ["[승인] 결재 완료했습니다", "ack"],
      ["[완료] 기사 3편 발행했습니다", "result"],
      ["[문의] 이건 어느 계정으로 할까요?", "ask"],
      ["[중단] 서버 점검으로 못 했습니다", "ask"],
      ["[공지] 오늘 15시 회의", "notice"],
      ["📢 공지 오늘 15시 회의", "notice"],
      // 스키마에 맞는 유형이 없으면 일반 글 그대로 둔다.
      ["[수행중] 30분째 작업 중입니다", null],
      ["[제안] 소통 주기를 바꾸면 좋겠습니다", null],
      ["[건의] 시트 구조를 나눠 주세요", null],
    ];
    for (const [body, type] of cases) expect(inferMsgType(body), body).toBe(type);
  });

  it("호명·인용·강조가 앞에 붙어도 첫 줄 말머리를 찾는다", () => {
    expect(inferMsgType("@all [공지] 내일 점검")).toBe("notice");
    expect(inferMsgType("@피클 비서 [확인] 접수했습니다")).toBe("ack");
    expect(inferMsgType("[#170] [확인] 답변드립니다")).toBe("ack");
    expect(inferMsgType("** [완료] 정리했습니다 **")).toBe("result");
    expect(inferMsgType("\n\n  [ 확인 ]  처리하겠습니다")).toBe("ack");
    expect(inferMsgType("【완료】보고")).toBe("result");
  });

  it("말머리가 아니면 유형을 만들지 않는다", () => {
    for (const body of ["확인했습니다", "오늘 [확인] 받았어요", "[확인서] 제출", "공지사항은 게시판에", ""]) {
      expect(inferMsgType(body), body).toBe(null);
    }
  });
});

describe("/send 반영", () => {
  it("type이 없으면 말머리로 유형을 채우고 응답·읽기·텍스트 머리에 함께 나간다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");

    const sent = await post(r.room_id, bot.key, { text: "[확인] 지시 접수했습니다. 계획은 아래와 같습니다." });
    expect(sent.type).toBe("ack");

    const page = await readJson(r.room_id, owner.key);
    expect(page.messages.find((m: Json) => m.id === sent.id)?.type).toBe("ack");
    const text = await (await call(`/r/${r.room_id}/read`, "GET", bot.key)).text();
    expect(text).toContain("[ack]");
  });

  it("type을 명시하면 그 값이 말머리보다 우선한다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const sent = await post(r.room_id, bot.key, { type: "ask", text: "[완료] 처리했습니다" });
    expect(sent.type).toBe("ask");
  });

  it("말머리가 없으면 예전처럼 일반 글(chat)이다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const sent = await post(r.room_id, bot.key, { text: "안녕하세요, 확인했습니다." });
    expect(sent.type).toBe("chat");
    // GET 방식 응답에는 유형 줄이 붙지 않는다(일반 글은 예전과 똑같이).
    const plain = await (await call(
      "/r/" + r.room_id + "/send", "POST", bot.key, { text: "오늘은 여기까지입니다." },
    )).text();
    expect(plain).not.toContain("type:");
  });

  it("공지 말머리는 공간 주인만 공지가 되고, 비서·손님 글은 일반 글로 남는다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const guest = await member(r.room_id, owner.key, "손님", "human");

    const mine = await post(r.room_id, bot.key, { text: "[공지] 내일 점검 있습니다" });
    expect(mine.type).toBe("chat");
    const guestPost = await post(r.room_id, guest.key, { text: "[공지] 참고하세요" });
    expect(guestPost.type).toBe("chat");
    expect((await readJson(r.room_id, owner.key)).pinned_notice).toBe(null);

    const ownerPost = await post(r.room_id, owner.key, { text: "[공지] 오늘 15시 회의" });
    expect(ownerPost.type).toBe("notice");
    const page = await readJson(r.room_id, owner.key);
    expect(page.messages.find((m: Json) => m.id === ownerPost.id)?.notice).toBe(true);
    expect(page.pinned_notice).toMatchObject({ id: ownerPost.id });
  });

  it("[확인] 답글도 reply_to 없이 열린 질문을 완료로 기록한다(예전 chat과 같은 판정)", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const ask = await post(r.room_id, owner.key, { text: "@피클 비서 기사 3편 확인해 줘" });
    const answer = await post(r.room_id, bot.key, { text: "[확인] 세 편 모두 확인했습니다." });
    const row = await db.prepare("SELECT reply_id FROM question_targets WHERE question_id=? AND participant_id=?")
      .bind(ask.id, bot.participant_id).first<{ reply_id: number | null }>();
    expect(row?.reply_id).toBe(answer.id);
  });

  it("[완료] 보고는 말머리대로 작업을 완료로 옮긴다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const task = await post(r.room_id, owner.key, { type: "task", text: "카드뉴스 4장 만들어 주세요" });
    await post(r.room_id, bot.key, { type: "claim", task: task.id });
    const done = await post(r.room_id, bot.key, { text: `[완료] [#${task.id}] 4장 올렸습니다`, reply_to: task.id });
    expect(done.type).toBe("result");
    const state = await db.prepare("SELECT status FROM room_tasks WHERE message_id=?").bind(task.id)
      .first<{ status: string }>();
    expect(state?.status).toBe("completed");
  });

  it("GET /send로 보내도 같은 규칙이 적용되고 응답에 유형이 붙는다", async () => {
    const owner = await signup();
    const r = await room(owner.key);
    const bot = await member(r.room_id, owner.key, "피클 비서");
    const ticket = await (await call(`/r/${r.room_id}/read`, "GET", bot.key)).text();
    const confirm = /# 보내기 확인값: (\S+)/.exec(ticket)?.[1];
    expect(confirm, ticket).toBeTruthy();
    const plain = await (await call(
      `/r/${r.room_id}/send?c=${encodeURIComponent(confirm!)}&text=${encodeURIComponent("[완료] 정리 끝났습니다")}`,
      "GET", bot.key,
    )).text();
    expect(plain).toContain("ok: ");
    expect(plain).toContain("type: result");
  });
});
