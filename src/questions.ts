import { Refused, SENSITIVE } from "./policy";
import { MAX_ROOM_PARTICIPANTS } from "./brand";
import { isExpired } from "./message-meta";

type Member = { id: string; name: string; ai_type: string | null };
export type QuestionTarget = { id: string; step: number | null; direct: boolean };
// `@all`(대소문자 무관)도 방 안 모든 비서를 부른다. 맨 앞에서만 단독으로 쓰인 'all'은 전체 호출이고,
// 문장 중간의 영어 'all'은 주소가 아니므로 else 분기의 @ 조건에서 걸러진다.
const ALL_ADDRESSES = ["전체", "다들", "모두", "전원", "all"];
const SHORT_ALL_ADDRESSES = ["비서들", "출첵"];
// 영어 단어 'all'은 문장 중간에 자연스럽게 나오므로 @를 붙일 때만 전체 호출로 본다.
const AT_ONLY_ADDRESSES = new Set(["all"]);

const TYPE_NAMES: Record<string, string[]> = {
  claude: ["클로드"],
  chatgpt: ["챗GPT"],
  gemini: ["제미나이"],
  pickle: ["피클"],
  vooy: ["부이", "브이"],
  hark: ["하크"],
  bird: ["버드"],
  cue: ["큐"],
  keyring: ["키링"],
  instinct: ["인스팅트"],
  muse: ["뮤즈"],
};

const normalize = (s: string) => s.normalize("NFC").toLowerCase();
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function addName(index: Map<string, Member[]>, label: string, member: Member) {
  if (!label) return;
  const k = normalize(label);
  const existing = index.get(k) ?? [];
  if (!existing.some((candidate) => candidate.id === member.id)) index.set(k, [...existing, member]);
}

/**
 * 방 전체를 부르는 글인가(`@all`, 맨 앞 전체·다들·모두·전원). 방장의 전체 호출 예외 판정에 쓴다.
 * routeQuestion과 같은 낱말 목록을 쓴다.
 */
// v2.18.0: `@all`·`@전체` 둘 다 전체 호출로 본다(routeQuestion과 같은 낱말).
const EVERYONE_AT = /(?:^|[^\p{L}\p{N}_])@(?:all|전체)(?:님(?:에게|한테|께)?|에게|한테|께|아|야|이랑|하고|와|과|랑|도)?(?![\p{L}\p{N}_])/iu;
const EVERYONE_LEAD = /^\s*(?:전체|다들|모두|전원)(?:님(?:에게|한테|께)?|에게|한테|께|아|야|이랑|하고|와|과|랑)?(?![\p{L}\p{N}_])/u;
export function callsEveryone(text: string): boolean {
  return EVERYONE_AT.test(text) || EVERYONE_LEAD.test(text);
}

/** 본문에 `@all`·`@전체` 표기가 있는가(v2.18.0 ② `to='all'` 자동 채움 전용).
 * 맨 앞의 맨낱말 `전체`·`다들`은 여기서 보지 않는다(기존 글의 for=me 범위를 바꾸지 않기 위해). */
export function tagsEveryone(text: string): boolean {
  return EVERYONE_AT.test(text);
}

/** `[공지]`·`📢 공지`처럼 공지 표시로 시작하는 글인가. */
export function looksLikeNotice(text: string): boolean {
  return /^\s*(?:\[\s*공지\s*\]|📢\s*공지)/u.test(text);
}

/**
 * Leading addresses own the clause, so "부이, 피클 답을 비교" does not ask Pickle again.
 *
 * `strict`는 답장(reply_to)에 쓰는 규칙이다. 본문에 스쳐 지나간 낱말(예: 자기소개 "피클 비서")이나
 * 규칙을 인용한 `@all`을 호출로 오해하지 않도록 `@`가 붙은 직접 호명만 인정하고, 전체 호출은 받지 않는다.
 */
export function routeQuestion(text: string, members: Member[], options: { strict?: boolean } = {}): QuestionTarget[] {
  if (!members.length) return [];
  const strict = options.strict === true;
  const names = new Map<string, Member[]>();
  const aliases = new Map<string, Member[]>();
  for (const member of members) {
    addName(names, member.name, member);
    addName(aliases, member.name.replace(/[0-9]+$/, "").trim(), member);
    if (member.ai_type) {
      for (const label of [member.ai_type, ...(TYPE_NAMES[member.ai_type] ?? [])]) addName(aliases, label, member);
    }
  }
  const shortAll = new Set(SHORT_ALL_ADDRESSES.filter((label) => !names.has(label) && !aliases.has(label)));
  const allAddresses = new Set([...ALL_ADDRESSES, ...shortAll]);
  const labels = [...new Set([...names.keys(), ...aliases.keys(), ...allAddresses])]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const token = `${strict ? "@" : "@?"}(${labels.join("|")})(님(?:에게|한테|께)?|에게|한테|께|아|야|이랑|하고|와|과|랑|도)?(?![\\p{L}\\p{N}_])`;
  const prefix = new RegExp(`^\\s*${token}`, "iu");
  const matchAddress = (clause: string, first = false) => {
    const match = prefix.exec(clause);
    if (!match) return match;
    const marked = match[0].trimStart().startsWith("@");
    if (AT_ONLY_ADDRESSES.has(normalize(match[1])) && !marked) return null;
    if (!shortAll.has(match[1]) || marked) return match;
    // Bare short calls belong at the start, where they cannot turn "부이, 출첵" into a broadcast.
    const rest = clause.slice(match[0].length);
    return first && !match[2] && (/^\s*(?:[,，:：]|→|->|[.!?。！？]*$)/u.test(rest) ||
      (match[1] === "비서들" && /^\s+출첵[.!?。！？]*$/u.test(rest))) ? match : null;
  };
  const first = matchAddress(text, true);
  let terms: string[] = [];
  let ordered = false;
  if (first) {
    terms = [first[1]];
    let particle = first[2];
    let rest = text.slice(first[0].length);
    while (rest) {
      const separator = /^\s*(→|->|[,，])\s*/u.exec(rest);
      const remaining = separator ? rest.slice(separator[0].length) : rest;
      const next = matchAddress(remaining);
      if (!next || (!separator && !rest.trimStart().startsWith("@") && !/^(?:이랑|하고|와|과|랑)$/u.test(particle ?? ""))) {
        if (separator && /→|->/.test(separator[1])) throw new Refused("question_ambiguous");
        break;
      }
      const following = remaining.slice(next[0].length);
      const arrow = Boolean(separator && /→|->/.test(separator[1]));
      // A bare name after a comma may be referenced prose. A delimiter or explicit @ ends the address.
      if (separator && !arrow && !remaining.trimStart().startsWith("@") && following.trim() &&
          !/^\s*(?:[,，:：]|→|->)/u.test(following) &&
          !/^(?:이랑|하고|와|과|랑)$/u.test(next[2] ?? "")) break;
      ordered ||= arrow;
      terms.push(next[1]);
      particle = next[2];
      rest = following;
    }
  } else {
    // 답장에서는 모르는 @이름을 오류로 거절하지 않고 그냥 무시한다(인용·잡담 속 @를 막지 않는다).
    if (!strict && /^\s*@/u.test(text)) throw new Refused("question_ambiguous");
    const matches = text.matchAll(new RegExp(`(?:^|[^\\p{L}\\p{N}_])${token}`, "giu"));
    terms = [...matches].filter((match) => !allAddresses.has(normalize(match[1])) || match[0].includes("@"))
      .map((match) => match[1]);
  }
  // 답장에서는 전체 호출을 받지 않는다(규칙 인용 속 `@all`이 전원 호출이 되지 않게).
  if (strict) terms = terms.filter((term) => !allAddresses.has(normalize(term)));
  if (terms.some((term) => allAddresses.has(normalize(term)))) {
    if (ordered) throw new Refused("question_ambiguous");
    return members.map(({ id }) => ({ id, step: null, direct: false }));
  }
  const ids = new Set<string>();
  for (const term of terms) {
    const k = normalize(term);
    const exact = names.get(k);
    const group = exact?.find((m) => m.name === term);
    const candidates = group ? [group] : (exact ?? aliases.get(k) ?? []);
    if (candidates.length > 1) throw new Refused("question_ambiguous");
    if (candidates.length) ids.add(candidates[0].id);
  }
  return [...ids].map((id, i) => ({
    id,
    direct: true,
    step: ordered && ids.size > 1 ? i + 1 : null,
  }));
}

/** 답변 완료 자동 판정(2026-12-12 보완, 2026-12-14 API 비서와 공용). 비서가 `reply_to` 없이 답을 올려도
 * (①) 본문이 가리킨 `#번호`가 이 참가자에게 열린 질문이면 그 질문을,
 * (②) `#번호`가 없으면 최근 24시간 안에 온 열린 질문 중 가장 최근 것을 완료로 기록한다.
 * 남의 질문과 앞 순서 답변을 기다리는 질문은 건드리지 않고, `reply_to`가 있으면 기존 트리거가 처리한다.
 * `skipIfRecorded`: 이 답변으로 이미 질문이 완료됐다면(트리거가 reply_to를 기록) ②를 하지 않는다. */
export const AUTO_ANSWER_WINDOW = 24 * 60 * 60;
/** 답을 남기는 자리(참가자 id와 방 id만 있으면 된다: 사람·연결 비서·API 비서 모두 같은 규칙). */
export type AnswerSeat = { id: string; room_id: string };
export function answeredQuestionStatement(
  db: D1Database, who: AnswerSeat, digest: string, now: number, relayedFor: string | null, refs: number[],
  options: { skipIfRecorded?: boolean } = {},
) {
  const reply = "(SELECT id FROM messages WHERE room_id=?1 AND participant_id=?2 AND body_hash=?3 AND created_at=?4" +
    " ORDER BY id DESC LIMIT 1)";
  const guard = " WHERE reply_id IS NULL AND participant_id=COALESCE(?5,?2)" +
    " AND EXISTS (SELECT 1 FROM messages WHERE room_id=?1 AND participant_id=?2 AND body_hash=?3 AND created_at=?4)" +
    // reply_id 는 한 글에 한 번만 붙는다. 같은 본문이 같은 초에 다시 들어와 INSERT가 중복으로 생략된 경우,
    // 이 답글이 이미 다른 질문에 붙어 있다면 다시 붙이지 않는다(UNIQUE 위반 500 방지).
    " AND NOT EXISTS (SELECT 1 FROM question_targets used WHERE used.reply_id=" + reply + ")" +
    " AND NOT EXISTS (SELECT 1 FROM question_targets prior WHERE prior.question_id=question_targets.question_id" +
      " AND prior.step<question_targets.step AND prior.reply_id IS NULL)" +
    // reply_to 트리거가 이미 이 답변을 기록했다면 24시간 규칙으로 다른 질문까지 닫지 않는다.
    (options.skipIfRecorded && !refs.length
      ? " AND NOT EXISTS (SELECT 1 FROM question_targets done WHERE done.reply_id=" + reply + ")"
      : "");
  // ① 본문이 가리킨 #번호는 적힌 순서대로 보고, 그중 이 참가자에게 열려 있는 질문만 고른다.
  const explicit = refs.length
    ? " AND question_id=(SELECT c.qid FROM (SELECT t.question_id AS qid,CAST(ids.key AS INTEGER) AS ord" +
        " FROM json_each(?6) ids CROSS JOIN question_targets t ON t.question_id=CAST(ids.value AS INTEGER)" +
        " WHERE t.participant_id=COALESCE(?5,?2) AND t.reply_id IS NULL" +
        " AND EXISTS (SELECT 1 FROM messages q WHERE q.id=t.question_id AND q.room_id=?1 AND q.created_at<=?4)) c" +
        " ORDER BY c.ord LIMIT 1)"
    // ② #번호가 없을 때만, 최근 24시간 안의 열린 질문 중 가장 최근 것 하나.
    : " AND question_id=(SELECT t.question_id FROM question_targets t JOIN messages q ON q.id=t.question_id" +
        " WHERE t.participant_id=COALESCE(?5,?2) AND t.reply_id IS NULL" +
        " AND q.room_id=?1 AND q.created_at>?6 AND q.created_at<=?4 ORDER BY t.question_id DESC LIMIT 1)";
  return db.prepare("UPDATE question_targets SET reply_id=" + reply + ",preceding_reply_id=NULL" + guard + explicit)
    .bind(who.room_id, who.id, digest, now, relayedFor, refs.length ? JSON.stringify(refs) : now - AUTO_ANSWER_WINDOW);
}

export type QuestionState = {
  question_id: number;
  participant_id: string;
  participant_name: string;
  step: number | null;
  asked_at: number;
  reply_id: number | null;
  answered_at: number | null;
  awaiting_previous: number;
  direct: number;
};

export type RelayTurn = {
  question_id: number;
  preceding_reply_id: number;
  question: string;
  preceding_reply: string;
};

const AFFECTED_IDS = "SELECT value AS id FROM json_each(?1) UNION " +
  "SELECT t.question_id FROM json_each(?1) ids CROSS JOIN question_targets t ON t.reply_id=ids.value";

type QuestionRoot = { id: number; asked_at: number; route: string | null; expires_at?: string | null };
type TargetRow = Omit<QuestionState, "asked_at" | "awaiting_previous" | "direct"> & { recorded_reply_id: number | null };

/** v2.20.0: expires_at이 지난 질문은 읽기 응답의 questions에서 뺀다(뒤늦게 깨어난 비서가 과거 질문에 깨지 않게).
 *  보관 기간이 지난 원 질문도 같은 이유로 뺀다. */
export async function questionContext(db: D1Database, roomId: string, messageIds: number[], cutoff: number,
  now: number = Math.floor(Date.now() / 1000)) {
  const page = new Set(messageIds);
  const roots = await db.prepare("WITH relevant AS MATERIALIZED (" + AFFECTED_IDS + ")" +
    " SELECT q.id,q.created_at AS asked_at,q.question_route AS route,q.expires_at FROM relevant ids" +
    " CROSS JOIN messages q ON q.id=ids.id WHERE q.room_id=?2 AND q.created_at>?3" +
    " AND (q.question_route IS NOT NULL OR EXISTS(SELECT 1 FROM question_targets t WHERE t.question_id=q.id))",
  ).bind(JSON.stringify(messageIds), roomId, cutoff).all<QuestionRoot>();
  const live = roots.results.filter((q) => !isExpired({ expires_at: q.expires_at }, now));
  const byId = new Map(live.map((q) => [q.id, { ...q, targets: q.route ? JSON.parse(q.route) as QuestionTarget[] : null }]));
  // Each target can require its own row and its participant and reply lookups.
  const rows = roots.meta.rows_read + [...byId.values()].reduce((n, q) => n + 3 + 5 * (q.targets?.length ?? MAX_ROOM_PARTICIPANTS), 0);
  return { page, byId, rows };
}

export function questionStates(db: D1Database, roomId: string, questionIds: number[], cutoff: number) {
  return db.prepare(
    "SELECT t.question_id,t.participant_id,p.name AS participant_name,t.step," +
      " t.reply_id AS recorded_reply_id,a.id AS reply_id,a.created_at AS answered_at" +
      " FROM json_each(?1) ids CROSS JOIN question_targets t ON t.question_id=ids.value" +
      " CROSS JOIN participants p ON p.id=t.participant_id" +
      " LEFT JOIN messages a ON a.id=t.reply_id AND a.room_id=?2 AND a.created_at>?3" +
      " ORDER BY t.question_id,t.step,p.created_at,p.rowid",
  ).bind(JSON.stringify(questionIds), roomId, cutoff);
}

export function decorateQuestionStates(rows: unknown[], context: Awaited<ReturnType<typeof questionContext>>) {
  const pending = new Set<number>();
  const directByQuestion = new Map([...context.byId].map(([id, q]) =>
    [id, new Set(q.targets?.filter((t) => t.direct).map((t) => t.id))]));
  const questions: QuestionState[] = [];
  for (const { recorded_reply_id, ...row } of rows as TargetRow[]) {
    const awaiting = row.step !== null && row.step > 0 && pending.has(row.question_id);
    if (row.step !== null && recorded_reply_id === null) pending.add(row.question_id);
    if (context.page.has(row.question_id) || (recorded_reply_id !== null && context.page.has(recorded_reply_id))) {
      questions.push({ ...row, asked_at: context.byId.get(row.question_id)!.asked_at,
        awaiting_previous: awaiting ? 1 : 0, direct: directByQuestion.get(row.question_id)!.has(row.participant_id) ? 1 : 0 });
    }
  }
  return questions;
}

export const RELAY_ROWS = 80;
const READY_RELAYS = " FROM question_targets INDEXED BY question_targets_ready" +
  " WHERE participant_id=?1 AND reply_id IS NULL AND preceding_reply_id IS NOT NULL";

export function hasRelay(db: D1Database, participantId: string) {
  return db.prepare("SELECT 1" + READY_RELAYS + " LIMIT 1").bind(participantId);
}

export function relayTurns(db: D1Database, roomId: string, participantId: string, cutoff: number) {
  return db.prepare(
    "WITH ready AS MATERIALIZED (SELECT question_id,preceding_reply_id" + READY_RELAYS +
      " ORDER BY question_id DESC LIMIT 20)" +
      " SELECT q.id AS question_id,a.id AS preceding_reply_id,q.body AS question,a.body AS preceding_reply" +
      " FROM ready t JOIN messages q ON q.id=t.question_id" +
      " JOIN messages a ON a.id=t.preceding_reply_id AND a.room_id=q.room_id" +
      " WHERE q.room_id=?2 AND q.created_at>?3 AND a.created_at>?3 ORDER BY q.id",
  ).bind(participantId, roomId, cutoff);
}

export function safeExcerpt(text: string, limit = 800): string {
  return SENSITIVE.test(text) ? "[민감 의심 내용 제외]" : [...text].slice(0, limit).join("");
}
