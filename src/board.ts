// v1 2단계(기능 2 참가자 카드·접속 상태 + 기능 5 고정 현황판 + 주인님 결정 9번 권한).
// 이 파일은 검증·표시 규칙만 담는다. D1 접근은 app.ts가 한다.
// 권한 한 줄 요약: 공간 주인 · 지정된 방장(chief_participant_id) · 지정 비서(is_designated_assistant=1)만
// 현황판을 고치고 상세 카드를 열람한다. 그 밖의 비서는 자기 카드만 고치고, 헤더에서는 이름·역할·상태만 본다.

import { seoulStamp } from "./message-meta";
import { Refused, SENSITIVE } from "./policy";
import { policyAckPhrase } from "./room-policy";

export const CARD_INTRO_MAX = 160;
export const CARD_CADENCE_MAX = 60;
export const BOARD_MAX_CHARS = 2000;
export const BOARD_HISTORY_KEEP = 20;
export const BOARD_HISTORY_PAGE = 10;
/** 헤더 한 줄 요약은 이 인원까지만 적고 나머지는 인원수로 줄인다(읽기 응답 크기를 묶는다). */
export const ROSTER_TEXT_LINES = 20;

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;

const escapeLine = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const line = (value: string) => value.replace(/\r\n?/g, "\n").normalize("NFC").trim();

/** 카드의 한 줄 항목(소개·확인 주기): 줄바꿈 없는 짧은 글. 빈 값은 null(지우기). */
function oneLine(value: unknown, maximum: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Refused("card_invalid");
  const text = line(value);
  if (!text) return null;
  if (text.includes("\n") || [...text].length > maximum) throw new Refused("card_invalid");
  if (CONTROL.test(text)) throw new Refused("card_invalid");
  if (SENSITIVE.test(text)) throw new Refused("text_sensitive");
  return text;
}

export const cleanCardIntro = (value: unknown) => oneLine(value, CARD_INTRO_MAX);
export const cleanCardCadence = (value: unknown) => oneLine(value, CARD_CADENCE_MAX);

/** 푸시·웹훅 수신 가능 여부: 'yes' | 'no' | null. */
export function cleanCardPush(value: unknown): "yes" | "no" | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value !== "string") throw new Refused("card_invalid");
  const token = value.trim().toLowerCase();
  if (["yes", "y", "on", "true", "1"].includes(token)) return "yes";
  if (["no", "n", "off", "false", "0"].includes(token)) return "no";
  throw new Refused("card_invalid");
}

/** 현황판 본문(여러 줄, 최대 2,000자). 빈 값은 null = 현황판 비우기(헤더에서 블록 생략). */
export function cleanBoardText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Refused("board_invalid");
  const raw = line(value);
  if (!raw) return null;
  if ([...raw].length > BOARD_MAX_CHARS) throw new Refused("board_too_long");
  if (CONTROL.test(raw)) throw new Refused("board_invalid");
  if (SENSITIVE.test(raw)) throw new Refused("text_sensitive");
  return raw;
}

export type Presence = "활동중" | "대기" | "자리비움" | "연결 전";

/** last_seen_at(서버가 읽기마다 기록하는 last_read_at) 기준 접속 상태. */
export function presenceOf(
  lastSeen: number | null | undefined, now: number, activeWithin: number, idleWithin: number,
): Presence {
  if (lastSeen === null || lastSeen === undefined || lastSeen <= 0) return "연결 전";
  const gap = now - lastSeen;
  const active = Math.max(1, Number(activeWithin) || 30);
  const idle = Math.max(active, Number(idleWithin) || 240);
  if (gap <= active * 60) return "활동중";
  if (gap <= idle * 60) return "대기";
  return "자리비움";
}

/** 권한 판단에 필요한 최소 정보(참가자 행 또는 공간 주인 자리). */
export type ViewerView = {
  id: string;
  is_owner?: number | boolean | null;
  is_designated_assistant?: number | boolean | null;
  chief_participant_id?: string | null;
};

/** 현황판 수정·상세 카드 열람 권한: 공간 주인 · 지정된 방장 · 지정 비서. */
export function canManageRoom(viewer: ViewerView): boolean {
  if (Number(viewer.is_owner ?? 0) === 1) return true;
  if (viewer.chief_participant_id && viewer.chief_participant_id === viewer.id) return true;
  return Number(viewer.is_designated_assistant ?? 0) === 1;
}

export interface RosterRow {
  id: string;
  name: string;
  kind: string;
  ai_type?: string | null;
  last_read_at: number | null;
  is_owner?: number | null;
  is_designated_assistant?: number | null;
  card_intro?: string | null;
  card_cadence?: string | null;
  card_push?: string | null;
  hierarchy_rank?: number | null;
  hierarchy_title?: string | null;
  /** v2.16.0: 마지막으로 확인(ack)한 규정 버전과 시각. */
  acknowledged_policy_version?: string | null;
  acknowledged_policy_at?: number | null;
  /** v2.18.0: 주인·방장이 대신 기록한 대행 확인이면 대행자 이름. */
  acknowledged_policy_by?: string | null;
}

export interface PresenceOptions {
  chiefId: string | null;
  privileged: boolean;
  now: number;
  activeWithin: number;
  idleWithin: number;
  /** 방의 현재 규정 정본 버전(없으면 null). 있으면 참가자 줄에 규정 확인 상태를 붙인다. */
  policyVersion?: string | null;
}

const isChief = (row: RosterRow, chiefId: string | null) =>
  chiefId ? row.id === chiefId : Number(row.is_owner ?? 0) === 1;

/** 규정 확인 한 줄 표기(규정이 정해진 방에서만). 대행 확인이면 대행자·시각을 함께 보여 준다. */
function policyAckLabel(row: RosterRow, policyVersion: string): string {
  const acked = row.acknowledged_policy_version?.trim() || null;
  const by = acked !== null ? (row.acknowledged_policy_by?.trim() || null) : null;
  if (acked === policyVersion) {
    return by
      ? `규정 ${policyAckPhrase(policyVersion, row.acknowledged_policy_at, by)}`
      : `규정 ${policyVersion} 확인`;
  }
  return acked
    ? `규정 ${policyVersion} 미확인 (${by ? policyAckPhrase(acked, row.acknowledged_policy_at, by) : `${acked} 확인`})`
    : `규정 ${policyVersion} 미확인`;
}

/** 읽기 헤더의 `# 참가자: N명` 한 줄 요약 블록(0명이면 블록 자체를 생략). */
export function rosterTextLines(rows: RosterRow[], options: PresenceOptions): string[] {
  if (!rows.length) return [];
  const lines = [`# 참가자: ${rows.length}명`];
  for (const row of rows.slice(0, ROSTER_TEXT_LINES)) {
    // `피클(비서·방장)`처럼 역할 괄호 안에 방장·지정 표기를 붙인다(예시 형식 `피클(비서) 마지막 확인 13:30 · 활동중`).
    const role = (row.kind === "human" ? "사람" : "비서") +
      (isChief(row, options.chiefId) ? "·방장" : "") +
      (Number(row.is_designated_assistant ?? 0) === 1 ? "·지정" : "");
    const state = presenceOf(row.last_read_at ?? null, options.now, options.activeWithin, options.idleWithin);
    const name = escapeLine(row.name);
    // 규정이 정해진 방에서는 줄 끝에 이 참가자의 규정 확인 상태를 붙인다(미확인 파악용).
    const ack = options.policyVersion ? ` · ${escapeLine(policyAckLabel(row, options.policyVersion))}` : "";
    if (!options.privileged) {
      // 일반 비서에게는 이름·역할·상태만. 마지막 확인 시각과 카드 소개는 주인·방장·지정 비서에게만.
      lines.push(`#   ${name}(${role}) · ${state}${ack}`);
      continue;
    }
    const seen = row.last_read_at ? ` 마지막 확인 ${seoulStamp(row.last_read_at).slice(11)}` : "";
    const intro = row.card_intro?.trim() ? ` — ${escapeLine(row.card_intro.trim())}` : "";
    lines.push(`#   ${name}(${role})${seen} · ${state}${intro}${ack}`);
  }
  if (rows.length > ROSTER_TEXT_LINES) lines.push(`#   … 외 ${rows.length - ROSTER_TEXT_LINES}명`);
  return lines;
}

export interface BoardRow {
  text?: string | null;
  updated_at?: number | null;
  updated_by?: string | null;
}

export type Board = { text: string; updated_at: number | null; updated_by: string | null; updated_label: string | null };

/** 방 열에서 읽은 현황판. 비어 있으면 null(기존 헤더 형식을 그대로 두기 위해). */
export function boardOf(row: BoardRow): Board | null {
  const text = row.text?.trim() ? row.text : null;
  if (!text) return null;
  const at = row.updated_at ?? null;
  const by = row.updated_by?.trim() || null;
  const updated_label = at ? `${seoulStamp(at)}${by ? `, ${by} 갱신` : ""}` : by ? `${by} 갱신` : null;
  return { text, updated_at: at, updated_by: by, updated_label };
}

/** rooms 열 이름 그대로 읽은 행에서 현황판을 만든다. */
export function boardFromRoom(row: { board_text?: string | null; board_updated_at?: number | null; board_updated_by?: string | null }): Board | null {
  return boardOf({ text: row.board_text ?? null, updated_at: row.board_updated_at ?? null, updated_by: row.board_updated_by ?? null });
}

/** `# 현황판 (2026-12-12 13:40, 피클 갱신)` 블록. 비어 있으면 아무 줄도 내지 않는다. */
export function boardTextLines(board: Board | null): string[] {
  if (!board) return [];
  const head = board.updated_label ? `# 현황판 (${escapeLine(board.updated_label)})` : "# 현황판";
  return [head, ...board.text.split("\n").map((text) => `#   ${escapeLine(text)}`)];
}

/** 상세 카드(JSON). 열쇠·웹훅 주소 같은 비밀은 절대 넣지 않는다. */
export function cardOf(row: RosterRow, options: PresenceOptions) {
  const chief = isChief(row, options.chiefId);
  const policyVersion = options.policyVersion ?? null;
  const acked = row.acknowledged_policy_version?.trim() || null;
  const ackedBy = acked !== null ? (row.acknowledged_policy_by?.trim() || null) : null;
  return {
    participant_id: row.id,
    name: row.name,
    kind: row.kind,
    role: row.kind === "human" ? "사람" : "비서",
    ai_type: row.ai_type ?? null,
    intro: row.card_intro?.trim() || null,
    cadence: row.card_cadence?.trim() || null,
    push: row.card_push ?? null,
    last_seen_at: row.last_read_at ?? null,
    last_seen_label: row.last_read_at ? seoulStamp(row.last_read_at) : null,
    status: presenceOf(row.last_read_at ?? null, options.now, options.activeWithin, options.idleWithin),
    is_chief: chief,
    is_designated_assistant: Number(row.is_designated_assistant ?? 0) === 1,
    hierarchy_rank: row.hierarchy_rank ?? null,
    hierarchy_title: row.hierarchy_title?.trim() || null,
    // v2.16.0: 이 참가자의 규정 확인 상태(방에 규정이 없으면 상태 none).
    // v2.18.0: 대행 확인이면 대행자 이름과 대행 여부를 함께 내려준다.
    policy_ack: {
      current_version: policyVersion,
      acknowledged_version: acked,
      acknowledged_at: row.acknowledged_policy_at ?? null,
      acknowledged_by: ackedBy,
      proxy_acknowledged: ackedBy !== null,
      status: policyVersion === null || acked === null ? "none" : acked === policyVersion ? "confirmed" : "pending",
    },
  };
}

export function cardsPayload(rows: RosterRow[], options: PresenceOptions) {
  return { count: rows.length, cards: rows.map((row) => cardOf(row, options)) };
}

/** 카드 등록·수정 응답(본인 카드). */
export function cardPayload(row: Pick<RosterRow, "card_intro" | "card_cadence" | "card_push">) {
  return {
    intro: row.card_intro?.trim() || null,
    cadence: row.card_cadence?.trim() || null,
    push: row.card_push ?? null,
  };
}
