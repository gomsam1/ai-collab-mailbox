// 공지 배너 · @all · 호출 웹훅 · 응답 모드 · 비서 인계 멈춤 · 방 공통 지침.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { cleanWebhookUrl, deliverWebhooks, maskedWebhookUrl } from "../src/webhooks";
import { routeQuestion } from "../src/questions";
import { runAgentCalls, trimAnswer, callProvider } from "../src/agents";
import { sealSecret, openSecret } from "../src/secrets";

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

function call(path: string, method = "GET", key?: string, body?: unknown, ctx?: ExecutionContext) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key?.startsWith("amk_")) headers["x-mailbox-key"] = key;
  else if (key) headers.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
    ctx,
  );
}
async function ok(response: Promise<Response>): Promise<Json> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<Json>();
}
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}
const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const newRoom = (key: string) => ok(call("/api/rooms", "POST", key, { name: "지휘실" }));
const addMember = (roomId: string, key: string, body: Json) =>
  ok(call(`/api/rooms/${roomId}/participants`, "POST", key, { kind: "assistant", delivery: "header", ...body }));

let webhookCalls: { url: string; body: Json }[] = [];
function stubFetch() {
  webhookCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        return Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken });
      }
      webhookCalls.push({ url, body: JSON.parse(String(options?.body ?? "{}")) });
      return new Response("ok");
    }),
  );
}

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
  stubFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("@all 호출", () => {
  it("routes @all in any case to every assistant while ordinary English 'all' stays plain", () => {
    const members = [
      { id: "1", name: "피클 비서", ai_type: "pickle" },
      { id: "2", name: "비서B", ai_type: "other" },
    ];
    const all = members.map(({ id }) => ({ id, step: null, direct: false }));
    for (const text of ["@all 출첵", "@ALL 지금 확인", "@All, 한 줄씩"]) {
      expect(routeQuestion(text, members), text).toEqual(all);
    }
    for (const text of ["all good", "오늘 all 정리했어요", "회의는 전체 참석입니다"]) {
      expect(routeQuestion(text, members), text).toEqual([]);
    }
    expect(routeQuestion("전체 확인", members)).toEqual(all);
  });

  it("delivers a broadcast to every active assistant through the room API", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const a = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const b = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other" });
    const sent = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@all 한 줄씩 알려줘" }));
    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.questions.filter((q: Json) => q.question_id === sent.id).map((q: Json) => q.participant_id).sort())
      .toEqual([a.participant_id, b.participant_id].sort());
  });
});

describe("공지와 상단 고정", () => {
  it("pins an owner notice, badges it in text and JSON, and unpins it", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const assistant = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const reader = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    await denied(call(`/api/rooms/${room.room_id}/messages`, "POST", guest.key, { text: "공지 아님", notice: true }), 403, "forbidden");

    const notice = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "오늘 15시 회의", notice: true }));
    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.messages.find((m: Json) => m.id === notice.id)?.notice).toBe(true);
    expect(read.pinned_notice).toMatchObject({ id: notice.id, text: "오늘 15시 회의", sender: "공간 주인" });

    // 비서가 텍스트로 읽어도 공지임이 바로 보인다.
    const plain = await (await call(`/r/${room.room_id}/read`, "GET", reader.key)).text();
    expect(plain).toContain("[공지]");
    expect(plain).toContain("# 📢 고정 공지 #" + notice.id);
    const text = await (await call(`/r/${room.room_id}/messages?since=0`, "GET", assistant.key)).text();
    const json = JSON.parse(text) as Json;
    expect(json.messages.find((m: Json) => m.id === notice.id)?.notice).toBe(true);

    await denied(call(`/api/rooms/${room.room_id}/notice`, "DELETE", guest.key), 403, "forbidden");
    expect((await ok(call(`/api/rooms/${room.room_id}/notice`, "DELETE", owner.key))).unpinned).toBe(true);
    const after = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(after.pinned_notice).toBe(null);
    // 공지 글 자체는 지워지지 않는다.
    expect(after.messages.find((m: Json) => m.id === notice.id)?.notice).toBe(true);
  });
});

describe("호출 웹훅", () => {
  it("accepts only public https addresses and masks the stored value", () => {
    expect(cleanWebhookUrl("https://hooks.example.com/mailbox/abc")).toBe("https://hooks.example.com/mailbox/abc");
    expect(cleanWebhookUrl(" https://hooks.example.com/x#frag ")).toBe("https://hooks.example.com/x");
    expect(cleanWebhookUrl("")).toBe(null);
    expect(cleanWebhookUrl(undefined)).toBe(undefined);
    for (const bad of [
      "http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x",
      "https://10.1.2.3/x", "https://172.16.0.9/x", "https://192.168.0.2/x", "https://169.254.169.254/latest",
      "https://[::1]/x", "https://intranet/x", "https://user:pass@hooks.example.com/x", "not-a-url",
    ]) {
      expect(() => cleanWebhookUrl(bad), bad).toThrow();
    }
    expect(maskedWebhookUrl("https://hooks.example.com/mailbox/secret-token-1234")).toBe("https://hooks.example.com/…1234");
  });

  it("stores, masks and edits a participant webhook without exposing the raw URL", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const created = await addMember(room.room_id, owner.key, {
      name: "피클 비서", ai_type: "pickle", webhook_url: "https://hooks.example.com/mailbox/secret-token-1234",
    });
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    const row = roster.participants.find((p: Json) => p.participant_id === created.participant_id);
    expect(row.webhook_set).toBe(true);
    expect(row.webhook_masked).toBe("https://hooks.example.com/…1234");
    expect(JSON.stringify(roster)).not.toContain("secret-token-1234");

    await denied(call(`/api/rooms/${room.room_id}/participants/${created.participant_id}`, "PATCH", owner.key,
      { webhook_url: "http://internal.example.com/x" }), 400, "webhook_invalid");
    const cleared = await ok(call(`/api/rooms/${room.room_id}/participants/${created.participant_id}`, "PATCH", owner.key,
      { webhook_url: null }));
    expect(cleared.webhook_set).toBe(false);
    expect(cleared.webhook_masked).toBe(null);
  });

  it("posts a mailbox_call alert for a mention, a broadcast and a notice without any key", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const target = await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", webhook_url: "https://hooks.example.com/assistantA",
    });
    const other = await addMember(room.room_id, owner.key, {
      name: "비서B", ai_type: "other", webhook_url: "https://hooks.example.com/assistantB",
    });

    const ctx = createExecutionContext();
    const mentioned = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@비서A 확인해 줘" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0].url).toBe("https://hooks.example.com/assistantA");
    expect(webhookCalls[0].body).toMatchObject({
      event: "mailbox_call",
      room_id: room.room_id,
      room_name: "지휘실",
      message_id: mentioned.id,
      sender: "공간 주인",
      is_notice: false,
      is_broadcast: false,
      text: "@비서A 확인해 줘",
      room_url: `https://mailbox.example.test/app/${room.room_id}/`,
    });
    expect(JSON.stringify(webhookCalls[0].body)).not.toMatch(/amk_|amt_|ams_/);

    webhookCalls = [];
    const ctx2 = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@all 출첵" }, ctx2));
    await waitOnExecutionContext(ctx2);
    expect(webhookCalls.map((c) => c.url).sort()).toEqual(["https://hooks.example.com/assistantA", "https://hooks.example.com/assistantB"]);
    expect(webhookCalls.every((c) => c.body.is_broadcast === true)).toBe(true);

    webhookCalls = [];
    const ctx3 = createExecutionContext();
    const notice = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "공지합니다", notice: true }, ctx3));
    await waitOnExecutionContext(ctx3);
    expect(webhookCalls).toHaveLength(2);
    expect(webhookCalls.every((c) => c.body.is_notice === true && c.body.message_id === notice.id)).toBe(true);

    // 주소가 지워지면 더 이상 알리지 않는다.
    await ok(call(`/api/rooms/${room.room_id}/participants/${other.participant_id}`, "PATCH", owner.key, { webhook_url: null }));
    webhookCalls = [];
    const ctx4 = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@all 다시" }, ctx4));
    await waitOnExecutionContext(ctx4);
    expect(webhookCalls.map((c) => c.url)).toEqual(["https://hooks.example.com/assistantA"]);
    expect(target.participant_id).toBeTruthy();
  });

  it("keeps the message even when the webhook receiver fails", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", webhook_url: "https://hooks.example.com/assistantA",
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("challenges.cloudflare.com")) return Response.json({ success: true });
      throw new Error("receiver down");
    }));
    const ctx = createExecutionContext();
    const sent = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@비서A 살아 있어?" }, ctx));
    await waitOnExecutionContext(ctx);
    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.messages.some((m: Json) => m.id === sent.id)).toBe(true);
  });

  it("does not deliver to the same address on an ordinary post", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", webhook_url: "https://hooks.example.com/assistantA",
    });
    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "그냥 잡담입니다" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(webhookCalls).toHaveLength(0);
  });

  it("delivers with no execution context too (tests and non-worker callers)", () => {
    const task = deliverWebhooks(undefined, {
      roomId: "r1", roomName: "방", messageId: 1, sender: "사람",
      isNotice: false, isBroadcast: true, text: "안녕",
      targets: [{ name: "비서A", url: "https://hooks.example.com/assistantA" }],
    }, "https://mailbox.example.test");
    expect(task).toBeUndefined();
  });
});

describe("응답 모드", () => {
  it("keeps 'all', 'mention_only' and 'paused' modes and validates input", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const quiet = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle", reply_mode: "mention_only" });
    const paused = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other", reply_mode: "paused" });
    const noisy = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    expect(roster.participants.find((p: Json) => p.participant_id === quiet.participant_id)?.reply_mode).toBe("mention_only");
    expect(roster.participants.find((p: Json) => p.participant_id === paused.participant_id)?.reply_mode).toBe("paused");
    expect(roster.participants.find((p: Json) => p.participant_id === noisy.participant_id)?.reply_mode).toBe("all");

    await denied(call(`/api/rooms/${room.room_id}/participants/${quiet.participant_id}`, "PATCH", owner.key,
      { reply_mode: "always" }), 400, "invalid");
    const changed = await ok(call(`/api/rooms/${room.room_id}/participants/${paused.participant_id}`, "PATCH", owner.key,
      { reply_mode: "all" }));
    expect(changed.reply_mode).toBe("all");
  });

  it("never calls a paused assistant and keeps mention_only out of ordinary posts", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const quiet = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle", reply_mode: "mention_only" });
    const paused = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other", reply_mode: "paused" });
    const noisy = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const path = `/api/rooms/${room.room_id}/messages`;

    const broadcast = await ok(call(path, "POST", owner.key, { text: "@all 출첵" }));
    const read = await ok(call(`${path}?since=0`, "GET", owner.key));
    expect(read.questions.filter((q: Json) => q.question_id === broadcast.id).map((q: Json) => q.participant_id).sort())
      .toEqual([quiet.participant_id, noisy.participant_id].sort());

    const notice = await ok(call(path, "POST", owner.key, { text: "공지입니다", notice: true }));
    expect(read.questions.filter((q: Json) => q.question_id === notice.id)).toEqual([]);
    expect(paused.participant_id).toBeTruthy();
  });

  it("wakes a mention_only assistant only for a mention, not for an ordinary post", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const noisy = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const quiet = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle", reply_mode: "mention_only" });
    const path = `/api/rooms/${room.room_id}/messages`;
    // 첫 빈 읽기의 유예를 소진하고, 다음 읽기부터 확인 주기가 걸린다.
    expect((await call(`${path}?since=0`, "GET", noisy.key)).status).toBe(200);
    expect((await call(`${path}?since=0`, "GET", noisy.key)).status).toBe(200);
    expect((await call(`${path}?since=0`, "GET", quiet.key)).status).toBe(200);
    expect((await call(`${path}?since=0`, "GET", quiet.key)).status).toBe(200);

    await ok(call(path, "POST", owner.key, { text: "그냥 잡담" }));
    expect((await call(`${path}?since=0`, "GET", noisy.key)).status).toBe(200);
    await denied(call(`${path}?since=0`, "GET", quiet.key), 429, "rate_limited");

    await ok(call(path, "POST", owner.key, { text: "@비서A 이것만 봐" }));
    expect((await call(`${path}?since=0`, "GET", quiet.key)).status).toBe(200);
  });
});

describe("비서 간 인계와 멈춤", () => {
  it("routes an assistant mention to the next assistant and stops the chain at the 4th turn", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const a = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle" });
    const b = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other" });
    const path = `/api/rooms/${room.room_id}/messages`;
    const questions = async (id: number) =>
      (await ok(call(`${path}?since=0`, "GET", owner.key))).questions
        .filter((q: Json) => q.question_id === id).map((q: Json) => q.participant_id);

    const start = await ok(call(path, "POST", owner.key, { text: "@비서A 시작해 줘" }));
    expect(await questions(start.id)).toEqual([a.participant_id]);

    const hop1 = await ok(call(path, "POST", a.key, { text: "@비서B 검토해 줘" }));
    expect(hop1.handoff_stopped).toBe(false);
    expect(await questions(hop1.id)).toEqual([b.participant_id]);

    const hop2 = await ok(call(path, "POST", b.key, { text: "@비서A 고쳐 줘" }));
    expect(hop2.handoff_stopped).toBe(false);
    expect(await questions(hop2.id)).toEqual([a.participant_id]);

    const hop3 = await ok(call(path, "POST", a.key, { text: "@비서B 마지막 확인" }));
    expect(hop3.handoff_stopped).toBe(false);
    expect(await questions(hop3.id)).toEqual([b.participant_id]);

    const stop = await ok(call(path, "POST", b.key, { text: "@비서A 한 번 더" }));
    expect(stop.handoff_stopped).toBe(true);
    expect(await questions(stop.id)).toEqual([]);

    // 사람이 다시 글을 쓰면 연속 카운트가 0으로 돌아간다.
    await ok(call(path, "POST", owner.key, { text: "사람이 다시 부릅니다" }));
    const restart = await ok(call(path, "POST", a.key, { text: "@비서B 다시" }));
    expect(restart.handoff_stopped).toBe(false);
    expect(await questions(restart.id)).toEqual([b.participant_id]);
  });
});

describe("방장의 전체 호출과 답장 호명", () => {
  const setHierarchy = (roomId: string, key: string, body: Json) =>
    call(`/api/rooms/${roomId}/hierarchy`, "PATCH", key, body);

  it("lets the chief's @all through the 3-turn stop and restarts the chain", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const chief = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const mate = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other" });
    await ok(setHierarchy(room.room_id, owner.key, {
      chief_participant_id: chief.participant_id, hierarchy_enabled: true,
    }));
    const path = `/api/rooms/${room.room_id}/messages`;
    const questions = async (id: number) =>
      (await ok(call(`${path}?since=0`, "GET", owner.key))).questions
        .filter((q: Json) => q.question_id === id).map((q: Json) => q.participant_id).sort();

    // 사람 글이 끊은 뒤 비서 글이 세 번 이어지게 만든다.
    await ok(call(path, "POST", owner.key, { text: "@피클 비서 시작해 줘" }));
    for (let i = 0; i < 3; i += 1) {
      const hop = await ok(call(path, "POST", i % 2 === 0 ? chief.key : mate.key,
        { text: i % 2 === 0 ? `@비서B 확인 ${i}` : `@피클 비서 확인 ${i}` }));
      expect(hop.handoff_stopped).toBe(false);
    }
    // 일반 비서의 네 번째 글은 그대로 멈춘다.
    expect((await ok(call(path, "POST", mate.key, { text: "@피클 비서 한 번 더" }))).handoff_stopped).toBe(true);

    // 같은 자리에서 방장이 @all 을 올리면 예외로 통과하고, 그 글이 새 사슬의 시작이 된다.
    const summoned = await ok(call(path, "POST", chief.key, { text: "@all 전수조사 답해 주세요" }));
    expect(summoned.handoff_stopped).toBe(false);
    expect(await questions(summoned.id)).toEqual([mate.participant_id]);
    expect(await db.prepare("SELECT chain_depth AS d FROM messages WHERE id=?").bind(summoned.id).first("d")).toBe(0);
    // 새 사슬에서는 바로 다음 비서 글이 다시 1단계로 이어진다(연속 차단에 걸리지 않는다).
    expect((await ok(call(path, "POST", mate.key, { text: "@피클 비서 답했습니다" }))).handoff_stopped).toBe(false);
  });

  it("does not take incidental words in a reply as a call", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const chief = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const mate = await addMember(room.room_id, owner.key, { name: "비서B", ai_type: "other" });
    const path = `/api/rooms/${room.room_id}/messages`;
    const questions = async (id: number) =>
      (await ok(call(`${path}?since=0`, "GET", owner.key))).questions
        .filter((q: Json) => q.question_id === id).map((q: Json) => q.participant_id).sort();

    const ask = await ok(call(path, "POST", owner.key, { text: "@all 현황 답해 주세요" }));
    expect(await questions(ask.id)).toEqual([chief.participant_id, mate.participant_id].sort());

    // 답장 안에서 규칙을 인용해 쓴 @all·자기소개 속 이름은 호출이 아니다.
    const quoted = await ok(call(path, "POST", mate.key, {
      reply_to: ask.id, text: "[완료] 비서B 현황입니다. 저는 @all·[공지]일 때만 깨어납니다. (피클 비서 규칙 참고)",
    }));
    expect(quoted.handoff_stopped).toBe(false);
    expect(await questions(quoted.id)).toEqual([]);
    // 원글에서는 답한 비서만 완료로 바뀌고, 나머지는 그대로 답변 대기다.
    const asked = (await ok(call(`${path}?since=0`, "GET", owner.key))).questions
      .filter((q: Json) => q.question_id === ask.id)
      .map((q: Json) => [q.participant_id, q.reply_id === quoted.id]);
    expect(asked.sort()).toEqual([[chief.participant_id, false], [mate.participant_id, true]].sort());

    // 답장이라도 `@이름`으로 직접 부르면 그 비서에게는 간다.
    const direct = await ok(call(path, "POST", chief.key, {
      reply_to: quoted.id, text: "@비서B 이 부분만 다시 봐 주세요",
    }));
    expect(await questions(direct.id)).toEqual([mate.participant_id]);
  });
});

describe("방 공통 지침", () => {
  it("saves a guide for the owner and shows it to every reader", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const assistant = await addMember(room.room_id, owner.key, { name: "피클 비서", ai_type: "pickle" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    const saved = await ok(call(`/api/rooms/${room.room_id}/guide`, "PATCH", owner.key, {
      text: "용어: 지휘실 = 본부\n결정: 매주 금요일 보고",
    }));
    expect(saved.guide_text).toContain("지휘실");
    expect(Number.isSafeInteger(saved.guide_updated_at)).toBe(true);

    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.room.guide_text).toContain("매주 금요일 보고");
    const asGuest = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", guest.key));
    expect(asGuest.room.guide_text).toContain("매주 금요일 보고");

    const plain = await (await call(`/r/${room.room_id}/read`, "GET", assistant.key)).text();
    expect(plain).toContain("# 방 공통 지침");
    expect(plain).toContain("지휘실 = 본부");

    await denied(call(`/api/rooms/${room.room_id}/guide`, "PATCH", guest.key, { text: "손님이 고침" }), 403, "forbidden");
    await denied(call(`/api/rooms/${room.room_id}/guide`, "PATCH", owner.key, { text: "가".repeat(4001) }), 400, "invalid");
    const cleared = await ok(call(`/api/rooms/${room.room_id}/guide`, "PATCH", owner.key, { text: "" }));
    expect(cleared.guide_text).toBe(null);
  });
});

describe("즉시 응답 API 비서", () => {
  function stubProviders(reply = "테스트 답변입니다.") {
    const calls: { url: string; body: Json; headers: Record<string, string> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
        const url = String(input);
        if (url.includes("challenges.cloudflare.com")) return Response.json({ success: true });
        const body = JSON.parse(String(options?.body ?? "{}"));
        calls.push({ url, body, headers: (options?.headers ?? {}) as Record<string, string> });
        if (url.startsWith("https://api.openai.com/")) return Response.json({ choices: [{ message: { content: reply } }] });
        if (url.startsWith("https://generativelanguage.googleapis.com/")) {
          return Response.json({ candidates: [{ content: { parts: [{ text: reply }] } }] });
        }
        if (url.startsWith("https://api.anthropic.com/")) return Response.json({ content: [{ type: "text", text: reply }] });
        return new Response("ok");
      }),
    );
    return calls;
  }

  it("seals the provider key, never returns it, and answers in the room", async () => {
    const agentCalls = stubProviders("확인했습니다. 팩트체크 결과는 이상 없음.");
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", api_provider: "openai", api_key: "sk-test-1234567890", role_prompt: "너는 팩트체크 담당이다.",
    });
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    const row = roster.participants.find((p: Json) => p.participant_id === agent.participant_id);
    expect(row.has_api_key).toBe(true);
    expect(row.api_provider).toBe("openai");
    expect(row.role_prompt).toBe("너는 팩트체크 담당이다.");
    expect(JSON.stringify(roster)).not.toContain("sk-test-1234567890");

    const stored = await db.prepare("SELECT api_key FROM participants WHERE id=?").bind(agent.participant_id).first<string>("api_key");
    expect(stored).toMatch(/^enc:v1:/);
    expect(stored).not.toContain("sk-test-1234567890");
    expect(await openSecret("source-hash-test-fixture", stored)).toBe("sk-test-1234567890");

    await ok(call(`/api/rooms/${room.room_id}/guide`, "PATCH", owner.key, { text: "말투: 짧게" }));
    const ctx = createExecutionContext();
    const ask = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@비서A 확인해 줘" }, ctx));
    await waitOnExecutionContext(ctx);

    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(agentCalls[0].body.model).toBe("gpt-4.1-mini");
    expect(agentCalls[0].body.messages[0].content).toContain("팩트체크 담당");
    expect(agentCalls[0].body.messages[0].content).toContain("말투: 짧게");
    expect(agentCalls[0].body.messages[1].content).toContain("@비서A 확인해 줘");

    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    const answer = read.messages.find((m: Json) => m.text === "확인했습니다. 팩트체크 결과는 이상 없음.");
    expect(answer).toMatchObject({ participant_id: agent.participant_id, reply_to: ask.id });
    expect(read.questions.find((q: Json) => q.question_id === ask.id)?.reply_id).toBe(answer!.id);
  });

  it("calls Gemini and Claude with their own request shapes", async () => {
    const agentCalls = stubProviders("좋습니다.");
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, { name: "제미", ai_type: "gemini", api_provider: "gemini", api_key: "gemini-key-123456" });
    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@제미 봐 줘" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(agentCalls[0].url).toContain("generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(agentCalls[0].headers["x-goog-api-key"]).toBe("gemini-key-123456");

    const room2 = await newRoom(owner.key);
    await addMember(room2.room_id, owner.key, { name: "클로", ai_type: "claude", api_provider: "claude", api_key: "claude-key-123456", api_model: "claude-3-5-haiku" });
    const ctx2 = createExecutionContext();
    await ok(call(`/api/rooms/${room2.room_id}/messages`, "POST", owner.key, { text: "@클로 봐 줘" }, ctx2));
    await waitOnExecutionContext(ctx2);
    const claude = agentCalls.find((c) => c.url === "https://api.anthropic.com/v1/messages")!;
    expect(claude.body.model).toBe("claude-3-5-haiku");
    expect(claude.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("keeps paused and mention_only assistants out of ordinary-post calls", async () => {
    const agentCalls = stubProviders();
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, { name: "대기봇", ai_type: "other", api_provider: "openai", api_key: "sk-paused-123456", reply_mode: "paused" });
    await addMember(room.room_id, owner.key, { name: "멘션봇", ai_type: "other", api_provider: "openai", api_key: "sk-quiet-123456", reply_mode: "mention_only" });
    const always = await addMember(room.room_id, owner.key, { name: "상시봇", ai_type: "other", api_provider: "openai", api_key: "sk-always-123456" });

    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "그냥 잡담입니다" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0].headers.authorization).toBe("Bearer sk-always-123456");

    agentCalls.length = 0;
    const ctx2 = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@멘션봇 봐 줘" }, ctx2));
    await waitOnExecutionContext(ctx2);
    expect(agentCalls.map((c) => c.headers.authorization)).toEqual(["Bearer sk-quiet-123456"]);
    expect(always.participant_id).toBeTruthy();
  });

  it("does not call again once the assistant chain reaches three turns", async () => {
    const agentCalls = stubProviders();
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", api_provider: "openai", api_key: "sk-chain-123456",
    });
    const human = await db.prepare("SELECT id FROM participants WHERE room_id=? AND is_owner=1").bind(room.room_id).first<string>("id");
    const chain = await db.prepare(
      "INSERT INTO messages(room_id,participant_id,body,body_hash,created_at,chain_depth) VALUES(?,?,'앞 비서 글',?,unixepoch(),3) RETURNING id",
    ).bind(room.room_id, agent.participant_id, await sha256hex("chain-3")).first<number>("id");

    const sealed = await sealSecret("source-hash-test-fixture", "sk-chain-123456");
    await runAgentCalls(
      { DB: env.DB, SOURCE_HASH_KEY: "source-hash-test-fixture" },
      {
        roomId: room.room_id, roomName: "지휘실", messageId: chain!, sender: "비서A", isNotice: false,
        text: "@비서A 다시", guide: null,
        targets: [{ participantId: agent.participant_id, name: "비서A", provider: "openai", model: null, sealedKey: sealed, rolePrompt: null }],
      },
    );
    expect(agentCalls).toHaveLength(0);

    // 사람 글이 끊으면 다시 부를 수 있다.
    await db.prepare("INSERT INTO messages(room_id,participant_id,body,body_hash,created_at) VALUES(?,?,'사람 글',?,unixepoch())")
      .bind(room.room_id, human!, await sha256hex("human-again")).run();
    await runAgentCalls(
      { DB: env.DB, SOURCE_HASH_KEY: "source-hash-test-fixture" },
      {
        roomId: room.room_id, roomName: "지휘실", messageId: chain!, sender: "공간 주인", isNotice: false,
        text: "@비서A 다시", guide: null,
        targets: [{ participantId: agent.participant_id, name: "비서A", provider: "openai", model: null, sealedKey: sealed, rolePrompt: null }],
      },
    );
    expect(agentCalls).toHaveLength(1);
  });

  it("stays quiet when the provider fails and never leaves a half answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("challenges.cloudflare.com")) return Response.json({ success: true });
      return new Response("upstream down", { status: 500 });
    }));
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "비서A", ai_type: "pickle", api_provider: "openai", api_key: "sk-fail-123456",
    });
    const ctx = createExecutionContext();
    const ask = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@비서A 확인" }, ctx));
    await waitOnExecutionContext(ctx);
    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.messages.filter((m: Json) => m.participant_id === agent.participant_id)).toEqual([]);
    expect(read.messages.some((m: Json) => m.id === ask.id)).toBe(true);
  });

  it("trims an over-long answer and reads only text blocks", async () => {
    expect(trimAnswer("  짧은 답  ")).toBe("짧은 답");
    expect(trimAnswer("   ")).toBe(null);
    expect([...trimAnswer("가".repeat(3000))!].length).toBeLessThanOrEqual(1900);
    expect(new TextEncoder().encode(trimAnswer("가".repeat(3000))!).length).toBeLessThanOrEqual(4000);
    const calls = stubProviders("");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url.includes("challenges.cloudflare.com")) return Response.json({ success: true });
      calls.push({ url, body: JSON.parse(String(options?.body ?? "{}")), headers: {} });
      return Response.json({ content: [{ type: "text", text: "본문" }, { type: "thinking", thinking: "비밀" }] });
    }));
    expect(await callProvider({ provider: "claude", model: null, apiKey: "k".repeat(20), system: "s", prompt: "p" })).toBe("본문");
  });
});
