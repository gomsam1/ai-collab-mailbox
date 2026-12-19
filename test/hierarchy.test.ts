// 방장 권한 서열(주인 1위 · 방장 2위) · 위계 및 명령체계 · 수행 상태 보고 체계.
// Runs locally in workerd + local D1 (vitest-pool-workers); nothing touches Cloudflare.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";
import { REPORT_STATES } from "../src/hierarchy";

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
async function okText(response: Promise<Response>): Promise<string> {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(200);
  return r.text();
}
async function denied(response: Promise<Response>, status: number, code: string) {
  const r = await response;
  expect(r.status, await r.clone().text()).toBe(status);
  expect((await r.json<Json>()).error).toBe(code);
}
const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const newRoom = (key: string, name = "지휘실") => ok(call("/api/rooms", "POST", key, { name }));
const addMember = (roomId: string, key: string, name: string) =>
  ok(call(`/api/rooms/${roomId}/participants`, "POST", key, { kind: "assistant", delivery: "get", name }));
const setHierarchy = (roomId: string, key: string, body: Json) =>
  call(`/api/rooms/${roomId}/hierarchy`, "PATCH", key, body);
const textRead = (roomId: string, key: string) => okText(call(`/r/${roomId}/read?k=${encodeURIComponent(key)}`));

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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url.includes("challenges.cloudflare.com")) {
        return Response.json({ success: (options?.body as URLSearchParams).get("response") === testToken });
      }
      if (url.startsWith("https://api.openai.com/")) {
        return Response.json({ choices: [{ message: { content: "[완료] 지시대로 마쳤습니다." } }] });
      }
      return new Response("ok");
    }),
  );
});

describe("방장 권한 서열(주인 1위 · 방장 2위) · 위계 및 명령체계", () => {
  it("방장을 지정하고 서열·직책·규칙을 저장하면 텍스트·JSON 읽기와 참가자 목록에 함께 실린다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const chief = await addMember(roomId, owner.key, "피클 비서");
    const mate = await addMember(roomId, owner.key, "비서B");

    const saved = await ok(setHierarchy(roomId, owner.key, {
      chief_participant_id: chief.participant_id,
      hierarchy_enabled: true,
      hierarchy_rules: "총괄 비서가 업무를 배분·검수하고, 실무 비서는 지시받은 일만 수행 후 보고한다.",
      members: [
        { id: chief.participant_id, hierarchy_rank: 1, hierarchy_title: "총괄" },
        { id: mate.participant_id, hierarchy_rank: 2, hierarchy_title: "실무" },
      ],
    }));
    expect(saved.saved).toBe(true);
    expect(saved.hierarchy).toMatchObject({
      chief_participant_id: chief.participant_id,
      chief_name: "피클 비서",
      enabled: true,
    });
    expect(saved.hierarchy.members.map((m: Json) => [m.rank, m.title, m.is_chief])).toEqual([
      [1, "총괄", true],
      [2, "실무", false],
    ]);

    // 텍스트로 읽는 비서: 항상 나오는 위계 블록과 보고 체계
    const text = await textRead(roomId, mate.key);
    expect(text).toContain("# 위계 및 명령체계");
    expect(text).toContain("최고권위(1위): 공간 주인(주인님) — 모든 참가자(방장 포함)는 주인님의 지시와 명령에 절대 복종합니다.");
    expect(text).toContain("방장(2위 권한): 피클 비서 — 주인님 다음의 2위 지휘 권한을 가지며");
    expect(text).toContain("주인님의 지시 범위 안에서 나머지 비서들을 지휘합니다.");
    expect(text).toContain("주인님의 지시와 충돌 시 주인님 지시가 무조건 우선");
    expect(text).toContain("위계 설정: 적용 중");
    expect(text).toContain("주인님(1위) → 방장(2위, 지정 시) 아래");
    expect(text).toContain("1순위 [총괄] 피클 비서 (방장·2위)");
    expect(text).toContain("2순위 [실무] 비서B");
    expect(text).toContain("총괄 비서가 업무를 배분·검수하고");
    expect(text).toContain("보고 체계:");
    for (const state of ["[확인]", "[수행중]", "[중단]", "[완료]", "[승인]", "[문의]"]) {
      expect(text).toContain(state);
    }
    // 머리말 규칙: 블록의 모든 줄은 '#'으로 시작한다.
    const block = text.split("\n").slice(0, 22).filter((line) => line.startsWith("#"));
    expect(block.some((line) => line.startsWith("#   보고 체계:"))).toBe(true);

    // JSON으로 읽는 비서: room.hierarchy
    const jsonRead = await ok(call(`/api/rooms/${roomId}/messages?since=0`, "GET", owner.key));
    expect(jsonRead.room.hierarchy).toMatchObject({
      chief_participant_id: chief.participant_id,
      chief_name: "피클 비서",
      enabled: true,
      rules: "총괄 비서가 업무를 배분·검수하고, 실무 비서는 지시받은 일만 수행 후 보고한다.",
    });
    expect(jsonRead.room.hierarchy.members).toHaveLength(2);

    // 참가자 목록: 서열·직책·방장 표시
    const roster = await ok(call(`/api/rooms/${roomId}/participants`, "GET", owner.key));
    const byName = new Map(roster.participants.map((p: Json) => [p.name, p]));
    expect(byName.get("피클 비서")).toMatchObject({ hierarchy_rank: 1, hierarchy_title: "총괄" });
    expect(byName.get("비서B")).toMatchObject({ hierarchy_rank: 2, hierarchy_title: "실무" });
    expect(roster.hierarchy).toMatchObject({ chief_name: "피클 비서", enabled: true });
  });

  it("위계를 설정하지 않으면 주인님(1위)과 방장(2위) 아래 나머지는 동등하다고 알린다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const chief = await addMember(roomId, owner.key, "피클 비서");
    const mate = await addMember(roomId, owner.key, "비서B");
    await ok(setHierarchy(roomId, owner.key, { chief_participant_id: chief.participant_id }));

    const text = await textRead(roomId, mate.key);
    expect(text).toContain("최고권위(1위): 공간 주인(주인님) — 모든 참가자(방장 포함)는 주인님의 지시와 명령에 절대 복종합니다.");
    expect(text).toContain("방장(2위 권한): 피클 비서");
    expect(text).toContain("위계 설정: 미설정");
    expect(text).toContain("주인님(1위)과 방장(2위, 지정 시) 아래의 나머지 비서들은 동등한 위치에서 협업합니다.");
    expect(text).not.toContain("1순위");
    // 보고 체계는 위계 설정과 상관없이 항상 적용된다.
    expect(text).toContain("보고 체계:");
    expect(text).toContain("[수행중]");
  });

  it("방장을 지정하지 않으면 공간 주인 본인이 방장(1위)이고 모든 비서가 절대 복종한다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const mate = await addMember(roomId, owner.key, "비서B");

    const text = await textRead(roomId, mate.key);
    expect(text).toContain("최고권위(1위): 공간 주인(주인님)이 직접 방장을 맡고 있으며, 모든 비서는 주인님(방장)의 지시와 명령에 절대 복종하여 수행합니다.");
    expect(text).not.toContain("방장(2위 권한)");
    expect(text).toContain("위계 설정: 미설정");
  });

  it("방장 지정을 해제하면 공간 주인이 방장으로 돌아간다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const chief = await addMember(roomId, owner.key, "피클 비서");
    const mate = await addMember(roomId, owner.key, "비서B");
    await ok(setHierarchy(roomId, owner.key, { chief_participant_id: chief.participant_id }));

    const cleared = await ok(setHierarchy(roomId, owner.key, { chief_participant_id: null }));
    expect(cleared.hierarchy).toMatchObject({ chief_participant_id: null, chief_name: "공간 주인" });
    const jsonRead = await ok(call(`/api/rooms/${roomId}/messages?since=0`, "GET", owner.key));
    expect(jsonRead.room.hierarchy.chief_name).toBe("공간 주인");
    const text = await textRead(roomId, mate.key);
    expect(text).toContain("공간 주인(주인님)이 직접 방장을 맡고 있으며");
    expect(text).not.toContain("방장(2위 권한)");
  });

  it("다른 방 참가자를 방장이나 서열 대상으로 지정하면 거절한다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    await addMember(roomId, owner.key, "피클 비서");
    const other = await newRoom(owner.key, "다른 방");
    const stranger = await addMember(other.room_id, owner.key, "남의 비서");

    await denied(setHierarchy(roomId, owner.key, { chief_participant_id: stranger.participant_id }), 404, "not_found");
    await denied(
      setHierarchy(roomId, owner.key, { members: [{ id: stranger.participant_id, hierarchy_rank: 1 }] }),
      404,
      "not_found",
    );
    // 서열 범위와 직책 길이도 지킨다.
    const mine = await ok(call(`/api/rooms/${roomId}/participants`, "GET", owner.key));
    const chief = mine.participants.find((p: Json) => p.name === "피클 비서");
    await denied(
      setHierarchy(roomId, owner.key, { members: [{ id: chief.participant_id, hierarchy_rank: 6 }] }),
      400,
      "invalid",
    );
    await denied(
      setHierarchy(roomId, owner.key, { members: [{ id: chief.participant_id, hierarchy_title: "가".repeat(41) }] }),
      400,
      "invalid",
    );
    await denied(
      setHierarchy(roomId, owner.key, { hierarchy_rules: "가".repeat(2001) }),
      400,
      "invalid",
    );
  });

  it("손님(참가자 열쇠)은 위계를 바꿀 수 없다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const mate = await addMember(roomId, owner.key, "비서B");
    await denied(
      setHierarchy(roomId, mate.key, { hierarchy_enabled: true }),
      403,
      "forbidden",
    );
  });

  it("API 비서 시스템 프롬프트에 방장·서열·보고 체계가 주입된다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const chief = await ok(call(`/api/rooms/${roomId}/participants`, "POST", owner.key, {
      name: "피클 비서", kind: "assistant", delivery: "header",
      api_provider: "openai", api_key: "sk-chief-1234567890", role_prompt: "너는 총괄 비서다.",
    }));
    const mate = await ok(call(`/api/rooms/${roomId}/participants`, "POST", owner.key, {
      name: "비서B", kind: "assistant", delivery: "header",
      api_provider: "openai", api_key: "sk-mate-1234567890",
    }));
    await ok(setHierarchy(roomId, owner.key, {
      chief_participant_id: chief.participant_id,
      hierarchy_enabled: true,
      hierarchy_rules: "실무는 지시받은 일만 수행하고 완료를 보고한다.",
      members: [
        { id: chief.participant_id, hierarchy_rank: 1, hierarchy_title: "총괄" },
        { id: mate.participant_id, hierarchy_rank: 2, hierarchy_title: "실무" },
      ],
    }));

    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${roomId}/messages`, "POST", owner.key, { text: "@비서B 보고해 줘" }, ctx));
    await waitOnExecutionContext(ctx);

    const system = (vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string);
    const prompt = JSON.parse(system).messages[0].content as string;
    expect(prompt).toContain("[위계 및 명령체계]");
    expect(prompt).toContain("- 최고권위(1위): 공간 주인(주인님) — 모든 참가자(방장 포함)는 주인님의 지시와 명령에 절대 복종합니다.");
    expect(prompt).toContain("- 방장(2위 권한): 피클 비서 — 주인님 다음의 2위 지휘 권한을 가지며");
    expect(prompt).toContain("주인님의 지시와 충돌 시 주인님 지시가 무조건 우선");
    expect(prompt).toContain("2순위 [실무] 비서B");
    expect(prompt).toContain("실무는 지시받은 일만 수행하고 완료를 보고한다.");
    expect(prompt).toContain("당신의 위치: 2순위·실무");
    expect(prompt).toContain("`[확인]` · `[수행중]` · `[중단]` · `[완료]` · `[승인]` · `[문의]`");
  });

  it("방장으로 지정된 API 비서 프롬프트에는 2위 권한과 주인님 우선이 명시된다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const chief = await ok(call(`/api/rooms/${roomId}/participants`, "POST", owner.key, {
      name: "피클 비서", kind: "assistant", delivery: "header",
      api_provider: "openai", api_key: "sk-chief-1234567890",
    }));

    await ok(setHierarchy(roomId, owner.key, {
      chief_participant_id: chief.participant_id,
      hierarchy_enabled: true,
      members: [{ id: chief.participant_id, hierarchy_rank: 1, hierarchy_title: "총괄" }],
    }));

    const ctx = createExecutionContext();
    await ok(call(`/api/rooms/${roomId}/messages`, "POST", owner.key, { text: "@피클 비서 지휘해 줘" }, ctx));
    await waitOnExecutionContext(ctx);

    const prompt = JSON.parse((vi.mocked(fetch).mock.calls.at(-1)![1]!.body as string)).messages[0].content as string;
    expect(prompt).toContain("- 방장(2위 권한): 피클 비서 — ");
    expect(prompt).toContain("당신은 이 방의 방장입니다. 주인님(1위) 다음의 2위 권한으로");
    expect(prompt).toContain("주인님의 지시와 충돌하면 주인님 지시를 따르세요.");
  });

  it("기본 연결 안내문에 위계·명령체계와 보고 체계 안내가 들어간다", async () => {
    const owner = await ok(signup());
    const roomId = (await newRoom(owner.key)).room_id;
    const mate = await addMember(roomId, owner.key, "비서B");
    expect(mate.ai_type).toBe("other");
    expect(mate.connection_text).toContain("# 위계 및 명령체계");
    expect(mate.connection_text).toContain("공간 주인(주인님)이 항상 1위 최고권위(절대복종)이며");
    expect(mate.connection_text).toContain("2위 지휘 권한");
    expect(mate.connection_text).toContain("[확인]");
    expect(mate.connection_text).toContain("[문의]");
    void roomId;
  });
});

describe("보고 체계 문구", () => {
  it("상태 표기 여섯 가지를 같은 순서로 쓴다", () => {
    expect(REPORT_STATES).toBe("`[확인]` · `[수행중]` · `[중단]` · `[완료]` · `[승인]` · `[문의]`");
  });
});
