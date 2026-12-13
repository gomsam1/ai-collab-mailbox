// 방 대화 검색·상태 필터 (v2.12.0)
// - 순수 함수만 둔다(DOM 없음). 화면은 app.js가 그리고, 규칙은 여기서 한 곳에 모아 시험한다.
// - 글 하나의 '일한 상태'는 서버가 준 값만으로 판단한다: status(본문 상태 표기), task(작업 상태),
//   그리고 이미 받아 둔 질문별 답변 상태(질문이 있는 글만).

export const MSG_FILTERS = [
  { id: "all", label: "전체" },
  { id: "pending", label: "대기·미완료" },
  { id: "active", label: "진행중" },
  { id: "done", label: "완료" },
];

const FILTER_IDS = new Set(MSG_FILTERS.map((f) => f.id));

// 작업 상태(room_tasks): 접수·맡음·진행중·입력대기·완료·실패·취소
const TASK_DONE = new Set(["completed"]);
const TASK_ACTIVE = new Set(["claimed", "in_progress"]);
// 입력대기(waiting_input)는 '누군가의 결정을 기다리는' 상태라 대기·미완료로 센다.
const TASK_PENDING = new Set(["received", "waiting_input", "failed", "canceled"]);

// 글 본문 상태 표기(server statusOf)
const STATUS_DONE = new Set(["완료", "승인"]);
const STATUS_ACTIVE = new Set(["확인", "수행중"]);
const STATUS_PENDING = new Set(["문의", "중단"]);

const STATE_ORDER = { pending: 0, active: 1, done: 2 };

/** 필터 이름을 정규화한다. 모르는 값이면 '전체'. */
export function normalizeFilter(filter) {
  return FILTER_IDS.has(filter) ? filter : "all";
}

/**
 * 글 하나의 일 상태: 'pending' | 'active' | 'done' | null(해당 없음).
 * answered: 그 글에 달린 질문이 있으면 { total, unanswered }. 없으면 null.
 * 한 글에 여러 근거가 있으면 '가장 덜 끝난' 상태를 고른다(대기 > 진행중 > 완료).
 */
export function messageWorkState(message, answered = null) {
  const states = [];
  const task = message?.task;
  if (task && typeof task === "object") {
    if (task.closed === true || TASK_DONE.has(task.status)) states.push("done");
    else if (TASK_ACTIVE.has(task.status)) states.push("active");
    else if (TASK_PENDING.has(task.status)) states.push("pending");
    else if (typeof task.status === "string" && task.status) states.push("pending");
  }
  const status = typeof message?.status === "string" ? message.status.trim() : "";
  if (status) {
    if (STATUS_DONE.has(status)) states.push("done");
    else if (STATUS_ACTIVE.has(status)) states.push("active");
    else if (STATUS_PENDING.has(status)) states.push("pending");
  }
  if (answered && Number(answered.total) > 0) {
    states.push(Number(answered.unanswered) > 0 ? "pending" : "done");
  }
  if (!states.length) return null;
  return states.reduce((a, b) => (STATE_ORDER[a] <= STATE_ORDER[b] ? a : b));
}

/** 검색어와 한 글의 대조. 빈 검색어는 모두 통과. */
export function matchesSearch(message, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  const idText = message?.id === undefined || message?.id === null ? "" : String(message.id);
  const text = String(message?.text ?? "").toLowerCase();
  if (q.startsWith("#")) {
    const digits = q.slice(1).trim();
    if (!digits) return true;
    return idText !== "" && idText.startsWith(digits);
  }
  // 숫자만 치면 글번호와 정확히 같을 때 먼저 맞춘다(그 밖에는 본문·보낸사람에서 찾는다).
  if (/^\d+$/.test(q) && idText === q) return true;
  if (text.includes(q)) return true;
  const sender = String(message?.sender ?? "").toLowerCase();
  if (sender.includes(q)) return true;
  const to = String(message?.to ?? "").toLowerCase();
  if (to && to.includes(q)) return true;
  return idText !== "" && `#${idText}`.startsWith(q);
}

/** 상태 필터 통과 여부. answered 는 messageWorkState 와 같다. */
export function matchesState(message, filter, answered = null) {
  const id = normalizeFilter(filter);
  if (id === "all") return true;
  return messageWorkState(message, answered) === id;
}

/** 검색어·상태 필터를 함께 적용한 목록. answeredOf(message) 는 {total, unanswered} 또는 null. */
export function filterMessages(messages, { query = "", filter = "all", answeredOf = null } = {}) {
  const id = normalizeFilter(filter);
  const list = Array.isArray(messages) ? messages : [];
  if (id === "all" && !String(query ?? "").trim()) return list;
  return list.filter((message) => {
    const answered = typeof answeredOf === "function" ? answeredOf(message) : null;
    return matchesState(message, id, answered) && matchesSearch(message, query);
  });
}
