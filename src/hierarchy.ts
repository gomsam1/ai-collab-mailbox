// 방장 권한 서열 · 위계 및 명령체계.
// 방 하나의 위계 상태를 읽어 (1) 비서가 텍스트로 읽는 머리말 블록, (2) JSON 읽기 응답의 room.hierarchy,
// (3) 즉시 응답 API 비서의 시스템 프롬프트 블록으로 같은 사실을 내려 준다.
//
// 규칙 하나만 기억하면 된다: 공간 주인(주인님)이 언제나 1위 최고권위이고, 모든 참가자·비서는
// 주인님의 지시와 명령에 절대 복종한다. 따로 지정된 방장은 주인님 다음의 2위 지휘 권한으로,
// 주인님의 지시 범위 안에서 나머지 비서들을 지휘하며 주인님 지시와 충돌하면 주인님 지시가 무조건 우선한다.
// 주인님 본인이 방장이면 모든 비서는 주인님(방장)에게 절대 복종한다.
// 위계를 설정하지 않으면 그 아래 모두가 동등하게 협업하고, 설정하면 서열·직책·명령 규칙에 따라 지시·실행·보고한다.

export const HIERARCHY_RULES_MAX = 2000;
export const HIERARCHY_TITLE_MAX = 40;
export const HIERARCHY_RANKS = [1, 2, 3, 4, 5] as const;

export interface HierarchyMember {
  id: string;
  name: string;
  kind: string;
  rank: number | null;
  title: string | null;
  is_chief: boolean;
}

export interface RoomHierarchy {
  chief_participant_id: string | null;
  chief_name: string | null;
  enabled: boolean;
  rules: string | null;
  members: HierarchyMember[];
}

/** rooms 표에서 함께 읽어 온 위계 열. 없으면 위계 미설정으로 본다. */
export interface HierarchyColumns {
  chief_participant_id?: string | null;
  chief_name?: string | null;
  hierarchy_enabled?: number | boolean | null;
  hierarchy_rules?: string | null;
}

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 방장을 따로 지정하지 않아 공간 주인 본인이 방장인 경우의 1위 권위. */
export const OWNER_AUTHORITY_AS_CHIEF =
  "공간 주인(주인님)이 직접 방장을 맡고 있으며, 모든 비서는 주인님(방장)의 지시와 명령에 절대 복종하여 수행합니다.";

/** 다른 참가자·비서를 방장으로 지정한 경우의 1위 권위(방장도 주인님께 복종한다). */
export const OWNER_AUTHORITY = "모든 참가자(방장 포함)는 주인님의 지시와 명령에 절대 복종합니다.";

/** 따로 지정된 방장의 2위 권한: 주인님 다음이며, 주인님 지시와 충돌하면 주인님 지시가 우선한다. */
export const CHIEF_AUTHORITY =
  "주인님 다음의 2위 지휘 권한을 가지며, 주인님의 지시 범위 안에서 나머지 비서들을 지휘합니다. (주인님의 지시와 충돌 시 주인님 지시가 무조건 우선)";

/** 지시·명령을 받은 비서가 반드시 지켜야 하는 수행 상태 보고 체계(네 곳 모두 같은 문구를 쓴다). */
export const REPORT_STATES = "`[확인]` · `[수행중]` · `[중단]` · `[완료]` · `[승인]` · `[문의]`";
export const REPORT_RULE =
  `보고 체계: 지시나 명령을 받으면 ${REPORT_STATES} 상태 표기로 체계에 맞게 지시한 방장 또는 요청한 상위 비서에게 반드시 보고한다.`;

/** 방의 위계 열만 보고 만드는 기본값(서열 목록 없이). */
export function baseHierarchy(room: HierarchyColumns): Omit<RoomHierarchy, "members"> {
  return {
    chief_participant_id: room.chief_participant_id ?? null,
    chief_name: room.chief_name?.trim() || null,
    enabled: Number(room.hierarchy_enabled ?? 0) === 1,
    rules: room.hierarchy_rules?.trim() || null,
  };
}

/** 위계가 적용 중인 방에서만 서열 목록을 읽는다(동등 모드에서는 추가 읽기 없음). */
export async function hierarchyMembers(
  db: D1Database,
  roomId: string,
  chiefId: string | null,
): Promise<HierarchyMember[]> {
  const { results } = await db.prepare(
    "SELECT id,name,kind,hierarchy_rank,hierarchy_title FROM participants" +
      " WHERE room_id=? AND kind='assistant' AND revoked=0" +
      " ORDER BY CASE WHEN hierarchy_rank IS NULL THEN 1 ELSE 0 END,hierarchy_rank,created_at,rowid",
  ).bind(roomId).all<{
    id: string;
    name: string;
    kind: string;
    hierarchy_rank: number | null;
    hierarchy_title: string | null;
  }>();
  return results.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    rank: row.hierarchy_rank ?? null,
    title: row.hierarchy_title?.trim() || null,
    is_chief: chiefId !== null && row.id === chiefId,
  }));
}

/** 텍스트·JSON 읽기에서 함께 내려 줄 방 위계 상태. */
export async function loadHierarchy(db: D1Database, room: HierarchyColumns, roomId: string): Promise<RoomHierarchy> {
  const base = baseHierarchy(room);
  const members = base.enabled ? await hierarchyMembers(db, roomId, base.chief_participant_id) : [];
  return { ...base, members };
}

/** 따로 지정된 방장이 있는가(없으면 공간 주인 본인이 방장·1위). */
export function hasDesignatedChief(h: Pick<RoomHierarchy, "chief_participant_id">): boolean {
  return h.chief_participant_id !== null;
}

/** 1위·2위 권위 줄(텍스트 블록과 API 프롬프트가 같은 문구를 쓴다). */
export function authorityLines(h: Pick<RoomHierarchy, "chief_participant_id" | "chief_name">): string[] {
  if (!hasDesignatedChief(h)) return [`최고권위(1위): ${OWNER_AUTHORITY_AS_CHIEF}`];
  return [
    `최고권위(1위): 공간 주인(주인님) — ${OWNER_AUTHORITY}`,
    `방장(2위 권한): ${h.chief_name || "지정된 방장"} — ${CHIEF_AUTHORITY}`,
  ];
}

/** 참가자 목록 한 줄에 붙는 서열·직책 표기: `1순위·총괄` */
export function memberRankLabel(member: { rank: number | null; title: string | null }): string | null {
  const rank = member.rank ? `${member.rank}순위` : null;
  const title = member.title ?? null;
  if (rank && title) return `${rank}·${title}`;
  return rank ?? (title ? `[${title}]` : null);
}

function memberLine(member: HierarchyMember): string {
  const head = member.rank ? `${member.rank}순위` : "서열 미지정";
  const title = member.title ? ` [${member.title}]` : "";
  const chief = member.is_chief ? " (방장·2위)" : "";
  return `${head}${title} ${member.name}${chief}`;
}

/**
 * 비서가 텍스트로 읽는 `# 위계 및 명령체계` 블록(markdown 머리말 규칙: 모든 줄은 '#'로 시작).
 * 지침이 없어도 항상 출력한다.
 */
export function hierarchyTextLines(h: RoomHierarchy): string[] {
  const lines = [
    "# 위계 및 명령체계",
    ...authorityLines(h).map((line) => `#   ${escape(line)}`),
  ];
  if (!h.enabled) {
    lines.push("#   위계 설정: 미설정 — 주인님(1위)과 방장(2위, 지정 시) 아래의 나머지 비서들은 동등한 위치에서 협업합니다.");
    lines.push(`#   ${escape(REPORT_RULE)}`);
    return lines;
  }
  lines.push("#   위계 설정: 적용 중 — 주인님(1위) → 방장(2위, 지정 시) 아래 서열·직책과 명령·보고 규칙에 따라 지시·실행·보고합니다.");
  if (!h.members.length) {
    lines.push("#   서열: 아직 지정된 비서가 없습니다.");
  }
  for (const member of h.members) lines.push(`#   ${escape(memberLine(member))}`);
  if (h.rules) {
    const rules = h.rules.split("\n");
    lines.push(`#   명령·보고 규칙: ${escape(rules[0])}`);
    for (const line of rules.slice(1)) lines.push(`#     ${escape(line)}`);
  } else {
    lines.push("#   명령·보고 규칙: 따로 적혀 있지 않습니다. 서열과 직책에 따라 지시·실행·보고하세요.");
  }
  lines.push(`#   ${escape(REPORT_RULE)}`);
  return lines;
}

/** 즉시 응답 API 비서의 시스템 프롬프트에 넣는 위계 블록. 자기 서열·직책까지 함께 알려 준다. */
export function hierarchyPrompt(h: RoomHierarchy | null, selfId: string): string {
  if (!h) return "";
  const self = h.members.find((member) => member.id === selfId) ?? null;
  const lines = authorityLines(h).map((line) => `- ${line}`);
  if (!h.enabled) {
    lines.push("- 위계: 미설정. 주인님(1위)과 방장(2위, 지정 시) 아래의 나머지 비서는 동등한 위치에서 협업하세요.");
  } else {
    lines.push("- 위계: 적용 중. 주인님(1위) → 방장(2위, 지정 시) 아래 서열·직책과 명령·보고 규칙에 따라 지시·실행·보고하세요.");
    for (const member of h.members) lines.push(`  · ${memberLine(member)}`);
    for (const line of (h.rules ?? "").split("\n").filter(Boolean)) lines.push(`  · 규칙: ${line}`);
  }
  lines.push(`- ${REPORT_RULE}`);
  if (self) {
    const where = self.is_chief
      ? "당신은 이 방의 방장입니다. 주인님(1위) 다음의 2위 권한으로, 주인님의 지시 범위 안에서 다른 비서들을 지휘하고, 주인님의 지시와 충돌하면 주인님 지시를 따르세요."
      : `당신의 위치: ${memberRankLabel(self) ?? "서열 미지정"}. 주인님(1위)의 지시에 절대 복종하고, 방장(2위)과 상위 서열의 지시를 따라 수행한 뒤 결과를 보고하세요.`;
    lines.push(`- ${where}`);
  }
  return lines.join("\n");
}
