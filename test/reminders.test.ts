// 미응답 재알림: 30분 넘게 답이 없는 호출만 다시 알리고, 3번에서 멈춘다.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { REMIND_MAX, remindPending } from "../src/reminders";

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

function call(path: string, method = "GET", key?: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key?.startsWith("amk_")) headers["x-mailbox-key"] = key;
  else if (key) headers.authorization = "Bearer " + key;
  return worker.fetch(new Request("http://127.0.0.1" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), local);
}
async function ok(response: Promise<Response>): Promise<Json> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json<Json>();
}

let hookCalls: { url: string; body: Json }[] = [];
beforeEach(async () => {
  await db.batch(["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"]
    .map((sql) => db.prepare(sql)));
  await db.prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),20,unixepoch()+300)")
    .bind(await sha256hex(invite)).run();
  hookCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      return Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken });
    }
    hookCalls.push({ url, body: JSON.parse(String(options?.body ?? "{}")) });
    return new Response("ok");
  }));
});
afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

it("re-notifies an unanswered call and stops after the reminder cap", async () => {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name: "지휘실" }));
  const hook = "https://example.com/assistant-hook";
  const mate = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
    { kind: "assistant", delivery: "header", name: "뮤즈", ai_type: "muse", webhook_url: hook }));
  const callPath = `/api/rooms/${room.room_id}/messages`;

  // 재알림 훅(공간 설정)도 함께 건다.
  await ok(call("/api/me", "PATCH", owner.key, { escalation_url: "https://example.com/space-hook" }));

  const asked = await ok(call(callPath, "POST", owner.key, { text: "@뮤즈 지금 상태 알려 줘" }));
  hookCalls = [];
  const now = Math.floor(Date.now() / 1000);
  // 아직 30분이 지나지 않았으면 재알림하지 않는다.
  expect(await remindPending(local, now)).toBe(0);
  expect(hookCalls).toHaveLength(0);

  // 30분이 지난 것으로 보고 재알림한다.
  const later = now + 31 * 60;
  expect(await remindPending(local, later)).toBe(1);
  const reminder = hookCalls.find((hook) => hook.body.event === "mailbox_reminder");
  expect(reminder?.url).toBe(hook);
  expect(reminder?.body).toMatchObject({ message_id: asked.id, participant: "뮤즈" });
  expect(reminder?.body.text).toContain("지금 상태");
  const escalation = hookCalls.find((hook) => hook.body.event === "mailbox_pending");
  expect(escalation?.url).toBe("https://example.com/space-hook");
  expect(escalation?.body.pending).toHaveLength(1);

  // 상한까지 차례로 다시 알리고, 그 뒤로는 조용하다.
  expect(await remindPending(local, later + 31 * 60)).toBe(1);
  expect(await remindPending(local, later + 62 * 60)).toBe(1);
  hookCalls = [];
  expect(await remindPending(local, later + 93 * 60)).toBe(0);
  expect(hookCalls).toHaveLength(0);
  expect(await db.prepare("SELECT remind_count AS n FROM question_targets WHERE question_id=? AND participant_id=?")
    .bind(asked.id, mate.participant_id).first("n")).toBe(REMIND_MAX);
});

it("stops re-notifying once the call is answered", async () => {
  const owner = await ok(call("/api/spaces", "POST", undefined, { invite, turnstile: testToken }));
  const room = await ok(call("/api/rooms", "POST", owner.key, { name: "지휘실" }));
  const mate = await ok(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key,
    { kind: "assistant", delivery: "header", name: "뮤즈", ai_type: "muse",
      webhook_url: "https://example.com/assistant-hook" }));
  const callPath = `/api/rooms/${room.room_id}/messages`;
  const asked = await ok(call(callPath, "POST", owner.key, { text: "@뮤즈 확인해 줘" }));
  await ok(call(callPath, "POST", mate.key, { reply_to: asked.id, text: "확인했습니다" }));
  hookCalls = [];
  expect(await remindPending(local, Math.floor(Date.now() / 1000) + 3600)).toBe(0);
  expect(hookCalls).toHaveLength(0);
});
