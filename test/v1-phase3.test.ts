// v1 3단계(기능 4: 작업 맡기 표시 — A2A 작업 수명주기).
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { assistantText } from "../src/guide";
import { taskBadgeLabel, taskHeaderLines, taskTitle, taskView } from "../src/tasks";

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

const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const newRoom = (key: string) => ok(call("/api/rooms", "POST", key, { name: "작업방" }));
const addMember = (roomId: string, key: string, body: Json) =>
  ok(call(`/api/rooms/${roomId}/participants`, "POST", key, { kind: "assistant", delivery: "header", ...body }));
const send = (roomId: string, key: string, body: Json) => call(`/api/rooms/${roomId}/messages`, "POST", key, body);
const readText = (roomId: string, key: string, extra = "", headers: Record<string, string> = {}) =>
  call(`/r/${roomId}/read${extra}`, "GET", key, undefined, headers);
const readJson = (roomId: string, key: string, extra = "?since=0") => call(`/r/${roomId}/messages${extra}`, "GET", key);
const claim = (roomId: string, key: string, task: number) => call(`/api/rooms/${roomId}/messages`, "POST", key, { type: "claim", task });
const taskAction = (roomId: string, key: string, task: number, action: string, body: Json = {}) =>
  call(`/api/rooms/${roomId}/tasks/${task}/${action}`, "POST", key, body);
const taskList = (roomId: string, key: string) => call(`/api/rooms/${roomId}/tasks`, "GET", key);
const now = () => Math.floor(Date.now() / 1000);

async function fixture() {
  const owner = await ok(signup());
  const room = await newRoom(owner.key);
  const muse = await addMember(room.room_id, owner.key, { name: "뮤즈", ai_type: "muse" });
  const assistantA = await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle" });
  const guest = await addMember(room.room_id, owner.key, { name: "손님", kind: "human" });
  return { owner, room, muse, assistantA, guest };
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
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) =>
    Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("작업 생성과 헤더 표시", () => {
  it("registers a type=task post, shows 접수, and keeps one task per post", async () => {
    const { owner, room, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, {
      text: "우편함 기능 추가\n둘째 줄은 제목에 쓰지 않는다", type: "task", deadline: "2026-12-13T18:00",
    }));

    const text = await (await readText(room.room_id, guest.key)).text();
    expect(text).toContain("# 진행 중 작업: 1건");
    expect(text).toContain(`#   #${sent.id} 우편함 기능 추가 (담당: 없음 · 접수 · 기한 12-13 18:00)`);

    const rows = await db.prepare("SELECT count(*) AS n FROM room_tasks WHERE room_id=?").bind(room.room_id).first<number>("n");
    expect(rows).toBe(1);

    const json = JSON.parse(await (await readJson(room.room_id, guest.key)).text()) as Json;
    expect(json.room.tasks).toHaveLength(1);
    expect(json.room.tasks[0]).toMatchObject({
      id: sent.id, status: "received", status_label: "접수", assignee_name: null, lease_hours: 2,
      lease_expired: false, can_take: true, title: "우편함 기능 추가",
    });
    expect(json.messages.find((m: Json) => m.id === sent.id).task)
      .toMatchObject({ id: sent.id, status: "received", status_label: "접수", can_take: true });

    // 진행 중 작업이 없어지면 블록 자체를 생략한다(기존 헤더 형식 유지).
    await taskAction(room.room_id, owner.key, sent.id, "cancel");
    expect(await (await readText(room.room_id, guest.key)).text()).not.toContain("# 진행 중 작업");
  });
});

describe("작업 맡기·풀기·중복 맡기", () => {
  it("tells a polling reader that the task state changed (ETag)", async () => {
    const { owner, room, muse, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "ETag 작업", type: "task" }));
    await (await readText(room.room_id, guest.key)).text();
    // 빈 확인(새 글 없음)이 된 뒤의 ETag로 폴링을 흉내 낸다.
    const steady = await readText(room.room_id, guest.key);
    const etag = steady.headers.get("etag")!;
    await steady.text();
    expect((await readText(room.room_id, guest.key, "", { "if-none-match": etag })).status).toBe(304);

    await ok(claim(room.room_id, muse.key, sent.id));
    const revalidated = await readText(room.room_id, guest.key, "", { "if-none-match": etag });
    expect(revalidated.status).toBe(200);
    expect(await revalidated.text()).toContain("(담당: 뮤즈 · 맡음");
    expect(revalidated.headers.get("etag")).not.toBe(etag);
  });

  it("refuses a second claim with 409 and tells who holds it, and lets another take it after release", async () => {
    const { owner, room, muse, assistantA } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "기사 3건 정리", type: "task" }));

    const claimed = await ok(claim(room.room_id, muse.key, sent.id));
    expect(claimed.task).toMatchObject({ id: sent.id, status: "claimed", assignee_name: "뮤즈", is_mine: true });

    const second = await claim(room.room_id, assistantA.key, sent.id);
    expect(second.status).toBe(409);
    expect(await second.json<Json>()).toMatchObject({
      error: "task_taken", message_id: sent.id, status: "claimed", status_label: "맡음", assignee: "뮤즈",
    });

    // 담당자가 풀면 다른 비서가 맡을 수 있다.
    const released = await ok(taskAction(room.room_id, muse.key, sent.id, "release"));
    expect(released.task).toMatchObject({ status: "received", assignee_name: null, can_take: true });
    const assistantAClaim = await ok(taskAction(room.room_id, assistantA.key, sent.id, "claim"));
    expect(assistantAClaim.task).toMatchObject({ status: "claimed", assignee_name: "비서A" });

    // 다른 비서의 작업은 함부로 풀 수 없다(담당자·관리자가 아님).
    await denied(taskAction(room.room_id, muse.key, sent.id, "release"), 409, "task_taken");
    // 방장이라도 살아 있는 남의 작업은 빼앗지 않는다(맡기는 409, 완료·취소는 가능).
    await denied(taskAction(room.room_id, owner.key, sent.id, "claim"), 409, "task_taken");
    expect((await ok(taskList(room.room_id, owner.key))).tasks[0]).toMatchObject({ assignee_name: "비서A" });
    // 없는 작업·잘못된 번호
    await denied(taskAction(room.room_id, assistantA.key, 999_999, "claim"), 404, "task_not_found");
    await denied(call(`/api/rooms/${room.room_id}/messages`, "POST", assistantA.key, { type: "claim", task: "abc" }), 400, "task_invalid");
  });

  it("accepts the address(GET) way with the confirmation value once", async () => {
    const { owner, room, assistantA } = await fixture();
    const getDori = await addMember(room.room_id, owner.key, { name: "게터", delivery: "get" });
    void assistantA;
    const sent = await ok(send(room.room_id, owner.key, { text: "제안서 발송", type: "task" }));
    const k = encodeURIComponent(getDori.key);

    const missing = await call(`/r/${room.room_id}/send?k=${k}&type=claim&task=${sent.id}`);
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("ticket_missing");

    const read = await (await call(`/r/${room.room_id}/read?k=${k}`)).text();
    const ticket = /# 보내기 확인값: (\S+)/.exec(read)?.[1];
    expect(ticket).toBeTruthy();
    const done = await call(`/r/${room.room_id}/send?k=${k}&c=${encodeURIComponent(ticket!)}&type=claim&task=${sent.id}`);
    expect(done.status, await done.clone().text()).toBe(200);
    const body = await done.text();
    expect(body).toContain("ok: claim");
    expect(body).toContain("status_label: 맡음");
    expect((await ok(taskList(room.room_id, owner.key))).tasks[0]).toMatchObject({ assignee_name: "게터" });

    // 같은 확인값은 두 번 쓸 수 없다.
    const reused = await call(`/r/${room.room_id}/send?k=${k}&c=${encodeURIComponent(ticket!)}&type=release&task=${sent.id}`);
    expect(reused.status).toBe(409);
  });
});

describe("진전·완료 보고", () => {
  it("completes a task with type=result + task and drops it from the active list", async () => {
    const { owner, room, muse, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "강의앱 검수", type: "task", to: "뮤즈" }));
    await ok(claim(room.room_id, muse.key, sent.id));
    expect(await (await readText(room.room_id, guest.key)).text())
      .toContain(`(담당: 뮤즈 · 맡음`);

    const result = await ok(send(room.room_id, muse.key, { text: "검수 마쳤습니다", type: "result", task: sent.id }));
    expect(result.id).toBeGreaterThan(sent.id);

    const text = await (await readText(room.room_id, guest.key)).text();
    expect(text).not.toContain("# 진행 중 작업");
    const row = await db.prepare("SELECT status,closed_at FROM room_tasks WHERE message_id=? AND room_id=?")
      .bind(sent.id, room.room_id).first<{ status: string; closed_at: number | null }>();
    expect(row?.status).toBe("completed");
    expect(row?.closed_at).toBeGreaterThan(0);

    // 끝난 작업은 목록에 남지만 진행 중 목록에는 없고, 다시 완료 보고해도 글만 남고 상태는 그대로다.
    const listed = await ok(taskList(room.room_id, owner.key));
    expect(listed.tasks.find((t: Json) => t.id === sent.id)).toMatchObject({ status: "completed", closed: true });
    const again = await ok(send(room.room_id, muse.key, { text: "또 결과 보고", type: "result", reply_to: sent.id }));
    expect(again.id).toBeGreaterThan(0);
    expect(await db.prepare("SELECT status FROM room_tasks WHERE message_id=?").bind(sent.id).first<string>("status"))
      .toBe("completed");
    // 명령형(claim·complete 등)은 끝난 작업을 거절한다.
    await denied(call(`/api/rooms/${room.room_id}/messages`, "POST", muse.key, { type: "claim", task: sent.id }), 409, "task_closed");
  });

  it("treats reply_to, status markers and #번호 references as progress reports", async () => {
    const { owner, room, muse, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "자료 조사", type: "task" }));
    await ok(claim(room.room_id, muse.key, sent.id));

    await ok(send(room.room_id, muse.key, { text: "[수행중] 자료 3건 읽는 중", reply_to: sent.id }));
    const row = await db.prepare("SELECT status,assignee_name FROM room_tasks WHERE message_id=?").bind(sent.id)
      .first<{ status: string; assignee_name: string }>();
    expect(row).toMatchObject({ status: "in_progress", assignee_name: "뮤즈" });
    expect(await (await readText(room.room_id, guest.key)).text()).toContain("(담당: 뮤즈 · 진행중");

    // `[문의]`는 입력대기 — 주인 결정이 필요하다는 표시가 헤더에 붙는다.
    await ok(send(room.room_id, muse.key, { text: `[문의] #${sent.id} 범위를 어디까지 볼까요` }));
    expect(await (await readText(room.room_id, guest.key)).text())
      .toContain(`(담당: 뮤즈 · 입력대기 · 주인 결정 필요)`);

    // `[완료]` 표기 + #번호도 완료로 이어진다.
    await ok(send(room.room_id, muse.key, { text: `[완료] #${sent.id} 정리 끝` }));
    const final = await db.prepare("SELECT status FROM room_tasks WHERE message_id=?").bind(sent.id).first<string>("status");
    expect(final).toBe("completed");
  });

  it("does not hijack a task another assistant holds when a plain reply arrives", async () => {
    const { owner, room, muse, assistantA } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "발행 준비", type: "task" }));
    await ok(claim(room.room_id, muse.key, sent.id));
    await ok(send(room.room_id, assistantA.key, { text: "저도 볼게요", reply_to: sent.id }));
    const row = await db.prepare("SELECT status,assignee_name FROM room_tasks WHERE message_id=?").bind(sent.id)
      .first<{ status: string; assignee_name: string }>();
    expect(row).toMatchObject({ status: "claimed", assignee_name: "뮤즈" });
  });
});

describe("맡기 만료(임대) 표시와 인계", () => {
  it("marks 맡기 만료 가능 after task_lease_hours without progress and lets another assistant take it", async () => {
    const { owner, room, muse, assistantA, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "긴 작업", type: "task" }));
    await ok(claim(room.room_id, muse.key, sent.id));

    // 기본 임대는 2시간: 아직 만료가 아니다.
    let text = await (await readText(room.room_id, guest.key)).text();
    expect(text).not.toContain("맡기 만료 가능");

    // 3시간 전에 맡고 진전 보고가 없었던 것으로 만든다(자동 해제는 하지 않고 표시만 한다).
    await db.prepare("UPDATE room_tasks SET claimed_at=?,last_progress_at=?,updated_at=? WHERE message_id=?")
      .bind(now() - 3 * 3600, now() - 3 * 3600, now() - 3 * 3600, sent.id).run();

    text = await (await readText(room.room_id, guest.key)).text();
    expect(text).toContain(`# 진행 중 작업: 1건`);
    expect(text).toContain(`(담당: 뮤즈 · 맡음 · 맡기 만료 가능)`);
    const listed = await ok(taskList(room.room_id, owner.key));
    expect(listed.tasks[0]).toMatchObject({ lease_expired: true, can_take: true, assignee_name: "뮤즈" });

    // 표시만 하고 자동 해제는 하지 않는다.
    expect(await db.prepare("SELECT assignee_name FROM room_tasks WHERE message_id=?").bind(sent.id).first<string>("assignee_name"))
      .toBe("뮤즈");

    // 만료된 작업은 다른 비서가 가져갈 수 있다.
    const taken = await ok(taskAction(room.room_id, assistantA.key, sent.id, "claim"));
    expect(taken.task).toMatchObject({ status: "claimed", assignee_name: "비서A", lease_expired: false });

    // 방장이 임대 시간을 줄이면(1시간) 그 기준으로 판정한다.
    const shortened = await ok(call(`/api/rooms/${room.room_id}`, "PATCH", owner.key, { task_lease_hours: 1 }));
    expect(shortened.task_lease_hours).toBe(1);
    await db.prepare("UPDATE room_tasks SET claimed_at=?,last_progress_at=? WHERE message_id=?")
      .bind(now() - 2 * 3600, now() - 2 * 3600, sent.id).run();
    expect((await ok(taskList(room.room_id, owner.key))).tasks[0]).toMatchObject({ lease_expired: true });

    await denied(call(`/api/rooms/${room.room_id}`, "PATCH", owner.key, { task_lease_hours: 0 }), 400, "task_lease_invalid");
  });
});

describe("입력대기 노출과 권한", () => {
  it("shows waiting_input in the header and keeps cancel to the assignee or the room manager", async () => {
    const { owner, room, muse, assistantA, guest } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "예산 확인", type: "task" }));
    await ok(claim(room.room_id, muse.key, sent.id));
    await ok(taskAction(room.room_id, muse.key, sent.id, "waiting_input"));

    // 손님(사람)도 헤더에서 입력대기를 보고, 주인에게는 결정이 필요하다는 표시가 함께 간다.
    const text = await (await readText(room.room_id, guest.key)).text();
    expect(text).toContain("# 진행 중 작업: 1건");
    expect(text).toContain("입력대기 · 주인 결정 필요");

    const json = JSON.parse(await (await readJson(room.room_id, guest.key)).text()) as Json;
    expect(json.room.tasks[0]).toMatchObject({ status: "waiting_input", status_label: "입력대기", assignee_name: "뮤즈" });

    // 취소는 담당자·관리자만. 다른 비서는 409로 막힌다.
    await denied(taskAction(room.room_id, assistantA.key, sent.id, "cancel"), 409, "task_taken");
    // 방장(공간 주인)은 남의 작업도 완료·취소할 수 있다.
    expect((await ok(taskAction(room.room_id, owner.key, sent.id, "cancel"))).task).toMatchObject({ status: "canceled", closed: true });
    expect(await (await readText(room.room_id, guest.key)).text()).not.toContain("# 진행 중 작업");
  });

  it("keeps task writes off the read position and lists tasks for participants", async () => {
    const { owner, room, muse } = await fixture();
    const sent = await ok(send(room.room_id, owner.key, { text: "참가자 카드 정리", type: "task" }));
    const before = await db.prepare("SELECT last_read_id FROM participants WHERE id=?").bind(muse.participant_id)
      .first<number>("last_read_id");
    await ok(claim(room.room_id, muse.key, sent.id));
    const after = await db.prepare("SELECT last_read_id FROM participants WHERE id=?").bind(muse.participant_id)
      .first<number>("last_read_id");
    expect(after).toBe(before);

    const listed = await ok(call(`/r/${room.room_id}/tasks`, "GET", muse.key));
    expect(listed.lease_hours).toBe(2);
    expect(listed.tasks[0]).toMatchObject({ id: sent.id, status: "claimed", is_mine: true });
  });
});

describe("작업 표시 규칙(단위)", () => {
  it("builds titles, header lines and badges", () => {
    expect(taskTitle("  첫 줄  \n둘째 줄")).toBe("첫 줄");
    expect(taskTitle("가".repeat(80))).toHaveLength(60);
    const view = taskView({
      message_id: 28, status: "in_progress", assignee_name: "피클", claimed_at: 1_800_000_000,
      last_progress_at: 1_800_000_000, created_at: 1_799_000_000, updated_at: 1_800_000_000,
      body: "우편함 기능 추가", message_created_at: 1_799_000_000, deadline: "2026-12-13T18:00",
    }, 1_800_000_100, 2, { id: "p1" });
    expect(taskHeaderLines([view], 2)).toEqual([
      "# 진행 중 작업: 2건",
      "#   #28 우편함 기능 추가 (담당: 피클 · 진행중 · 기한 12-13 18:00)",
      "#   … 외 1건",
    ]);
    expect(taskBadgeLabel(view)).toBe("진행중·피클");
    expect(taskBadgeLabel({ ...view, lease_expired: true })).toBe("진행중·피클 · 만료 가능");
    // 끝난 작업은 헤더 구역에서 빠진다.
    expect(taskHeaderLines([{ ...view, status: "completed", closed: true }])).toEqual([]);
    // 제목·이름의 HTML 기호는 헤더에서 이스케이프된다.
    const risky = taskView({ ...{
      message_id: 3, status: "claimed", assignee_name: "<b>", claimed_at: 1, last_progress_at: 1,
      created_at: 1, updated_at: 1, body: "<script>", message_created_at: 1,
    } }, 2, 2);
    expect(taskHeaderLines([risky])[1]).toContain("&lt;script&gt;");
    expect(taskHeaderLines([risky])[1]).toContain("담당: &lt;b&gt;");
  });

  it("adds the claim·result usage lines to the connection text", () => {
    const header = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "피클", "작업방", "pickle", "header", 10);
    expect(header).toContain("\"type\":\"claim\",\"task\":<작업 글 번호>");
    expect(header).toContain("\"type\":\"result\",\"task\":<작업 글 번호>");
    expect(header).toContain("409");
    const address = assistantText("https://mailbox.example.test", "ROOM1", "amk_key", "비서A", "작업방", "muse", "get", 5);
    expect(address).toContain("/send?k=amk_key&c=<확인값>&type=claim&task=<작업 글 번호>");
    expect(address).toContain("type=result&task=");
  });
});
