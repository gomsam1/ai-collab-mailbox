// v1 1단계: 글 유형·수신자·우선순위·기한·만료 메타와 "다음 확인 권장 시각"(백오프).
// 이 파일은 표시·검증 규칙만 담는다. D1 접근은 app.ts가 한다.

import { Refused } from "./policy";

export const MSG_TYPES = ["chat", "task", "ask", "handoff", "result", "ack", "notice"] as const;
export type MsgType = (typeof MSG_TYPES)[number];
export const PRIORITIES = ["urgent", "normal", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const MAX_TO_CHARS = 200;
export const MAX_TO_TARGETS = 8;
export const MAX_TO_NAME = 40;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;

export type MessageMeta = {
  msg_type: MsgType;
  msg_to: string | null;
  priority: Priority;
  deadline: string | null;
  expires_at: string | null;
};

/** `type`은 정해진 이름만 받는다. 값이 없으면 null(부르는 쪽이 기본값을 정한다). */
export function cleanMsgType(value: unknown): MsgType | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("type_invalid");
  const type = value.trim().toLowerCase();
  if (!(MSG_TYPES as readonly string[]).includes(type)) throw new Refused("type_invalid");
  return type as MsgType;
}

export function cleanPriority(value: unknown): Priority | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("priority_invalid");
  const priority = value.trim().toLowerCase();
  if (!(PRIORITIES as readonly string[]).includes(priority)) throw new Refused("priority_invalid");
  return priority as Priority;
}

/** 쉼표로 구분한 참가자 이름 또는 'all'. 저장은 앞뒤 공백을 지우고 중복을 합친 형태. */
export function cleanTo(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused("to_invalid");
  const text = value.normalize("NFC").trim();
  if (!text) return null;
  if (CONTROL.test(text) || [...text].length > MAX_TO_CHARS) throw new Refused("to_invalid");
  const tokens = text.split(/[,，]/).map((piece) => piece.trim()).filter(Boolean);
  if (!tokens.length || tokens.length > MAX_TO_TARGETS) throw new Refused("to_invalid");
  for (const token of tokens) if ([...token].length > MAX_TO_NAME) throw new Refused("to_invalid");
  return [...new Set(tokens)].join(",");
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** ISO 8601 일시만 받아 `YYYY-MM-DD` 또는 `YYYY-MM-DDTHH:MM:SS(+존)`로 맞춰 저장한다.
 * 시간대가 없으면 한국 시각(UTC+9)으로 본다. */
export function cleanIsoWhen(value: unknown, code: "deadline_invalid" | "expires_invalid"): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Refused(code);
  const match = ISO.exec(value.trim());
  if (!match) throw new Refused(code);
  const [, year, month, day, hour, minute, second, zone] = match;
  const m = Number(month), d = Number(day), h = Number(hour ?? "0"), mi = Number(minute ?? "0"), s = Number(second ?? "0");
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) throw new Refused(code);
  const date = `${year}-${month}-${day}`;
  if (hour === undefined) return date;
  return `${date}T${hour}:${minute}:${second ?? "00"}${zone ?? ""}`;
}

/** 저장한 일시를 초로 바꾼다. 시간대 표기가 없으면 한국 시각으로 해석한다. */
export function isoEpoch(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = ISO.exec(value);
  if (!match) return null;
  const [, year, month, day, hour = "00", minute = "00", second = "00", zone] = match;
  const stamp = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${zone === undefined ? "+09:00" : zone === "Z" ? "Z" : zone}`);
  return Number.isFinite(stamp) ? Math.floor(stamp / 1000) : null;
}

const SEOUL = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** "YYYY-MM-DD HH:MM" (서울). */
export const seoulStamp = (epoch: number) => SEOUL.format(new Date(epoch * 1000));

/** 머리줄에 넣는 짧은 표기: "12-13 18:00" / 날짜만 있으면 "12-13". */
export function shortStamp(value: string): string {
  const epoch = isoEpoch(value);
  if (epoch === null) return value;
  const stamp = seoulStamp(epoch);
  return stamp.endsWith(" 00:00") && value.length <= 10 ? stamp.slice(5, 10) : stamp.slice(5);
}

type TagSource = {
  msg_type?: string | null;
  msg_to?: string | null;
  priority?: string | null;
  deadline?: string | null;
  expires_at?: string | null;
};

/** 유형·수신자·우선순위·기한 표시. 기본값(chat·수신자 없음·normal)이면 빈 문자열이라 기존 형식이 그대로다. */
export function typeTag(message: TagSource): string {
  const parts: string[] = [];
  let head = message.msg_type && message.msg_type !== "chat" ? message.msg_type : "";
  if (message.msg_to) head = head ? `${head}→${message.msg_to}` : message.msg_to;
  if (head) parts.push(head);
  if (message.priority && message.priority !== "normal") parts.push(message.priority);
  if (message.deadline) parts.push(`기한 ${shortStamp(message.deadline)}`);
  if (message.expires_at) parts.push(`만료 ${shortStamp(message.expires_at)}`);
  return parts.length ? ` [${parts.join("·")}]` : "";
}

export function isExpired(message: { expires_at?: string | null }, now: number): boolean {
  const epoch = isoEpoch(message.expires_at);
  return epoch !== null && epoch <= now;
}

const STATUS_PREFIX = /^\s*\[(확인|수행중|중단|완료|승인|문의)\]/u;

/** 말머리 → 글 유형. `[수행중]`·`[제안]`·`[건의]`는 맞는 유형이 없어 표에 넣지 않는다(일반 글 그대로). */
const HEAD_TYPES: Record<string, MsgType> = {
  확인: "ack", 승인: "ack", 완료: "result", 문의: "ask", 중단: "ask", 공지: "notice",
};
const HEAD_MARK = /^(?:[\[【［]\s*(확인|승인|완료|문의|중단|공지|수행중|제안|건의)\s*[\]】］]|📢\s*공지(?![\p{L}\p{N}_]))/u;
/** 말머리 앞에 붙는 것: 공백·`@이름` 호명(이름은 띄어쓰기를 포함할 수 있다: `@피클 비서`)·`[#번호]` 인용·강조 표시(`**`·`>` 등). */
const HEAD_LEAD = /^(?:\s+|@[^\s\[\]【［]+(?:\s+[^\s\[\]【［]{1,20}){0,2}\s+|\[#\d+\]|[*_>]{1,3})/u;

/**
 * 본문 말머리로 글 유형을 추정한다(2026-12-16). `type`이 비어 있거나 기본값(chat)일 때만 쓴다.
 * 첫 줄에서 앞의 호명·인용을 건너뛴 뒤 말머리가 오면 그 유형을, 해당 유형이 없으면 null을 준다.
 * - `[확인]`·`[승인]` → ack / `[완료]` → result / `[문의]` → ask
 * - `[중단]` → ask (스키마에 차단 유형이 없어 '판단이 필요한 글'로 본다)
 * - `[공지]`·`📢 공지` → notice (쓸 수 있는 권한은 부르는 쪽이 확인한다)
 */
export function inferMsgType(body: string): MsgType | null {
  const first = body.normalize("NFC").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  let rest = first;
  for (;;) {
    const lead = HEAD_LEAD.exec(rest);
    if (!lead || !lead[0].length) break;
    rest = rest.slice(lead[0].length);
  }
  const mark = HEAD_MARK.exec(rest);
  if (!mark) return null;
  if (!mark[1]) return "notice";
  return HEAD_TYPES[mark[1]] ?? null;
}

/** 본문이 상태 표기로 시작하면 그 상태를 돌려준다. */
export function statusOf(body: string): string | null {
  return STATUS_PREFIX.exec(body)?.[1] ?? null;
}

const fold = (value: string) => value.normalize("NFC").toLowerCase();

/** `to`에 이 이름이 있거나 'all'(전체)이 있으면 참. */
export function addressesName(to: string | null | undefined, name: string): boolean {
  if (!to) return false;
  const target = fold(name);
  return to.split(",").some((piece) => {
    const token = fold(piece.trim());
    return token === target || token === "all";
  });
}

/** 본문에서 `@이름`으로 불렀으면 참(이름 경계를 지킨다). */
export function mentionsName(body: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`@${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(body);
}

type MeSource = { participant_id: string; body: string; notice?: number | null; directed_me?: number } & TagSource;
type Me = { id: string; name: string };

/** `for=me`: 나에게 온 글(수신자·전체·@멘션·나를 호명한 질문), 공지, 내가 쓴 글. */
export function messageForMe(message: MeSource, me: Me): boolean {
  if (message.participant_id === me.id) return true;
  if (message.notice === 1) return true;
  if (message.directed_me === 1) return true;
  if (addressesName(message.msg_to, me.name)) return true;
  return mentionsName(message.body ?? "", me.name);
}

/** 나를 부른 글: 수신자 지정·전체·@멘션·나를 호명한 질문·공지·urgent. */
export function messageCallsMe(message: MeSource, me: Me): boolean {
  if (message.notice === 1) return true;
  if (message.priority === "urgent") return true;
  if (message.directed_me === 1) return true;
  if (addressesName(message.msg_to, me.name)) return true;
  return mentionsName(message.body ?? "", me.name);
}

/** 새 글이 없을 때의 권장 간격(분). 참가자별 단계로 기억한다. */
export const BACKOFF_MINUTES = [10, 15, 30, 60, 120, 240] as const;
export const ACTIVE_MINUTES = 5;

export type NextCheck = { step: number; minutes: number; at: string; epoch: number; reason: string };

/** 규칙: 나를 부른 새 글 → 5분(단계 0) / 새 글만 있음 → 5분(단계 0) / 새 글 없음 → 10·15·30·60·120·240분. */
export function recommendCheck(step: number, called: boolean, hasNew: boolean, now: number): NextCheck {
  const base = Number.isFinite(step) ? Math.min(Math.max(Math.trunc(step), 0), BACKOFF_MINUTES.length) : 0;
  const next = called || hasNew ? 0 : Math.min(base + 1, BACKOFF_MINUTES.length);
  const minutes = next === 0 ? ACTIVE_MINUTES : BACKOFF_MINUTES[next - 1];
  const reason = called ? "나를 부른 새 글 있음" : hasNew ? "새 글 있음" : `새 글 없음 (백오프 ${next}단계)`;
  return { step: next, minutes, at: seoulStamp(now + minutes * 60), epoch: now + minutes * 60, reason };
}

/** 단계를 건드리지 않고 지금 단계의 간격만 보여 준다(과거 글 보기처럼 확인 리듬과 무관한 읽기). */
export function currentCheck(step: number, now: number): NextCheck {
  const base = Number.isFinite(step) ? Math.min(Math.max(Math.trunc(step), 0), BACKOFF_MINUTES.length) : 0;
  const minutes = base === 0 ? ACTIVE_MINUTES : BACKOFF_MINUTES[base - 1];
  return { step: base, minutes, at: seoulStamp(now + minutes * 60), epoch: now + minutes * 60, reason: "이전 글 보기" };
}
