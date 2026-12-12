// 초대 코드 발급: 주인님의 첫 번째(최초) 공간에서만. 다른 공간은 403으로 막는다.
import { json, newKey, nowSeconds, sha256hex, type Env } from "./app";
import { STOP_MUTATIONS } from "./budget";
import { spaceLimit } from "./traffic";
import { Refused } from "./policy";

export const INVITE_TTL_SECONDS = 86400;
const INVITE_WRITE_COST = 12;

export interface InviteSpace {
  id: string;
  guard: D1PreparedStatement;
  allocation: number;
}

/** `OWNER_SPACE_ID`가 설정돼 있으면 그 공간만, 없으면 가장 먼저 만들어진 살아 있는 공간만 발급할 수 있다. */
export async function mayIssueInvites(env: Env, spaceId: string): Promise<boolean> {
  const configured = env.OWNER_SPACE_ID?.trim();
  if (configured) return configured === spaceId;
  const first = await env.DB.prepare(
    "SELECT id FROM spaces WHERE status='active' ORDER BY created_at ASC, rowid ASC LIMIT 1",
  ).first<{ id: string }>();
  return first !== null && first.id === spaceId;
}

/** 일회용(1회, 24시간) 초대 코드. 저장은 SHA-256 해시만, 원문은 이 응답에서 한 번만 보인다. */
export async function issueInvite(env: Env, space: InviteSpace): Promise<Response> {
  const code = newKey("ami_");
  const now = nowSeconds();
  const expiresAt = now + INVITE_TTL_SECONDS;
  const scope = spaceLimit(env.DB, space.id, now, false, INVITE_WRITE_COST, STOP_MUTATIONS, space.allocation);
  const results = await env.DB.batch([
    space.guard,
    ...scope.guards,
    ...scope.updates,
    env.DB.prepare(
      "INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,?,1,?) RETURNING code_hash",
    ).bind(await sha256hex(code), now, expiresAt),
  ]);
  if (!results.at(-1)?.results.length) throw new Refused("forbidden");
  return json({ code, expires_at: expiresAt, max_uses: 1 });
}
