// 공개 신호 주소(Public Signal URL) — 로그인·열쇠 없이 "마지막 글 번호"와 "마지막 글 시각",
// 그리고 v2.18.0부터 "마지막 호출 글 번호(last_call_id)"를 보여 주는 창구.
// 여러 비서가 1분마다 새 글을 확인할 때 방 열쇠를 나눠 주지 않아도 되게 하려고 만든 주소다.
//   - 토큰은 `sig_` + 32바이트 URL-safe 난수(추측 불가). D1 에는 SHA-256 해시만 두고, 원문은 발급·교체 응답에서 한 번만 보인다.
//   - 응답은 last_id·last_created_at·last_call_id 세 필드뿐이다. 글 본문·작성자·방 ID·방 이름·참가자는 어떤 경우에도 넣지 않는다.
//   - last_call_id 는 사람 글·질문 라우팅·공지처럼 실제 호출이 일어난 글에서만 올라가고(rooms.last_call_id),
//     보관 기간이 지난 글이 있으면 min(last_call_id, last_id) 로 잘라 준다.
//   - 속도 제한은 D1 쓰기를 쓰지 않는 프로세스 메모리 고정 창이다. 공개 주소가 서비스의 하루 쓰기 한도를 갉아먹거나
//     그 한도를 남용 수단으로 만들지 못하게 하기 위해서다(요청마다 남는 것은 방 조회 1~2회의 읽기뿐).

import { json, nowSeconds, sha256hex, sourceOf, type Env } from "./app";
import { isExpired } from "./message-meta";
import { LIMITS } from "./policy";

export const SIGNAL_PREFIX = "sig_";
const TOKEN_BYTES = 32; // 256비트
/** 만료된 글이 잇따를 때 되짚어 보는 최대 글 수. 이보다 오래된 글은 확인하지 않는다. */
const EXPIRED_LOOKBACK = 20;
const MAX_TRACKED = 4096;

/** `sig_` + base64url(32바이트) = 47자. 다른 키(amk_/ams_)와 접두사가 겹치지 않는다. */
export function newSignalToken(): string {
  const raw = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return SIGNAL_PREFIX + btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 주소에서 받는 토큰의 모양. 이 모양이 아니면 D1 을 읽지 않고 404 로 끝낸다. */
export const SIGNAL_TOKEN = /^sig_[A-Za-z0-9_-]{40,64}$/;

/** 다른 열쇠와 같은 방식(SHA-256 16진)으로 저장·조회한다. */
export const hashSignalToken = (token: string) => sha256hex(token);

type Hit = { start: number; count: number };
const hits = new Map<string, Hit>();

/** 시험용: 메모리 제한 창을 비운다. */
export function resetSignalLimits() {
  hits.clear();
}

/**
 * 고정 창(fixed window) 호출 제한. 초과하면 남은 초를, 통과하면 0을 돌려준다.
 * `signal` 은 출발지(해시된 IP)당 — 주소를 훑는(brute force) 요청을 막는다.
 * `signal_token` 은 토큰당 — 정상 폴링(비서 몇 명이 1분에 한 번)에는 넉넉하고, 한 주소를 여러 곳에서 두들기는 경우를 막는다.
 */
export function takeSignalLimit(bucket: "signal" | "signal_token", subject: string, now: number): number {
  const [limit, window] = LIMITS[bucket];
  const start = Math.floor(now / window) * window;
  if (hits.size >= MAX_TRACKED) {
    for (const [key, hit] of hits) if (hit.start !== start) hits.delete(key);
    if (hits.size >= MAX_TRACKED) hits.clear();
  }
  const key = bucket + "|" + subject;
  const hit = hits.get(key);
  if (!hit || hit.start !== start) {
    hits.set(key, { start, count: 1 });
    return 0;
  }
  hit.count += 1;
  return hit.count > limit ? window - (now % window) : 0;
}

function tooMany(retryAfter: number): Response {
  // v2.20.0: 헤더 Retry-After와 본문 retry_after를 항상 함께 준다. 공개 신호 응답은 여전히 세 필드(last_id·last_created_at·last_call_id)만 담는다.
  const wait = Math.max(1, Math.trunc(Number(retryAfter) || 0));
  const response = json({ error: "rate_limited", retry_after: wait }, 429);
  response.headers.set("retry-after", String(wait));
  return response;
}

const notFound = () => json({ error: "not_found" }, 404);

/** 이 세 필드 외에는 아무것도 넣지 않는다. last_call_id는 마지막으로 읽을 수 있는 글 번호로 자른다. */
const signalBody = (lastId: number, lastCreatedAt: number | null, lastCallId: number) =>
  json({ last_id: lastId, last_created_at: lastCreatedAt, last_call_id: Math.max(0, Math.min(lastCallId, lastId)) });

type MessageRow = { id: number; created_at: number; expires_at: string | null };

export async function signalRoute(request: Request, env: Env, token: string): Promise<Response> {
  if (request.method !== "GET") return notFound();
  const now = nowSeconds();
  const sourceWait = takeSignalLimit("signal", await sourceOf(request, env), now);
  if (sourceWait) return tooMany(sourceWait);
  if (!SIGNAL_TOKEN.test(token)) return notFound();
  const tokenHash = await hashSignalToken(token);
  const tokenWait = takeSignalLimit("signal_token", tokenHash, now);
  if (tokenWait) return tooMany(tokenWait);

  const db = env.DB;
  // 방이 살아 있는지(공간이 삭제·정지되지 않았는지)와 보관 기간 경계를 한 번에 가져온다.
  // 닫힌 방은 owner_id 가 '!closed-room' 이라 공간과 이어지지 않으므로 여기서 걸러진다.
  const room = await db
    .prepare(
      "SELECT r.id AS room_id, r.last_call_id AS last_call_id, COALESCE(?2-s.retention_days*86400,?3) AS cutoff FROM rooms r" +
        " JOIN spaces s ON s.id=r.owner_id WHERE r.signal_token_hash=?1 AND s.status='active'",
    )
    .bind(tokenHash, now, Number.MIN_SAFE_INTEGER)
    .first<{ room_id: string; cutoff: number; last_call_id: number | null }>();
  if (!room) return notFound();
  const lastCallId = Number(room.last_call_id ?? 0) || 0;

  // 보관 기간이 지나 읽기에도 보이지 않는 글은 '삭제된 글'로 본다.
  const latest = await db
    .prepare("SELECT id,created_at,expires_at FROM messages WHERE room_id=? AND created_at>? ORDER BY id DESC LIMIT 1")
    .bind(room.room_id, room.cutoff)
    .first<MessageRow>();
  if (!latest) return signalBody(0, null, lastCallId);
  if (!isExpired(latest, now)) return signalBody(latest.id, latest.created_at, lastCallId);

  // 최신 글이 만료된 경우에만 몇 개 더 되짚는다(평소에는 한 행만 읽는다).
  const older = await db
    .prepare("SELECT id,created_at,expires_at FROM messages WHERE room_id=? AND created_at>? ORDER BY id DESC LIMIT ?")
    .bind(room.room_id, room.cutoff, EXPIRED_LOOKBACK)
    .all<MessageRow>();
  const usable = older.results.find((row) => !isExpired(row, now));
  return usable ? signalBody(usable.id, usable.created_at, lastCallId) : signalBody(0, null, lastCallId);
}
