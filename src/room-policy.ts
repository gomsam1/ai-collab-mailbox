// v2.16.0: 방 규정(정책) 버전 자동 인식.
// 방마다 '현재 정본 규정'의 버전·시행일·정본 주소·적용기준을 두고, 참가자마다 어느 버전까지 확인(ack)했는지
// 기록한다. 비서가 방을 읽을 때 정본 버전과 자기 확인 버전이 다르면 읽기 응답 머리에 알림이 함께 나가고,
// /policy/ack 로 확인을 보고하면 다음 읽기부터 사라진다. 이 파일은 검증·표시 규칙만 담고 D1 접근은
// app.ts / v2.ts 가 한다(현황판 board.ts 와 같은 구조).
//
// 권한 한 줄: 방 규정을 정하고 바꾸는 것은 공간 주인과 지정된 방장(chief_participant_id)뿐이다.
// 참가자는 자기 확인(ack)만 남길 수 있다.

import { Refused, SENSITIVE } from "./policy";
import { seoulStamp } from "./message-meta";

export const POLICY_VERSION_MAX = 32;
export const POLICY_URL_MAX = 500;
export const POLICY_NOTE_MAX = 300;
export const POLICY_HISTORY_KEEP = 20;
export const POLICY_HISTORY_PAGE = 10;

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;
const escapeLine = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const line = (value: string) => value.replace(/\r\n?/g, "\n").normalize("NFC").trim();

/** rooms 표에서 함께 읽어 온 규정 열. */
export interface PolicyColumns {
  policy_version?: string | null;
  policy_effective_date?: string | null;
  policy_url?: string | null;
  policy_note?: string | null;
  policy_updated_at?: number | null;
}

/** 참가자 행에서 읽어 온 규정 확인(ack) 열. */
export interface AckColumns {
  acknowledged_policy_version?: string | null;
  acknowledged_policy_at?: number | null;
  /** v2.18.0: 다른 참가자(주인·방장)가 대신 기록한 대행 확인이면 그 대행자 이름. 본인 확인이면 null. */
  acknowledged_policy_by?: string | null;
}

export interface RoomPolicy {
  version: string;
  effective_date: string | null;
  url: string | null;
  note: string | null;
  updated_at: number | null;
  updated_label: string | null;
}

export type AckStatus = "none" | "confirmed" | "pending";

/** 보낸 버전이 현재 정본과 다를 때(409). 현재 정본을 함께 알려 준다. */
export class PolicyMismatch extends Error {
  constructor(readonly currentVersion: string) {
    super("policy_version_mismatch");
    this.name = "PolicyMismatch";
  }
}

export interface PolicyAckState {
  /** 방의 현재 정본 버전(규정이 없으면 null). */
  current_version: string | null;
  /** 이 참가자가 마지막으로 확인한 버전(없으면 null). */
  acknowledged_version: string | null;
  acknowledged_at: number | null;
  acknowledged_label: string | null;
  /** v2.18.0: 대행 확인이면 대행자 이름(예: 피클 비서), 본인 확인이면 null. */
  acknowledged_by: string | null;
  /** v2.18.0: 다른 참가자가 대신 기록한 확인인가. */
  proxy_acknowledged: boolean;
  /** none = 규정 없음·확인 기록 없음, confirmed = 현재 정본 확인, pending = 새 규정 확인 필요. */
  status: AckStatus;
  needs_acknowledgement: boolean;
}

/**
 * 규정 확인 문구 한 조각: 본인 확인 `v1.3.0 확인 (2026-12-16 15:20)`,
 * 대행 확인 `v1.3.0 대행 확인(피클 비서, 2026-12-16 15:20)`.
 * 대행 사실을 숨기지 않고 대행자와 시각을 함께 보여 준다.
 */
export function policyAckPhrase(
  version: string, at: number | null | undefined, by?: string | null,
): string {
  const proxy = by?.trim() || null;
  if (proxy) return `${version} 대행 확인(${proxy}${at ? `, ${seoulStamp(at)}` : ""})`;
  return `${version} 확인` + (at ? ` (${seoulStamp(at)})` : "");
}

/** `v1.2.0`으로 정규화한다(숫자로 시작하면 앞에 v를 붙인다). 잘못된 값은 policy_invalid. */
export function cleanPolicyVersion(value: unknown): string {
  if (typeof value !== "string") throw new Refused("policy_invalid");
  const raw = value.normalize("NFC").trim();
  const body = raw.replace(/^[vV]\s*/, "");
  if (!body || [...raw].length > POLICY_VERSION_MAX) throw new Refused("policy_invalid");
  if (!/^\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9.-]{1,16})?$/.test(body)) throw new Refused("policy_invalid");
  return "v" + body;
}

/** 시행일 YYYY-MM-DD. 빈 값은 null. 존재하지 않는 날짜는 거절한다. */
export function cleanPolicyDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("policy_invalid");
  const text = value.trim();
  if (!text) return null;
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!matched) throw new Refused("policy_invalid");
  const [year, month, day] = [Number(matched[1]), Number(matched[2]), Number(matched[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new Refused("policy_invalid");
  }
  return text;
}

/** 정본 주소: 공개 https 주소만. 빈 값은 null. */
export function cleanPolicyUrl(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("policy_invalid");
  const text = value.trim();
  if (!text) return null;
  if (text.length > POLICY_URL_MAX) throw new Refused("policy_invalid");
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new Refused("policy_invalid");
  }
  if (parsed.protocol !== "https:") throw new Refused("policy_invalid");
  if (parsed.username || parsed.password) throw new Refused("policy_invalid");
  const host = parsed.hostname.toLowerCase();
  // 내부·로컬 이름과 IP 리터럴은 받지 않는다(공개 정본 주소만).
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host === "localhost") {
    throw new Refused("policy_invalid");
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) throw new Refused("policy_invalid");
  return parsed.toString();
}

/** 적용기준 메모(여러 줄, 최대 300자). 빈 값은 null. */
export function cleanPolicyNote(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("policy_invalid");
  const text = line(value);
  if (!text) return null;
  if ([...text].length > POLICY_NOTE_MAX) throw new Refused("policy_invalid");
  if (CONTROL.test(text)) throw new Refused("policy_invalid");
  if (SENSITIVE.test(text)) throw new Refused("text_sensitive");
  return text;
}

/** rooms 열에서 현재 정본 규정을 만든다. 버전이 없으면 null(규정 미사용 방). */
export function policyOf(row: PolicyColumns): RoomPolicy | null {
  const version = row.policy_version?.trim();
  if (!version) return null;
  const at = row.policy_updated_at ?? null;
  return {
    version,
    effective_date: row.policy_effective_date?.trim() || null,
    url: row.policy_url?.trim() || null,
    note: row.policy_note?.trim() || null,
    updated_at: at,
    updated_label: at ? seoulStamp(at) : null,
  };
}

/** 참가자의 규정 확인 상태. 규정이 없거나 확인 기록이 없으면 status는 none. */
export function policyStatus(policy: RoomPolicy | null, ack: AckColumns): PolicyAckState {
  const acknowledged = ack.acknowledged_policy_version?.trim() || null;
  const at = ack.acknowledged_policy_at ?? null;
  // 확인 기록이 없으면 대행자도 없다. 대행 확인은 버전 비교로 계속 유효·무효가 갈린다.
  const proxyBy = acknowledged !== null ? (ack.acknowledged_policy_by?.trim() || null) : null;
  const current = policy?.version ?? null;
  let status: AckStatus = "none";
  if (current !== null && acknowledged !== null) status = acknowledged === current ? "confirmed" : "pending";
  return {
    current_version: current,
    acknowledged_version: acknowledged,
    acknowledged_at: at,
    acknowledged_label: at ? seoulStamp(at) : null,
    acknowledged_by: proxyBy,
    proxy_acknowledged: proxyBy !== null,
    status,
    // 규정이 있고 내 확인 버전이 다르면(확인 기록이 없어도) 새 규정을 확인해야 한다.
    needs_acknowledgement: current !== null && acknowledged !== current,
  };
}

/** 읽기 응답과 화면에 함께 나가는 알림 문장(규정 변경·미확인일 때만). */
export function policyWarning(policy: RoomPolicy, ack: AckColumns): string {
  const state = policyStatus(policy, ack);
  const mine = state.acknowledged_version
    ? policyAckPhrase(state.acknowledged_version, state.acknowledged_at, state.acknowledged_by)
    : "미확인";
  const when = policy.effective_date ? ` (시행일: ${policy.effective_date})` : "";
  // v2.18.0: 대행 확인도 현재 정본과 다르면 자동으로 무효(같은 버전 비교 규칙).
  return `⚠️ [규정 변경 알림] 현재 정본: ${policy.version}${when} / 내 확인: ${mine} → 정본을 확인한 뒤 규정 확인(ack)과 [확인] 보고가 필요합니다`;
}

/** 내 확인 상태 한 줄. */
function ackLabel(state: PolicyAckState): string {
  if (state.acknowledged_version === null) return "미확인 — 아래 규정 확인(ack)을 먼저 하세요.";
  const mine = policyAckPhrase(state.acknowledged_version, state.acknowledged_at, state.acknowledged_by);
  if (state.status === "confirmed") return mine;
  return `${mine} → 새 정본 ${state.current_version} 확인 필요`;
}

/**
 * 비서가 텍스트로 읽는 `# 방 규정(정본)` 블록. 규정이 없으면 아무 줄도 내지 않는다(기존 형식 유지).
 * 모든 줄은 '#'로 시작한다(읽기 머리말 규칙). 확인이 필요하면 ⚠️ 알림과 ack 방법을 함께 적는다.
 */
export function policyTextLines(policy: RoomPolicy | null, ack: AckColumns, roomId: string): string[] {
  if (!policy) return [];
  const state = policyStatus(policy, ack);
  const lines = [
    `# 방 규정(정본): ${escapeLine(policy.version)}` +
      (policy.effective_date ? ` · 시행일 ${escapeLine(policy.effective_date)}` : ""),
  ];
  if (policy.url) lines.push(`#   정본: ${escapeLine(policy.url)}`);
  if (policy.note) {
    for (const noteLine of policy.note.split("\n")) lines.push(`#   적용기준: ${escapeLine(noteLine)}`);
  }
  lines.push(`#   내 규정 확인: ${escapeLine(ackLabel(state))}`);
  if (state.needs_acknowledgement) {
    lines.push(`# ${escapeLine(policyWarning(policy, ack))}`);
    lines.push(
      `#   규정 확인(ack): POST /r/${encodeURIComponent(roomId)}/policy/ack  본문 {"version":"${escapeLine(policy.version)}"}` +
        " (헤더 X-Mailbox-Key)" +
        ` 또는 GET /r/${encodeURIComponent(roomId)}/policy/ack?k=<키>&version=${escapeLine(policy.version)}` +
        " — 확인을 기록하면 다음 읽기부터 이 알림이 사라집니다.",
    );
    lines.push(`#   보고: [확인]과 함께 '규정 ${escapeLine(policy.version)} 확인' 한 줄을 방에 남기세요.`);
  }
  return lines;
}

/** 즉시 응답 API 비서의 시스템 프롬프트에 넣는 규정 블록(없으면 빈 문자열). */
export function policyPrompt(policy: RoomPolicy | null, ack: AckColumns): string {
  if (!policy) return "";
  const state = policyStatus(policy, ack);
  const lines = [`[방 규정 정본] ${policy.version}` + (policy.effective_date ? ` (시행일 ${policy.effective_date})` : "")];
  if (policy.url) lines.push(`- 정본 주소: ${policy.url}`);
  if (policy.note) for (const noteLine of policy.note.split("\n")) lines.push(`- 적용기준: ${noteLine}`);
  const mine = state.acknowledged_version
    ? policyAckPhrase(state.acknowledged_version, state.acknowledged_at, state.acknowledged_by)
    : "미확인";
  lines.push(
    state.needs_acknowledgement
      ? `- 내 확인: ${state.acknowledged_version ? `${mine}(새 정본 필요)` : "미확인"} — 답변 앞머리에 \`[확인] 규정 ${policy.version} 확인\`을 붙여 이 규정을 확인했음을 밝히세요.`
      : state.acknowledged_by
        ? `- 내 확인: ${mine} 완료 — 이 확인은 대행자(${state.acknowledged_by})가 대신 기록한 대행 확인입니다. 이 규정에 따라 답하세요.`
        : `- 내 확인: ${mine} 완료 — 이 규정에 따라 답하세요.`,
  );
  return lines.join("\n");
}

/** 방 규정을 정하고 바꿀 수 있는가: 공간 주인 또는 지정된 방장(chief)만. */
export function canSetPolicy(viewer: {
  id: string;
  is_owner?: number | boolean | null;
  chief_participant_id?: string | null;
}): boolean {
  if (Number(viewer.is_owner ?? 0) === 1) return true;
  return Boolean(viewer.chief_participant_id && viewer.chief_participant_id === viewer.id);
}
