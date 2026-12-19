// 커스텀 OpenAI 호환 API(Base URL) — 주소 검증(SSRF) · 저장 · 호출 · 기존 제공자 회귀.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { runAgentCalls } from "../src/agents";
import { chatCompletionsUrl, parseApiBaseUrl, safeChatCompletionsUrl } from "../src/api-endpoints";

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
  expect(r.status, await r.clone().text()).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}
const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const newRoom = (key: string) => ok(call("/api/rooms", "POST", key, { name: "지휘실" }));
const addMember = (roomId: string, key: string, body: Json) =>
  ok(call(`/api/rooms/${roomId}/participants`, "POST", key, { kind: "assistant", delivery: "header", ...body }));

function stubFetch(reply = "커스텀 쪽 답변입니다.") {
  const calls: { url: string; body: Json; headers: Record<string, string> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url.includes("challenges.cloudflare.com")) return Response.json({ success: true });
      calls.push({ url, body: JSON.parse(String(options?.body ?? "{}")), headers: (options?.headers ?? {}) as Record<string, string> });
      return Response.json({ choices: [{ message: { content: reply } }] });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
});

describe("커스텀 API 주소 검증", () => {
  it("끝 슬래시·/chat/completions·경로 없음을 표준 주소로 맞춘다", () => {
    expect(parseApiBaseUrl("https://api.groq.com/openai/v1")).toBe("https://api.groq.com/openai/v1");
    expect(parseApiBaseUrl("  https://api.groq.com/openai/v1/  ")).toBe("https://api.groq.com/openai/v1");
    expect(parseApiBaseUrl("https://api.groq.com/openai/v1/chat/completions")).toBe("https://api.groq.com/openai/v1");
    expect(parseApiBaseUrl("https://api.groq.com")).toBe("https://api.groq.com/v1");
    expect(parseApiBaseUrl("https://bridge.example.com/muse")).toBe("https://bridge.example.com/muse");
    expect(chatCompletionsUrl("https://api.groq.com/openai/v1")).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(safeChatCompletionsUrl("https://api.groq.com/openai/v1")).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(safeChatCompletionsUrl("nope")).toBe(null);
    expect(safeChatCompletionsUrl(null)).toBe(null);
  });

  it("공개 https 주소가 아니면 거절한다(사설·로컬·http·자격 증명)", () => {
    const blocked = [
      "http://api.groq.com/v1",
      "ftp://api.groq.com/v1",
      "https://localhost/v1",
      "https://localhost./v1",
      "https://api.localhost/v1",
      "https://mail.internal/v1",
      "https://127.0.0.1/v1",
      "https://127.10.20.30/v1",
      "https://10.0.0.5/v1",
      "https://192.168.0.10/v1",
      "https://172.16.4.4/v1",
      "https://172.31.255.1/v1",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/v1",
      "https://100.64.0.7/v1",
      "https://[::1]/v1",
      "https://[fd00::1]/v1",
      "https://[fe80::1]/v1",
      "https://2130706433/v1",
      "https://0x7f000001/v1",
      "https://user:pass@api.groq.com/v1",
      "https://api.groq.com/v1?key=1",
      "https://api.groq.com/v1#frag",
      "not-a-url",
      "",
    ];
    for (const value of blocked) {
      expect(() => parseApiBaseUrl(value), value).toThrow();
    }
    // 공개 IP 리터럴·다단 도메인은 허용한다.
    expect(parseApiBaseUrl("https://8.8.8.8/v1")).toBe("https://8.8.8.8/v1");
    expect(parseApiBaseUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1");
  });
});

describe("커스텀 OpenAI 호환 API 연결", () => {
  it("주소·모델·키를 저장하고 그 주소의 /chat/completions 로 답을 받는다", async () => {
    const calls = stubFetch("확인했습니다. 커스텀 엔드포인트 응답.");
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "커스텀봇",
      ai_type: "pickle",
      api_provider: "custom_openai",
      api_base_url: "https://api.groq.com/openai/v1/",
      api_model: "llama-3.3-70b-versatile",
      api_key: "gsk-custom-123456",
    });
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    const row = roster.participants.find((p: Json) => p.participant_id === agent.participant_id);
    expect(row.api_provider).toBe("openai");
    expect(row.api_base_url).toBe("https://api.groq.com/openai/v1");
    expect(row.api_model).toBe("llama-3.3-70b-versatile");
    expect(row.has_api_key).toBe(true);
    expect(JSON.stringify(roster)).not.toContain("gsk-custom-123456");

    const ctx = createExecutionContext();
    const ask = await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@커스텀봇 봐 줘" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(calls[0].headers.authorization).toBe("Bearer gsk-custom-123456");
    expect(calls[0].body.model).toBe("llama-3.3-70b-versatile");
    expect(calls[0].body.messages[1].content).toContain("@커스텀봇 봐 줘");

    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.messages.find((m: Json) => m.text === "확인했습니다. 커스텀 엔드포인트 응답.")).toMatchObject({
      participant_id: agent.participant_id, reply_to: ask.id,
    });
  });

  it("키 없는 커스텀 엔드포인트도 부르되 Authorization 헤더는 붙이지 않는다", async () => {
    const calls = stubFetch();
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "브리지",
      ai_type: "pickle",
      api_provider: "custom_openai",
      api_base_url: "https://bridge.example.com/muse",
      api_model: "muse-web",
    });
    const roster = await ok(call(`/api/rooms/${room.room_id}/participants`, "GET", owner.key));
    expect(roster.participants.find((p: Json) => p.participant_id === agent.participant_id).has_api_key).toBe(false);

    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@브리지 확인" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://bridge.example.com/muse/chat/completions");
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[0].body.model).toBe("muse-web");
  });

  it("저장 전에 공개 https 주소와 모델명을 확인한다", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const base = (extra: Json) => ({
      name: "커스텀봇", ai_type: "pickle", api_provider: "custom_openai",
      api_base_url: "https://api.groq.com/openai/v1", api_model: "llama-3.3-70b-versatile", ...extra,
    });
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, { kind: "assistant", ...base({ api_base_url: "http://api.groq.com/v1" }) }), 400, "invalid");
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, { kind: "assistant", ...base({ api_base_url: "https://192.168.0.5/v1" }) }), 400, "invalid");
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, { kind: "assistant", ...base({ api_base_url: "https://localhost:8787/v1" }) }), 400, "invalid");
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, { kind: "assistant", ...base({ api_model: "" }) }), 400, "invalid");
    // Gemini 에 커스텀 주소를 붙일 수 없다.
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, {
      kind: "assistant", name: "제미", ai_type: "gemini", api_provider: "gemini", api_base_url: "https://api.groq.com/openai/v1",
    }), 400, "invalid");
    // 사람 참가자에게는 API 설정을 줄 수 없다.
    await denied(call(`/api/rooms/${room.room_id}/participants`, "POST", owner.key, {
      kind: "human", name: "사람", api_base_url: "https://api.groq.com/openai/v1",
    }), 400, "invalid");
  });

  it("제공자를 바꾸면 커스텀 주소가 함께 지워진다", async () => {
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "커스텀봇", ai_type: "pickle", api_provider: "custom_openai",
      api_base_url: "https://api.groq.com/openai/v1", api_model: "llama-3.3-70b-versatile",
    });
    const patched = await ok(call(`/api/rooms/${room.room_id}/participants/${agent.participant_id}`, "PATCH", owner.key, {
      api_provider: "gemini",
    }));
    expect(patched.api_provider).toBe("gemini");
    expect(patched.api_base_url).toBe(null);
  });

  it("기존 OpenAI 비서는 예전 그대로 공식 주소로 부른다(회귀)", async () => {
    const calls = stubFetch("네.");
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    await addMember(room.room_id, owner.key, { name: "비서A", ai_type: "pickle", api_provider: "openai", api_key: "sk-plain-123456" });
    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@비서A 확인" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[0].headers.authorization).toBe("Bearer sk-plain-123456");
    expect(calls[0].body.model).toBe("gpt-4.1-mini");
  });

  it("저장된 주소가 사설 주소로 바뀌면 공식 주소로 새지 않고 조용히 넘어간다", async () => {
    const calls = stubFetch();
    const owner = await ok(signup());
    const room = await newRoom(owner.key);
    const agent = await addMember(room.room_id, owner.key, {
      name: "커스텀봇", ai_type: "pickle", api_provider: "custom_openai",
      api_base_url: "https://api.groq.com/openai/v1", api_model: "llama-3.3-70b-versatile", api_key: "gsk-custom-123456",
    });
    // 저장 경로를 우회한 값(예: 예전 데이터·직접 수정)도 호출 직전에 다시 검증한다.
    await db.prepare("UPDATE participants SET api_base_url=? WHERE id=?").bind("https://10.1.2.3/v1", agent.participant_id).run();
    const sealed = await db.prepare("SELECT api_key FROM participants WHERE id=?").bind(agent.participant_id).first<string>("api_key");
    const human = await db.prepare("SELECT id FROM participants WHERE room_id=? AND is_owner=1").bind(room.room_id).first<string>("id");
    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${room.room_id}/messages`, "POST", owner.key, { text: "@커스텀봇 확인" }, ctx));
    await waitOnExecutionContext(ctx);
    expect(calls).toHaveLength(0);
    const read = await ok(call(`/api/rooms/${room.room_id}/messages?since=0`, "GET", owner.key));
    expect(read.messages.filter((m: Json) => m.participant_id === agent.participant_id)).toEqual([]);
    expect(human).toBeTruthy();
    expect(sealed).toMatch(/^enc:v1:/);
  });
});
