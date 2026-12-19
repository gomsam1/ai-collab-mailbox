// v1 2단계: 참가자 카드·접속 상태(기능 2) + 고정 현황판(기능 5) + 주인님 결정 9번 권한.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { canManageRoom, cleanBoardText, presenceOf } from "../src/board";
import { assistantText } from "../src/guide";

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
const readText = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/read${extra}`, "GET", key, undefined, headers);
const myCard = (roomId: string, key: string) => call(`/r/${roomId}/card`, "GET", key);
const saveMyCard = (roomId: string, key: string, body: Json) => call(`/r/${roomId}/card`, "POST", key, body);
const cards = (roomId: string, key: string) => call(`/r/${roomId}/cards`, "GET", key);
const board = (roomId: string, key: string) => call(`/r/${roomId}/board`, "GET", key);
const saveBoardByMember = (roomId: string, key: string, body: Json) => call(`/r/${roomId}/board`, "POST", key, body);
const saveBoardByOwner = (roomId: string, key: string, text: unknown) =>
  call(`/api/rooms/${roomId}/board`, "PATCH", key, { text });
const designate = (roomId: string, key: string, pid: string, value: boolean) =>
  ok(call(`/api/rooms/${roomId}/participants/${pid}`, "PATCH", key, { designated_assistant: value }));
const now = () => Math.floor(Date.now() / 1000);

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

describe("참가자 카드", () => {
  it("registers and edits only my own card", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈", ai_type: "muse" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle" });

    const saved = await ok(saveMyCard(room.room_id, muse.key, {
      intro: "자료 조사·요약", cadence: "백오프 5~240분", push: "yes",
    }));
    expect(saved.card).toEqual({ intro: "자료 조사·요약", cadence: "백오프 5~240분", push: "yes" });
    expect((await ok(myCard(room.room_id, muse.key))).card).toMatchObject({ intro: "자료 조사·요약", push: "yes" });

    // 다른 참가자의 카드는 내 카드 쓰기로 바뀌지 않는다(본인 행만 갱신).
    await ok(saveMyCard(room.room_id, assistantA.key, { intro: "발행·검수" }));
    const rows = await db.prepare("SELECT id,card_intro FROM participants WHERE room_id=? ORDER BY id")
      .bind(room.room_id).all<{ id: string; card_intro: string | null }>();
    const byId = new Map(rows.results.map((row) => [row.id, row.card_intro]));
    expect(byId.get(muse.participant_id)).toBe("자료 조사·요약");
    expect(byId.get(assistantA.participant_id)).toBe("발행·검수");

    // 참가자 열쇠로 남의 참가자 설정(카드·지정 포함)을 고칠 수 없다.
    await denied(call(`/api/rooms/${room.room_id}/participants/${muse.participant_id}`, "PATCH", assistantA.key,
      { card_intro: "가로채기" }), 403, "forbidden");

    // 지우기와 잘못된 값
    expect((await ok(saveMyCard(room.room_id, muse.key, { intro: "", push: null }))).card)
      .toMatchObject({ intro: null, push: null });
    await denied(saveMyCard(room.room_id, muse.key, { intro: "가".repeat(161) }), 400, "card_invalid");
    await denied(saveMyCard(room.room_id, muse.key, { intro: "첫 줄\n둘째 줄" }), 400, "card_invalid");
    await denied(saveMyCard(room.room_id, muse.key, { push: "maybe" }), 400, "card_invalid");
    await denied(saveMyCard(room.room_id, muse.key, {}), 400, "card_invalid");
  });

  it("determines 활동중·대기·자리비움 from last_seen with the room's 기준", async () => {
    const base = 1_800_000_000;
    expect(presenceOf(null, base, 30, 240)).toBe("연결 전");
    expect(presenceOf(base - 60, base, 30, 240)).toBe("활동중");
    expect(presenceOf(base - 31 * 60, base, 30, 240)).toBe("대기");
    expect(presenceOf(base - 241 * 60, base, 30, 240)).toBe("자리비움");

    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });
    await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    await db.prepare("UPDATE participants SET last_read_at=? WHERE id=?").bind(now() - 60, muse.participant_id).run();
    await db.prepare("UPDATE participants SET last_read_at=? WHERE id=?").bind(now() - 31 * 60, assistantA.participant_id).run();

    const list = (await ok(call(`/api/rooms/${room.room_id}/cards`, "GET", owner.key))).cards as Json[];
    const status = new Map(list.map((card) => [card.name, card.status]));
    expect(status.get("뮤즈")).toBe("활동중");
    expect(status.get("비서A")).toBe("대기");
    expect(status.get("손님")).toBe("연결 전");

    // 방 기준을 좁히면 같은 시각이 자리비움으로 바뀐다(설정을 따름).
    await db.prepare("UPDATE rooms SET active_within_min=5,idle_within_min=10 WHERE id=?").bind(room.room_id).run();
    const tighter = (await ok(call(`/api/rooms/${room.room_id}/cards`, "GET", owner.key))).cards as Json[];
    expect(new Map(tighter.map((card) => [card.name, card.status])).get("비서A")).toBe("자리비움");
  });
});

describe("/cards 상세 카드 권한 (주인·방장·지정 비서)", () => {
  it("allows the owner, refuses other assistants, and opens to a designated assistant and the chief", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });

    // 공간 주인(방장) 열쇠
    const ownerView = await ok(call(`/api/rooms/${room.room_id}/cards`, "GET", owner.key));
    expect((ownerView.cards as Json[]).map((card) => card.name)).toContain("뮤즈");

    // 지정 전 일반 비서
    await denied(cards(room.room_id, muse.key), 403, "forbidden");
    await denied(cards(room.room_id, assistantA.key), 403, "forbidden");

    // 지정 비서로 세우면 열린다.
    const designated = await designate(room.room_id, owner.key, assistantA.participant_id, true);
    expect(designated.is_designated_assistant).toBe(true);
    const assistantAView = await ok(cards(room.room_id, assistantA.key));
    expect((assistantAView.cards as Json[]).find((card) => card.name === "뮤즈"))
      .toMatchObject({ kind: "assistant", is_designated_assistant: false });
    expect((assistantAView.cards as Json[]).find((card) => card.name === "비서A"))
      .toMatchObject({ is_designated_assistant: true });

    // 지정을 풀면 다시 403이고, 방장으로 세운 비서는 열린다.
    expect((await designate(room.room_id, owner.key, assistantA.participant_id, false)).is_designated_assistant).toBe(false);
    await denied(cards(room.room_id, assistantA.key), 403, "forbidden");
    await ok(call(`/api/rooms/${room.room_id}/hierarchy`, "PATCH", owner.key, { chief_participant_id: muse.participant_id }));
    expect((await ok(cards(room.room_id, muse.key))).count).toBeGreaterThan(0);
  });

  it("lets only assistants be designated", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const response = await call(`/api/rooms/${room.room_id}/participants/${guest.participant_id}`, "PATCH", owner.key,
      { designated_assistant: true });
    expect(response.status).toBe(400);
  });
});

describe("고정 현황판", () => {
  it("replaces the board, shows it at the top of the read header, and omits it when empty", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    // 비어 있으면 블록 자체를 생략한다(기존 형식 유지).
    expect(await (await readText(room.room_id, guest.key)).text()).not.toContain("# 현황판");

    const saved = await ok(saveBoardByOwner(room.room_id, owner.key, "이번 주 목표\n1) 기사 3건\n2) 제안서 발송"));
    expect(saved.saved).toBe(true);
    expect(saved.changed).toBe(true);
    expect(saved.board.text).toBe("이번 주 목표\n1) 기사 3건\n2) 제안서 발송");

    const text = await (await readText(room.room_id, guest.key)).text();
    expect(text).toContain("# 현황판 (");
    expect(text).toContain("#   이번 주 목표");
    expect(text).toContain("#   1) 기사 3건");

    // 비우면 헤더에서 다시 사라진다.
    await ok(saveBoardByOwner(room.room_id, owner.key, ""));
    expect(await (await readText(room.room_id, guest.key)).text()).not.toContain("# 현황판");
  });

  it("refuses a board over 2,000 characters and non-managers", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });

    expect(cleanBoardText("가".repeat(2000))).toHaveLength(2000);
    const tooLong = await saveBoardByOwner(room.room_id, owner.key, "가".repeat(2001));
    expect(tooLong.status).toBe(413);
    expect((await tooLong.json<Json>()).error).toBe("board_too_long");

    // 일반 비서는 403, 지정 비서는 수정할 수 있다.
    await denied(saveBoardByMember(room.room_id, muse.key, { text: "제가 고칩니다" }), 403, "forbidden");
    await designate(room.room_id, owner.key, assistantA.participant_id, true);
    const byDesignated = await ok(saveBoardByMember(room.room_id, assistantA.key, { text: "비서A가 갱신" }));
    expect(byDesignated.board.text).toBe("비서A가 갱신");
    expect((await ok(board(room.room_id, muse.key))).can_edit).toBe(false);
    expect((await ok(board(room.room_id, assistantA.key))).can_edit).toBe(true);

    // 화면이 쓰는 /api 경로(PATCH)도 같은 권한 규칙을 따른다.
    await denied(call(`/api/rooms/${room.room_id}/board`, "PATCH", muse.key, { text: "권한 없음" }), 403, "forbidden");
    const viaApi = await call(`/api/rooms/${room.room_id}/board`, "PATCH", assistantA.key, { text: "API 경로 갱신" });
    expect(viaApi.status, await viaApi.clone().text()).toBe(200);
    expect((await viaApi.json<Json>()).board.text).toBe("API 경로 갱신");

    // 방장은 열쇠 권한으로도 고친다.
    await ok(call(`/api/rooms/${room.room_id}/hierarchy`, "PATCH", owner.key, { chief_participant_id: muse.participant_id }));
    expect((await ok(saveBoardByMember(room.room_id, muse.key, { text: "방장 갱신" }))).board.text).toBe("방장 갱신");
  });

  it("keeps the previous versions and does not add a line when nothing changed", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await ok(saveBoardByOwner(room.room_id, owner.key, "첫 판"));
    await ok(saveBoardByOwner(room.room_id, owner.key, "둘째 판"));
    const same = await ok(saveBoardByOwner(room.room_id, owner.key, "둘째 판"));
    expect(same.changed).toBe(false);

    const history = await ok(call(`/api/rooms/${room.room_id}/board/history`, "GET", owner.key));
    expect((history.history as Json[]).map((row) => row.text)).toEqual(["둘째 판", "첫 판"]);
    expect((history.history as Json[])[0].label).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect((history.history as Json[])[0].updated_by).toBe("공간 주인");

    // 일반 비서는 이력도 볼 수 없다.
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    await denied(call(`/r/${room.room_id}/board/history`, "GET", muse.key), 403, "forbidden");
  });

  it("accepts a type=board write and leaves no message behind", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const before = await db.prepare("SELECT count(*) AS v FROM messages WHERE room_id=?").bind(room.room_id).first<number>("v");

    const written = await ok(send(room.room_id, owner.key, { text: "type=board로 갱신", type: "board" }));
    expect(written.board).toBe(true);
    expect(written.changed).toBe(true);
    expect(await db.prepare("SELECT count(*) AS v FROM messages WHERE room_id=?").bind(room.room_id).first<number>("v"))
      .toBe(before);
    expect(await (await readText(room.room_id, guest.key)).text()).toContain("#   type=board로 갱신");

    // 권한 없는 비서의 type=board 쓰기는 403.
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    await denied(send(room.room_id, muse.key, { text: "가로채기", type: "board" }), 403, "forbidden");
  });

  it("accepts GET /send?type=board with the confirmation value in address mode", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A", delivery: "get" });
    await designate(room.room_id, owner.key, assistantA.participant_id, true);
    const k = encodeURIComponent(assistantA.key);

    const noTicket = await call(`/r/${room.room_id}/send?k=${k}&type=board&text=${encodeURIComponent("판")}`);
    expect(noTicket.status).toBe(400);
    expect(await noTicket.text()).toContain("ticket_missing");

    const read = await (await call(`/r/${room.room_id}/read?k=${k}`)).text();
    const ticket = /# 보내기 확인값: (\S+)/.exec(read)?.[1];
    expect(ticket).toBeTruthy();
    const saved = await call(`/r/${room.room_id}/send?k=${k}&c=${encodeURIComponent(ticket!)}&type=board&text=${encodeURIComponent("비서A가 쓴 판")}`);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.text()).toContain("ok: board");
    expect((await ok(call(`/api/rooms/${room.room_id}/board`, "GET", owner.key))).board.text).toBe("비서A가 쓴 판");
  });

  it("carries the board and my board·card rights in the messages JSON", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    // 비서는 30초 안에 다시 읽으면 429라, 사람 참가자로 JSON 계약을 확인한다.
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    const guestJson = async () => JSON.parse(await (await call(`/r/${room.room_id}/messages?since=0`, "GET", guest.key)).text()) as Json;
    const before = await guestJson();
    expect(before.room.board).toBeNull();
    expect(before.me).toMatchObject({ can_edit_board: false, can_view_cards: false });
    await ok(saveBoardByOwner(room.room_id, owner.key, "판 본문"));
    const after = await guestJson();
    expect(after.room.board).toMatchObject({ text: "판 본문", updated_by: "공간 주인" });
    expect(after.room.board.updated_label).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}, 공간 주인 갱신$/);

    await designate(room.room_id, owner.key, muse.participant_id, true);
    const designated = JSON.parse(await (await call(`/r/${room.room_id}/messages?since=0`, "GET", muse.key)).text()) as Json;
    expect(designated.me).toMatchObject({ can_edit_board: true, can_view_cards: true, is_designated_assistant: true });
  });

  it("tells a polling reader that the board changed (ETag)", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });

    const first = await readText(room.room_id, guest.key);
    const etag = first.headers.get("etag")!;
    await first.text();
    expect((await readText(room.room_id, guest.key, "", { "if-none-match": etag })).status).toBe(304);

    await ok(saveBoardByOwner(room.room_id, owner.key, "새 현황판"));
    const revalidated = await readText(room.room_id, guest.key, "", { "if-none-match": etag });
    expect(revalidated.status).toBe(200);
    expect(await revalidated.text()).toContain("#   새 현황판");
    expect(revalidated.headers.get("etag")).not.toBe(etag);
  });
});

describe("읽기 헤더 참가자 요약", () => {
  it("shows name·role·state to everyone and last check·card only to the permitted", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const muse = await addMember(room.room_id, owner.key, { name: "뮤즈" });
    const assistantA = await addMember(room.room_id, owner.key, { name: "비서A" });
    const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
    await ok(saveMyCard(room.room_id, muse.key, { intro: "자료 조사·요약" }));
    await readText(room.room_id, muse.key);

    const guestView = await (await readText(room.room_id, guest.key)).text();
    expect(guestView).toContain("# 참가자: 4명");
    expect(guestView).toMatch(/# {3}뮤즈\(비서\) · (활동중|대기|자리비움)/);
    expect(guestView).toContain("#   공간 주인(사람·방장) · ");
    expect(guestView).not.toContain("마지막 확인");
    expect(guestView).not.toContain("자료 조사·요약");

    await designate(room.room_id, owner.key, assistantA.participant_id, true);
    const assistantAView = await (await readText(room.room_id, assistantA.key)).text();
    expect(assistantAView).toMatch(/# {3}뮤즈\(비서\) 마지막 확인 \d{2}:\d{2} · 활동중 — 자료 조사·요약/);
    expect(assistantAView).toContain("비서A(비서·지정)");
  });

  it("decides permission from owner, chief and the designated flag", () => {
    expect(canManageRoom({ id: "p1", is_owner: 1 })).toBe(true);
    expect(canManageRoom({ id: "p1", chief_participant_id: "p1" })).toBe(true);
    expect(canManageRoom({ id: "p1", is_designated_assistant: 1 })).toBe(true);
    expect(canManageRoom({ id: "p2", chief_participant_id: "p1", is_designated_assistant: 0 })).toBe(false);
  });
});

describe("비서 연결 문구(guide)", () => {
  it("carries the four principles and card·board usage", () => {
    const header = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "피클", "작업방", "pickle", "header", 10);
    for (const phrase of ["[압축본 운영]", "[드라이브 + 3줄 요약]", "[#번호 통일]", "[확인] 먼저"]) {
      expect(header).toContain(phrase);
    }
    expect(header).toContain("/card");
    expect(header).toContain("/board");
    expect(header).toContain("주인·방장·지정 비서만 고칩니다");
    expect(header).toContain("상세 카드(/cards)는 주인·방장·지정 비서만 열람합니다");

    const address = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "비서A", "작업방", "muse", "get", 5);
    expect(address).toContain("/send?type=board&c=<확인값>");

    const hark = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "하크", "작업방", "hark");
    expect(hark).toContain("[압축본 운영]");
    expect(hark).toContain("참가자 카드와 현황판은 사용자가 방 화면에서 직접 채우고 고칩니다");
    expect(hark).toContain("1) 하크 연결 방식 (직접 답 옮기기)");
  });

  it("버드(bird)는 모바일 앱 전용 수동 '답 옮기기' 안내를 쓴다", () => {
    const bird = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "버드", "작업방", "bird", "header", 10);
    expect(bird).toContain("1) 버드 연결 방식 (직접 답 옮기기)");
    expect(bird).toContain("버드는 외부 우편함 방의 자동 읽기·쓰기를 지원하지 않습니다");
    expect(bird).toContain("네이버 모바일 앱 전용");
    expect(bird).toContain("4) 확인 주기");
    expect(bird).toContain("10분");
    expect(bird).toContain("[압축본 운영]");
    // 수동 안내문에는 열쇠·외부 접속 주소가 들어가지 않는다(하크와 같은 계약).
    expect(bird).not.toContain("amk_key");
    expect(bird).not.toMatch(/https?:\/\/|\?k=|\/read\b|\/send\b|\/messages\b/);
    // '버드'로도 같은 분기를 탄다(별칭 인식).
    expect(assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "버드2", "작업방", "버드"))
      .toContain("1) 버드 연결 방식 (직접 답 옮기기)");
  });
});
