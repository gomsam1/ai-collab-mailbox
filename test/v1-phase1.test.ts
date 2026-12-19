// v1 1단계: 글 유형·수신자·우선순위·기한·만료, for=me 필터, urgent 한도, 다음 확인 권장(백오프), ETag/304.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { BACKOFF_MINUTES, recommendCheck } from "../src/message-meta";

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
  expect(r.status).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}

const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const newRoom = (key: string) => ok(call("/api/rooms", "POST", key, { name: "작업방" }));
const addMember = (roomId: string, key: string, body: Json) =>
  ok(call(`/api/rooms/${roomId}/participants`, "POST", key, { kind: "assistant", delivery: "header", ...body }));
const send = (roomId: string, key: string, body: Json) => call(`/api/rooms/${roomId}/messages`, "POST", key, body);
// 비서는 같은 방을 30초 안에 다시 읽으면 429다. 여러 번 읽어야 하는 시험은 사람 참가자(손님)로 읽는다.
const readText = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/read${extra}`, "GET", key, undefined, headers);
const readJson = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/messages${extra}`, "GET", key, undefined, headers);
const line = (text: string, id: number) => text.split("\n").find((row) => row.startsWith(`[${id}] `)) ?? "";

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
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) =>
    Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("글 유형·수신자·우선순위·기한·만료", () => {
  it("writes and reads every new field in the text header and the JSON body", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });
    const sent = await ok(send(room.room_id, owner.key, {
      text: "자료 정리해서 올려 줘",
      type: "task",
      to: "뮤즈",
      priority: "urgent",
      deadline: "2026-12-13T18:00",
      expires: "2026-12-20",
    }));

    const text = await (await readText(room.room_id, muse.key)).text();
    expect(line(text, sent.id)).toContain("[task→뮤즈·urgent·기한 12-13 18:00·만료 12-20]");
    expect(text).toContain(`# 나를 부른 질문: #${sent.id}`);

    const json = JSON.parse(await (await readJson(room.room_id, assistantA.key, "?since=0")).text()) as Json;
    const message = json.messages.find((m: Json) => m.id === sent.id);
    expect(message).toMatchObject({
      type: "task", to: "뮤즈", priority: "urgent", deadline: "2026-12-13T18:00:00", expires_at: "2026-12-20",
      expired: false, notice: false,
    });
    expect(json.next_check).toMatchObject({ minutes: 5 });
  });

  it("leaves a message with no new fields in exactly the old header format", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const reader = await addMember(room.room_id, owner.key, { name: "비서A" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const sent = await ok(send(room.room_id, owner.key, { text: "평소대로" }));
    const text = await (await readText(room.room_id, reader.key)).text();
    expect(line(text, sent.id)).toMatch(/^\[\d+\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} 공간 주인\(사람\)$/);
    const json = JSON.parse(await (await readJson(room.room_id, guest.key, "?since=0")).text()) as Json;
    expect(json.messages.find((m: Json) => m.id === sent.id)).toMatchObject({
      type: "chat", to: null, priority: "normal", deadline: null, expires_at: null, status: null,
    });
  });

  it("marks an expired post and derives the status word from the body", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const reader = await addMember(room.room_id, owner.key, { name: "비서A" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const sent = await ok(send(room.room_id, owner.key, {
      text: "[완료] 정리 끝났습니다", type: "result", expires: "2020-01-01T00:00",
    }));
    const text = await (await readText(room.room_id, reader.key)).text();
    expect(line(text, sent.id)).toContain("[만료됨]");
    const json = JSON.parse(await (await readJson(room.room_id, guest.key, "?since=0")).text()) as Json;
    expect(json.messages.find((m: Json) => m.id === sent.id)).toMatchObject({ expired: true, status: "완료" });
  });

  it("refuses unknown type, priority, broken times and an oversized recipient list", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    for (const [body, code] of [
      [{ text: "x", type: "메모" }, "type_invalid"],
      [{ text: "y", priority: "급함" }, "priority_invalid"],
      [{ text: "z", deadline: "내일" }, "deadline_invalid"],
      [{ text: "w", expires: "12/12" }, "expires_invalid"],
      [{ text: "v", to: "가,나,다,라,마,바,사,아,자" }, "to_invalid"],
    ] as const) {
      await denied(send(room.room_id, guest.key, body as Json), 400, code);
    }
  });

  it("keeps notice=true and type=notice consistent", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    const flagged = await ok(send(room.room_id, owner.key, { text: "공지 하나", notice: true }));
    const typed = await ok(send(room.room_id, owner.key, { text: "공지 둘", type: "notice" }));
    const json = JSON.parse(await (await readJson(room.room_id, guest.key, "?since=0")).text()) as Json;
    for (const id of [flagged.id, typed.id]) {
      expect(json.messages.find((m: Json) => m.id === id)).toMatchObject({ notice: true, type: "notice" });
    }
    await denied(send(room.room_id, owner.key, { text: "모순", notice: true, type: "task" }), 400, "bad_request");
    // 공지는 방장만: 손님이 type=notice로 우회할 수 없다.
    await denied(send(room.room_id, guest.key, { text: "가짜 공지", type: "notice" }), 403, "forbidden");
  });

  it("routes a `to` name to that assistant like an @mention, and `all` to everyone", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });
    const direct = await ok(send(room.room_id, owner.key, { text: "자료 정리해 줘", to: "뮤즈" }));

    const museRead = await (await readText(room.room_id, muse.key)).text();
    expect(museRead).toContain(`# 나를 부른 질문: #${direct.id}`);
    const assistantARead = await (await readText(room.room_id, assistantA.key)).text();
    expect(assistantARead).not.toContain(`# 나를 부른 질문: #${direct.id}`);

    const all = await ok(send(room.room_id, owner.key, { text: "둘 다 확인", to: "all" }));
    for (const key of [muse.key, assistantA.key]) {
      expect(await (await readText(room.room_id, key)).text()).toContain(`# 나를 부른 질문: #${all.id}`);
    }
  });
});

describe("for=me 필터", () => {
  it("returns only posts addressed to me, notices and my own, and reports both counts", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, { name: "뮤즈" });
    await addMember(room.room_id, owner.key, { name: "비서A" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    await ok(send(room.room_id, owner.key, { text: "전체 알림", to: "all" }));
    await ok(send(room.room_id, owner.key, { text: "뮤즈에게만", to: "뮤즈" }));
    await ok(send(room.room_id, owner.key, { text: "@비서A 확인해" }));
    await ok(send(room.room_id, owner.key, { text: "오늘 15시 회의", notice: true }));
    await ok(send(room.room_id, owner.key, { text: "다들 안녕" }));
    await ok(send(room.room_id, guest.key, { text: "제가 쓴 글" }));

    const text = await (await readText(room.room_id, guest.key, "?for=me")).text();
    expect(text).toContain("전체 알림");
    expect(text).toContain("오늘 15시 회의");
    expect(text).toContain("제가 쓴 글");
    expect(text).not.toContain("뮤즈에게만");
    expect(text).not.toContain("@비서A 확인해");
    expect(text).not.toContain("다들 안녕");
    expect(text).toContain("# 새 글: 3개 (전체 6개 중 나에게 온 글만)");

    // 필터를 끄면 예전처럼 전부 온다.
    const all = await (await readText(room.room_id, guest.key, "?since=0")).text();
    expect(all).toContain("# 새 글: 6개");
  });

  it("counts a broadcast and a routed call as addressed to that assistant", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    await addMember(room.room_id, owner.key, { name: "비서A" });
    await ok(send(room.room_id, owner.key, { text: "@all 지금 출첵" }));
    await ok(send(room.room_id, owner.key, { text: "그냥 잡담" }));
    await ok(send(room.room_id, owner.key, { text: "뮤즈만 볼 일", to: "뮤즈" }));

    const text = await (await readText(room.room_id, muse.key, "?for=me")).text();
    expect(text).toContain("@all 지금 출첵");
    expect(text).toContain("뮤즈만 볼 일");
    expect(text).not.toContain("그냥 잡담");
    expect(text).toContain("# 새 글: 2개");
  });
});

describe("urgent 시간당 한도", () => {
  it("downgrades the post over the room limit to normal and says so", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const texts = ["긴급 하나", "긴급 둘", "긴급 셋", "긴급 넷"];
    for (const text of texts) {
      const sent = await ok(send(room.room_id, guest.key, { text, priority: "urgent" }));
      expect(sent.priority_downgraded, text).toBe(text === "긴급 넷" ? true : undefined);
    }
    const rows = await db.prepare("SELECT id,priority FROM messages WHERE room_id=? ORDER BY id")
      .bind(room.room_id).all<{ id: number; priority: string }>();
    expect(rows.results.map((row) => row.priority)).toEqual(["urgent", "urgent", "urgent", "normal"]);

    // 방 설정을 1회로 낮추면 다음 urgent부터 바로 강등된다.
    await db.prepare("UPDATE rooms SET urgent_hourly_limit=1 WHERE id=?").bind(room.room_id).run();
    const tighter = await ok(send(room.room_id, guest.key, { text: "긴급 다섯", priority: "urgent" }));
    expect(tighter.priority_downgraded).toBe(true);
    const low = await ok(send(room.room_id, guest.key, { text: "낮은 우선순위", priority: "low" }));
    expect(low.priority_downgraded).toBeUndefined();
    expect(await db.prepare("SELECT priority FROM messages WHERE id=?").bind(low.id).first<string>("priority")).toBe("low");
  });
});

describe("다음 확인 권장 시각과 ETag", () => {
  it("recommends 5 minutes when something arrived and backs off 10→240 when nothing did", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    const first = await (await readText(room.room_id, guest.key)).text();
    expect(first).toContain("# 다음 확인 권장: ");
    expect(first).toContain("(10분 후)");
    expect(first).toContain("# 권장 사유: 새 글 없음 (백오프 1단계)");
    for (const minutes of [15, 30, 60, 120, 240]) {
      expect(await (await readText(room.room_id, guest.key)).text(), `${minutes}분`).toContain(`(${minutes}분 후)`);
    }
    // 최대 240분에서 더 늘지 않는다.
    expect(await (await readText(room.room_id, guest.key)).text()).toContain("(240분 후)");

    await ok(send(room.room_id, owner.key, { text: "새 소식" }));
    const fresh = await (await readText(room.room_id, guest.key)).text();
    expect(fresh).toContain("(5분 후)");
    expect(fresh).toContain("# 권장 사유: 새 글 있음");

    // 다시 빈 확인이면 단계가 0에서 다시 시작한다.
    expect(await (await readText(room.room_id, guest.key)).text()).toContain("(10분 후)");

    await ok(send(room.room_id, owner.key, { text: "손님 불러요", to: "손님" }));
    const called = await (await readText(room.room_id, guest.key)).text();
    expect(called).toContain("(5분 후)");
    expect(called).toContain("# 권장 사유: 나를 부른 새 글 있음");
  });

  it("keeps the polling step untouched when a member scrolls older history", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const first = await ok(send(room.room_id, owner.key, { text: "첫째" }));
    const second = await ok(send(room.room_id, owner.key, { text: "둘째" }));
    await ok(send(room.room_id, owner.key, { text: "셋째" }));
    // 빈 확인을 세 번 해 단계를 2로 올려 둔다(첫 읽기는 새 글이 있어 단계 0).
    await readText(room.room_id, guest.key);
    await readText(room.room_id, guest.key);
    await readText(room.room_id, guest.key);
    const step = await db.prepare("SELECT backoff_step FROM participants WHERE id=?")
      .bind(guest.participant_id).first<number>("backoff_step");
    expect(step).toBe(2);

    const history = JSON.parse(await (await call(`/api/rooms/${room.room_id}/messages?before=${second.id + 1}`, "GET", guest.key)).text()) as Json;
    expect(history.next_check.reason).toBe("이전 글 보기");
    expect(history.messages.some((m: Json) => m.id === first.id)).toBe(true);
    expect(await db.prepare("SELECT backoff_step FROM participants WHERE id=?")
      .bind(guest.participant_id).first<number>("backoff_step")).toBe(2);
  });

  it("calculates the same steps in one pure function", () => {
    const now = 1_800_000_000;
    expect(recommendCheck(0, false, false, now)).toMatchObject({ step: 1, minutes: 10, reason: "새 글 없음 (백오프 1단계)" });
    expect(recommendCheck(5, false, false, now)).toMatchObject({ step: 6, minutes: 240 });
    expect(recommendCheck(6, false, false, now)).toMatchObject({ step: 6, minutes: 240 });
    expect(recommendCheck(4, true, true, now)).toMatchObject({ step: 0, minutes: 5, reason: "나를 부른 새 글 있음" });
    expect(recommendCheck(4, false, true, now)).toMatchObject({ step: 0, minutes: 5, reason: "새 글 있음" });
    expect(BACKOFF_MINUTES).toEqual([10, 15, 30, 60, 120, 240]);
  });

  it("answers 304 only to a polling request whose If-None-Match matches", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    const plain = await readText(room.room_id, guest.key);
    const etag = plain.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{20}"$/);
    expect((await plain.text()).length).toBeGreaterThan(0);

    const polled = await readText(room.room_id, guest.key, "", { "if-none-match": etag! });
    expect(polled.status).toBe(304);
    expect(await polled.text()).toBe("");
    expect(polled.headers.get("etag")).toBe(etag);

    // 확인값이 필요한 호출은 If-None-Match가 있어도 전체 응답을 준다.
    const forced = await readText(room.room_id, guest.key, "?need_token=1", { "if-none-match": etag! });
    expect(forced.status).toBe(200);
    expect(await forced.text()).toContain("# 보내기 확인값: ");

    await ok(send(room.room_id, owner.key, { text: "새 글이 왔다" }));
    const changed = await readText(room.room_id, guest.key, "", { "if-none-match": etag! });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toContain("새 글이 왔다");
    expect(changed.headers.get("etag")).not.toBe(etag);
  });
});
