// v1 3단계(기능 4: 작업 맡기 표시). A2A 작업의 수명주기 상태·표시 규칙만 담는다. D1 접근은 app.ts가 한다.
// 흐름: type=task 글이 올라오면 접수(received) → 한 비서가 맡으면 맡음(claimed) → 진행중(in_progress)
//      → 주인 결정이 필요하면 입력대기(waiting_input) → 완료(completed)·실패(failed)·취소(canceled).
// 맡은 뒤 rooms.task_lease_hours(기본 2시간) 안에 진전 보고가 없으면 '맡기 만료 가능'으로 표시만 하고,
// 자동 해제는 하지 않는다. 표시된 작업은 다른 비서가 가져갈 수 있다.

import { shortStamp, statusOf } from "./message-meta";
import { Refused } from "./policy";

export const TASK_STATUSES = [
  "received", "claimed", "in_progress", "waiting_input", "completed", "failed", "canceled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const CLOSED_TASK_STATUSES: readonly TaskStatus[] = ["completed", "failed", "canceled"];
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["received", "claimed", "in_progress", "waiting_input"];

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  received: "접수", claimed: "맡음", in_progress: "진행중", waiting_input: "입력대기",
  completed: "완료", failed: "실패", canceled: "취소",
};

export const TASK_LEASE_HOURS_DEFAULT = 2;
export const TASK_LEASE_HOURS_MIN = 1;
export const TASK_LEASE_HOURS_MAX = 720;
/** 헤더에 적는 작업 제목 한 줄 길이(넘으면 잘라 …). */
export const TASK_TITLE_MAX = 60;
/** 읽기 헤더에 적는 진행 중 작업 줄 수(나머지는 '… 외 N건'). */
export const TASK_HEADER_LINES = 8;
/** 읽기 한 번에 작업 표를 읽는 최대 행 수(진행 중 목록 + 전체 건수). */
export const TASK_READ_ROWS = TASK_HEADER_LINES + 1;
/** 그 조회의 사용량 추정치(읽기 비용에 더한다). */
export const TASK_ROW_COST = 14;
/** 목록 API가 한 번에 돌려주는 작업 수(끝난 작업 포함). */
export const TASK_LIST_LIMIT = 20;

/** 작업을 맡고 상태를 바꾸는 명령. `/send?type=` 값으로도 받는다. */
export const TASK_ACTIONS = ["claim", "release", "progress", "waiting_input", "complete", "fail", "cancel"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

/** 본문 상태 표기 → 작업 상태. `[확인]`은 작업을 맡는 뜻, `[승인]`은 작업 상태와 무관하다. */
export const TASK_MARKER_STATUS: Record<string, TaskStatus> = {
  확인: "claimed", 수행중: "in_progress", 문의: "waiting_input", 완료: "completed", 중단: "canceled",
};

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;

const escapeLine = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 작업 글 본문의 첫 줄을 한 줄 제목으로 줄인다(제어 문자는 버리고, 길면 …). */
export function taskTitle(body: string | null | undefined): string {
  const raw = (body ?? "").replace(/\r\n?/g, "\n").normalize("NFC");
  const first = raw.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const clean = first.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  const chars = [...clean];
  if (chars.length <= TASK_TITLE_MAX) return clean;
  return chars.slice(0, TASK_TITLE_MAX - 1).join("") + "…";
}

/** `task=<글번호>`: 1 이상의 정수만 받는다. */
export function cleanTaskId(value: unknown): number {
  if (value === null || value === undefined || value === "") throw new Refused("task_invalid");
  const raw = typeof value === "number" ? String(value) : value;
  if (typeof raw !== "string" || !/^[1-9]\d{0,15}$/.test(raw.trim())) throw new Refused("task_invalid");
  const id = Number(raw.trim());
  if (!Number.isSafeInteger(id)) throw new Refused("task_invalid");
  return id;
}

/** 방 설정 `task_lease_hours`: 1~720시간. */
export function cleanLeaseHours(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) ||
      value < TASK_LEASE_HOURS_MIN || value > TASK_LEASE_HOURS_MAX) throw new Refused("task_lease_invalid");
  return value;
}

/** 저장된(또는 아직 없는) 임대 시간을 안전한 범위로 읽는다. */
export function leaseHoursOf(value: number | null | undefined): number {
  const hours = Number(value ?? TASK_LEASE_HOURS_DEFAULT);
  if (!Number.isFinite(hours)) return TASK_LEASE_HOURS_DEFAULT;
  return Math.min(TASK_LEASE_HOURS_MAX, Math.max(TASK_LEASE_HOURS_MIN, Math.trunc(hours)));
}

/** 읽기 헤더·목록에 쓰는 작업 행(글 본문·기한을 함께 읽은 것). */
export interface TaskRow {
  message_id: number;
  status: string;
  assignee_participant_id?: string | null;
  assignee_name?: string | null;
  claimed_at?: number | null;
  last_progress_at?: number | null;
  closed_at?: number | null;
  created_at: number;
  updated_at: number;
  body?: string | null;
  message_created_at?: number | null;
  deadline?: string | null;
}

export const isClosedStatus = (status: string | null | undefined): boolean =>
  CLOSED_TASK_STATUSES.includes(status as TaskStatus);

const leaseBase = (row: TaskRow): number | null => {
  const value = row.last_progress_at ?? row.claimed_at ?? null;
  return typeof value === "number" && value > 0 ? value : null;
};

/** 맡은 뒤 임대 시간 안에 진전 보고가 없었는가(표시만 하고 자동 해제는 하지 않는다). */
export function leaseExpired(row: TaskRow, now: number, leaseHours: number): boolean {
  if (isClosedStatus(row.status)) return false;
  if (!row.assignee_participant_id) return false;
  const base = leaseBase(row);
  if (base === null) return false;
  return base + leaseHoursOf(leaseHours) * 3600 <= now;
}

export type TaskView = {
  id: number;
  status: TaskStatus;
  status_label: string;
  title: string;
  assignee_participant_id: string | null;
  assignee_name: string | null;
  claimed_at: number | null;
  last_progress_at: number | null;
  closed_at: number | null;
  created_at: number;
  deadline: string | null;
  lease_hours: number;
  lease_expired: boolean;
  closed: boolean;
  /** 이 작업을 지금 가져갈 수 있는가(담당 없음·내 담당·맡기 만료). */
  can_take: boolean;
  is_mine: boolean;
};

export function taskView(
  row: TaskRow, now: number, leaseHours: number, me?: { id?: string | null } | null,
): TaskView {
  const status = (TASK_STATUSES as readonly string[]).includes(row.status) ? row.status as TaskStatus : "received";
  const hours = leaseHoursOf(leaseHours);
  const expired = leaseExpired(row, now, hours);
  const assignee = row.assignee_participant_id ?? null;
  const mine = Boolean(assignee && me?.id && assignee === me.id);
  const closed = isClosedStatus(status);
  return {
    id: row.message_id,
    status,
    status_label: TASK_STATUS_LABEL[status],
    title: taskTitle(row.body),
    assignee_participant_id: assignee,
    assignee_name: row.assignee_name ?? null,
    claimed_at: row.claimed_at ?? null,
    last_progress_at: row.last_progress_at ?? null,
    closed_at: row.closed_at ?? null,
    created_at: row.message_created_at ?? row.created_at,
    deadline: row.deadline ?? null,
    lease_hours: hours,
    lease_expired: expired,
    closed,
    can_take: !closed && (!assignee || mine || expired),
    is_mine: mine,
  };
}

/** `#28 우편함 기능 추가 (담당: 피클 · 진행중 · 기한 12-13 18:00)` — 헤더 한 줄의 본문 부분. */
export function taskLine(t: TaskView): string {
  const who = t.assignee_name ? escapeLine(t.assignee_name) : "없음";
  const parts = [`담당: ${who}`, t.lease_expired ? `${t.status_label} · 맡기 만료 가능` : t.status_label];
  if (t.status === "waiting_input" && !t.closed) parts.push("주인 결정 필요");
  if (t.deadline) parts.push(`기한 ${shortStamp(t.deadline)}`);
  return `#${t.id} ${escapeLine(t.title)} (${parts.join(" · ")})`;
}

/** 읽기 헤더의 `# 진행 중 작업: N건` 블록. 진행 중 작업이 없으면 아무 줄도 내지 않는다(기존 형식 유지). */
export function taskHeaderLines(tasks: TaskView[], total = tasks.length): string[] {
  const active = tasks.filter((task) => !task.closed);
  if (!active.length) return [];
  const lines = [`# 진행 중 작업: ${total}건`];
  for (const task of active.slice(0, TASK_HEADER_LINES)) lines.push(`#   ${taskLine(task)}`);
  if (total > Math.min(active.length, TASK_HEADER_LINES)) {
    lines.push(`#   … 외 ${total - Math.min(active.length, TASK_HEADER_LINES)}건`);
  }
  return lines;
}

/** 말풍선·목록에 붙는 상태 배지 문구: `접수` / `맡음·피클` / `진행중·피클` / `입력대기` / `완료`. */
export function taskBadgeLabel(t: Pick<TaskView, "status_label" | "assignee_name" | "lease_expired" | "status">): string {
  const who = t.assignee_name ?? "";
  const base = t.assignee_name && ["claimed", "in_progress"].includes(t.status)
    ? `${t.status_label}·${who}`
    : t.status_label;
  return t.lease_expired ? `${base} · 만료 가능` : base;
}

/** 글 한 건에 붙는 작업 정보(JSON). 작업 글이 아니면 null. */
export type TaskMessageFields = {
  /** 글 번호 = 작업 번호(room_tasks.message_id). */
  id?: number | null;
  task_status?: string | null;
  task_assignee_name?: string | null;
  task_claimed_at?: number | null;
  task_last_progress_at?: number | null;
  task_created_at?: number | null;
};

export function messageTask(
  message: TaskMessageFields, now: number, leaseHours: number, me?: { id?: string | null } | null,
): ReturnType<typeof taskView> | null {
  if (!message.task_status) return null;
  return taskView({
    message_id: Number(message.id ?? 0) || 0, status: message.task_status,
    assignee_name: message.task_assignee_name ?? null,
    claimed_at: message.task_claimed_at ?? null,
    last_progress_at: message.task_last_progress_at ?? null,
    created_at: message.task_created_at ?? 0,
    updated_at: 0,
  }, now, leaseHours, { id: me?.id ?? null });
}

/** 본문이 상태 표기로 시작하면 그에 맞는 작업 상태(작업 상태와 무관한 `[승인]`은 null). */
export function markerStatusOf(body: string): TaskStatus | null {
  const marker = statusOf(body);
  return marker ? TASK_MARKER_STATUS[marker] ?? null : null;
}

/** 본문에서 가리킨 글 번호(`#28`) 후보. 작업 표에 있는 것만 골라 쓰므로 최대 5개까지만 본다. */
export function referencedIds(body: string): number[] {
  const ids: number[] = [];
  for (const match of body.matchAll(/#(\d{1,15})/g)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    if (ids.length >= 5) break;
  }
  return ids;
}

/** `/send`·`/api`의 type 값이 작업 명령인가. */
export function taskActionOf(value: unknown): TaskAction | null {
  if (typeof value !== "string") return null;
  const action = value.trim().toLowerCase();
  return (TASK_ACTIONS as readonly string[]).includes(action) ? action as TaskAction : null;
}

/** 이미 다른 비서가 맡은 작업(409). 지금 담당자와 상태를 함께 알려 준다. */
export class TaskConflict extends Refused {
  constructor(readonly detail: {
    message_id: number; assignee: string | null; status: TaskStatus; label: string;
  }) {
    super("task_taken");
  }
}
