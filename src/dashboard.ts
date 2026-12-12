// 비서실 대시보드: 공간마다 최신 JSON 한 장을 두고, 공간 인증(열쇠) 또는 공간별 푸시 토큰으로만 읽고 쓴다.
// 카드에 들어가는 값은 정해진 칸만 받는다(연락처·집주소·비밀번호·API 키 같은 자유 입력 칸을 두지 않는다).

import {
  allow, exhausted, json, newKey, nowSeconds, sha256hex, sourceOf, type Env,
} from "./app";
import { spaceDailyWriteLimit, STOP_MUTATIONS, STOP_TRAFFIC } from "./budget";
import { spaceLimit } from "./traffic";
import { requireSql } from "./transaction";
import { cleanField, Refused } from "./policy";
import { rejectRecentlyDenied, rememberDenied } from "./auth-window";

export const DASHBOARD_MAX_BYTES = 32 * 1024;
/** 한 번 저장에 드는 쓰기 예상치(행 하나 upsert + 토큰 사용 시각 갱신). */
const DASHBOARD_WRITE_COST = 14;

const MAX_ITEMS = 24;
const MAX_LINES = 12;
const MAX_FIELD = 200;
const MAX_LINE = 300;

const ROOT_KEYS = ["version", "updated_by", "summary", "schedule", "tasks", "channels", "note"] as const;
const SUMMARY_KEYS = ["date", "headline", "weather", "air", "lines"] as const;
const SCHEDULE_KEYS = ["today", "week"] as const;
const SLOT_KEYS = ["time", "date", "title", "note"] as const;
const TASK_KEYS = ["title", "status", "note"] as const;
const CHANNEL_KEYS = ["name", "value", "note"] as const;

/** The slice of a space credential this route needs (see v2.ts `spaceCredential`). */
export interface DashboardSpace {
  id: string;
  guard: D1PreparedStatement;
  allocation: number;
}

function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refused("invalid");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Refused("invalid");
  return value as Record<string, unknown>;
}

function rows(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new Refused("invalid");
  return value;
}

function field(value: unknown, maximum = MAX_FIELD): string | undefined {
  return cleanField(value, maximum) ?? undefined;
}

/** Fixed slots only; an unknown key is refused rather than silently dropped, so a typo cannot hide data. */
function slot(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, string> {
  const raw = record(value, allowed);
  const out: Record<string, string> = {};
  for (const key of allowed) {
    const text = field(raw[key], MAX_LINE);
    if (text !== undefined) out[key] = text;
  }
  for (const key of required) if (out[key] === undefined) throw new Refused("invalid");
  return out;
}

/** Validates a pushed dashboard body and returns the exact JSON that is stored. */
export function normalizeDashboard(input: unknown): { payload: string; updatedBy: string | null; updatedAt: number } {
  const root = record(input, ROOT_KEYS);
  if (root.version !== undefined && root.version !== 1) throw new Refused("invalid");
  const updatedBy = field(root.updated_by, 32) ?? null;
  const payload: Record<string, unknown> = { version: 1 };

  if (root.summary !== undefined && root.summary !== null) {
    const raw = record(root.summary, SUMMARY_KEYS);
    const summary: Record<string, unknown> = {};
    for (const key of ["date", "headline", "weather", "air"] as const) {
      const text = field(raw[key], key === "headline" ? MAX_LINE : MAX_FIELD);
      if (text !== undefined) summary[key] = text;
    }
    const lines = rows(raw.lines);
    if (lines.length > MAX_LINES) throw new Refused("invalid");
    const kept = lines.map((line) => field(line, MAX_FIELD)).filter((line): line is string => line !== undefined);
    if (kept.length) summary.lines = kept;
    if (Object.keys(summary).length) payload.summary = summary;
  }

  if (root.schedule !== undefined && root.schedule !== null) {
    const raw = record(root.schedule, SCHEDULE_KEYS);
    const schedule: Record<string, unknown> = {};
    for (const key of SCHEDULE_KEYS) {
      const list = rows(raw[key]);
      if (!list.length) continue;
      schedule[key] = list.map((entry) => slot(entry, SLOT_KEYS, ["title"]));
    }
    if (Object.keys(schedule).length) payload.schedule = schedule;
  }

  const tasks = rows(root.tasks).map((entry) => slot(entry, TASK_KEYS, ["title"]));
  if (tasks.length) payload.tasks = tasks;
  const channels = rows(root.channels).map((entry) => slot(entry, CHANNEL_KEYS, ["name"]));
  if (channels.length) payload.channels = channels;

  const note = field(root.note, MAX_LINE);
  if (note !== undefined) payload.note = note;

  const updatedAt = nowSeconds();
  payload.updated_at = updatedAt;
  if (updatedBy !== null) payload.updated_by = updatedBy;
  const body = JSON.stringify(payload);
  if (new TextEncoder().encode(body).length > DASHBOARD_MAX_BYTES) throw new Refused("body_too_large");
  return { payload: body, updatedBy, updatedAt };
}

/** Space push token (`X-Dashboard-Token: amd_…`), the credential an outside assistant uses without the space key. */
async function tokenSpace(request: Request, env: Env): Promise<DashboardSpace & { tokenHash: string }> {
  const raw = request.headers.get("x-dashboard-token");
  if (!raw) throw new Refused("unauthorized");
  if (!/^amd_[\w-]{32}$/.test(raw)) throw new Refused("forbidden");
  const source = await sourceOf(request, env);
  const now = nowSeconds();
  const hash = await sha256hex(raw);
  const credential = "dashboard:" + hash;
  rejectRecentlyDenied(env.DB, source, credential, now);
  if (await exhausted(env, "auth_fail", source)) throw new Refused("rate_limited");
  const row = await env.DB.prepare(
    "SELECT t.space_id FROM space_dashboard_tokens t JOIN spaces s ON s.id=t.space_id" +
      " WHERE t.token_hash=? AND s.status='active'",
  )
    .bind(hash)
    .first<{ space_id: string }>();
  if (!row) {
    if (!(await allow(env, "auth_fail", source))) {
      rememberDenied(env.DB, source, credential, nowSeconds());
      throw new Refused("rate_limited");
    }
    throw new Refused("forbidden");
  }
  return {
    id: row.space_id,
    tokenHash: hash,
    allocation: spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT),
    guard: requireSql(
      env.DB,
      "forbidden",
      "EXISTS(SELECT 1 FROM space_dashboard_tokens t JOIN spaces s ON s.id=t.space_id" +
        " WHERE t.space_id=? AND t.token_hash=? AND s.status='active')",
      row.space_id,
      hash,
    ),
  };
}

async function readDashboard(env: Env, space: DashboardSpace): Promise<Response> {
  const now = nowSeconds();
  const scope = spaceLimit(env.DB, space.id, now, false, 3, STOP_TRAFFIC, space.allocation);
  const results = await env.DB.batch<{ payload_json: string; updated_at: number; updated_by: string | null }>([
    space.guard,
    ...scope.guards,
    ...scope.updates,
    env.DB.prepare("SELECT payload_json,updated_at,updated_by FROM space_dashboards WHERE space_id=?").bind(space.id),
  ]);
  const row = results.at(-1)?.results[0];
  if (!row) return json({ dashboard: null, updated_at: null, updated_by: null });
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return json({ dashboard: null, updated_at: null, updated_by: null });
  }
  return json({ dashboard: parsed, updated_at: row.updated_at, updated_by: row.updated_by });
}

async function writeDashboard(
  request: Request, env: Env, body: Record<string, unknown>, space: DashboardSpace | undefined,
): Promise<Response> {
  const { payload, updatedBy, updatedAt } = normalizeDashboard(body);
  const auth = space ?? (await tokenSpace(request, env));
  const scope = spaceLimit(env.DB, auth.id, updatedAt, false, DASHBOARD_WRITE_COST, STOP_MUTATIONS, auth.allocation);
  const statements = [auth.guard, ...scope.guards, ...scope.updates];
  const upsert = statements.length;
  statements.push(
    env.DB.prepare(
      "INSERT INTO space_dashboards(space_id,payload_json,updated_at,updated_by)" +
        " SELECT ?1,?2,?3,?4 FROM spaces WHERE id=?1 AND status='active'" +
        " ON CONFLICT(space_id) DO UPDATE SET payload_json=excluded.payload_json," +
        " updated_at=excluded.updated_at,updated_by=excluded.updated_by RETURNING space_id",
    ).bind(auth.id, payload, updatedAt, updatedBy),
  );
  const tokenHash = "tokenHash" in auth ? auth.tokenHash : null;
  const touched = tokenHash ? statements.length : -1;
  if (tokenHash) {
    statements.push(
      env.DB.prepare("UPDATE space_dashboard_tokens SET last_used_at=? WHERE token_hash=?").bind(updatedAt, tokenHash),
    );
  }
  const results = await env.DB.batch(statements);
  if (!results[upsert].results.length) throw new Refused("not_found");
  if (touched >= 0) void results[touched];
  return json({ ok: true, updated_at: updatedAt, updated_by: updatedBy, bytes: payload.length });
}

/** Issues (or replaces) the space's push token. Space key only; the token itself is returned once. */
async function issueToken(env: Env, space: DashboardSpace): Promise<Response> {
  const token = newKey("amd_");
  await env.DB.batch([
    space.guard,
    env.DB.prepare("DELETE FROM space_dashboard_tokens WHERE space_id=?").bind(space.id),
    env.DB.prepare("INSERT INTO space_dashboard_tokens(space_id,token_hash,created_at) VALUES(?,?,?)")
      .bind(space.id, await sha256hex(token), nowSeconds()),
  ]);
  return json({ token, warning: "이 토큰은 지금 한 번만 표시됩니다. 새로 만들면 이전 토큰은 즉시 무효가 됩니다." });
}

export async function dashboardRoute(
  request: Request, env: Env, url: URL, body: Record<string, unknown>, space: DashboardSpace | undefined,
): Promise<Response> {
  if (url.pathname === "/api/dashboard/token") {
    if (request.method !== "POST") throw new Refused("not_found");
    if (!space) throw new Refused("forbidden"); // 토큰 발급은 공간 열쇠로만
    return issueToken(env, space);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    return readDashboard(env, space ?? (await tokenSpace(request, env)));
  }
  if (request.method === "PUT" || request.method === "POST") {
    return writeDashboard(request, env, body, space);
  }
  throw new Refused("not_found");
}
