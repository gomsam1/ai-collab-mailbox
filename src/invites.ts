// 초대 코드 발급·확인: 주인님의 첫 번째(최초) 공간에서만. 다른 공간은 403으로 막는다.
//
// 2026-12-16: 초대 코드를 '새로 발급하지 않고도' 본인이 다시 확인할 수 있어야 한다는 요청에 따라
//   - invite_codes.space_id 로 발급한 공간을 기록하고,
//   - code_sealed 에 SOURCE_HASH_KEY 로 봉인한 사본을 남긴다(AES-GCM, secrets.ts).
//   조회는 공간 열쇠(공간 주인)로만 가능하다. 해시(code_hash)는 참가 등록 검증에 그대로 쓰이고,
//   봉인 사본은 주인 본인의 확인용일 뿐 참가 등록 경로에서는 쓰지 않는다.
//   봉인 사본이 없는(이 기능 이전에 발급한) 코드는 원문을 복원할 수 없어 목록에 '확인 불가'로 표시된다.
import { json, newKey, nowSeconds, sha256hex, type Env } from "./app";
import { STOP_MUTATIONS } from "./budget";
import { spaceLimit } from "./traffic";
import { Refused } from "./policy";
import { openSecret, sealSecret } from "./secrets";

export const INVITE_TTL_SECONDS = 86400;
const INVITE_WRITE_COST = 12;
/** 목록에 보여 줄 최근 코드 수. */
export const INVITE_LIST_LIMIT = 20;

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

/** 일회용(1회, 24시간) 초대 코드. 참가 등록 검증에는 SHA-256 해시만 쓰고, 원문은 봉인 사본으로 보관한다. */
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
      "INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at,space_id,code_sealed)" +
        " VALUES(?,?,1,?,?,?) RETURNING code_hash",
    ).bind(await sha256hex(code), now, expiresAt, space.id, await sealSecret(env.SOURCE_HASH_KEY, code)),
  ]);
  if (!results.at(-1)?.results.length) throw new Refused("forbidden");
  return json({ code, expires_at: expiresAt, max_uses: 1 });
}

export interface InviteView {
  created_at: number;
  expires_at: number;
  max_uses: number;
  used: number;
  /** 아직 쓸 수 있는가(만료 전이고 사용 횟수가 남음). */
  active: boolean;
  /** 본인 확인용 원문. 이 기능 이전에 발급한 코드는 null(해시만 있어 복원 불가). */
  code: string | null;
}

/**
 * 이 공간이 발급한 초대 코드 목록(최근 순). 공간 열쇠(본인)만 부를 수 있다.
 * 봉인 사본은 주인 본인의 확인용이며, 봉인을 풀 수 없으면(옛 코드·열쇠 교체) code=null 로 알린다.
 */
export async function listInvites(
  env: Env, space: Pick<InviteSpace, "id" | "guard">,
): Promise<{ codes: InviteView[]; recoverable: boolean }> {
  const now = nowSeconds();
  const [, rows] = await env.DB.batch<{
    created_at: number; expires_at: number; max_uses: number; used: number; code_sealed: string | null;
  }>([
    space.guard,
    env.DB.prepare(
      "SELECT created_at,expires_at,max_uses,used,code_sealed FROM invite_codes WHERE space_id=?" +
        " ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).bind(space.id, INVITE_LIST_LIMIT),
  ]);
  const codes: InviteView[] = [];
  for (const row of rows.results) {
    codes.push({
      created_at: row.created_at,
      expires_at: row.expires_at,
      max_uses: row.max_uses,
      used: row.used,
      active: row.expires_at > now && row.used < row.max_uses,
      code: await openSecret(env.SOURCE_HASH_KEY, row.code_sealed),
    });
  }
  return { codes, recoverable: codes.some((entry) => entry.code !== null) };
}
