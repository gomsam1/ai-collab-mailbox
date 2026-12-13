import { describe, expect, it } from "vitest";
import {
  MSG_FILTERS,
  filterMessages,
  matchesSearch,
  matchesState,
  messageWorkState,
  normalizeFilter,
} from "../public/js/message-filter.js";

const msg = (over: Record<string, unknown> = {}) => ({
  id: 58,
  text: "정산서 확인 부탁드립니다",
  sender: "피클 비서",
  to: null,
  status: null,
  task: null,
  ...over,
});

describe("대화 상태 판정", () => {
  it("상태 표기·작업 상태·질문 답변을 한 가지 상태로 모은다", () => {
    expect(messageWorkState(msg())).toBeNull();
    expect(messageWorkState(msg({ status: "완료" }))).toBe("done");
    expect(messageWorkState(msg({ status: "승인" }))).toBe("done");
    expect(messageWorkState(msg({ status: "수행중" }))).toBe("active");
    expect(messageWorkState(msg({ status: "확인" }))).toBe("active");
    expect(messageWorkState(msg({ status: "문의" }))).toBe("pending");
    expect(messageWorkState(msg({ status: "중단" }))).toBe("pending");
    expect(messageWorkState(msg({ task: { status: "in_progress" } }))).toBe("active");
    expect(messageWorkState(msg({ task: { status: "completed", closed: true } }))).toBe("done");
    expect(messageWorkState(msg({ task: { status: "received" } }))).toBe("pending");
    expect(messageWorkState(msg({ task: { status: "waiting_input" } }))).toBe("pending");
    expect(messageWorkState(msg(), { total: 1, unanswered: 1 })).toBe("pending");
    expect(messageWorkState(msg(), { total: 1, unanswered: 0 })).toBe("done");
  });

  it("여러 근거가 있으면 가장 덜 끝난 상태를 고른다", () => {
    // 진행 중인 작업 + 아직 답하지 않은 질문 → 대기·미완료로 보여야 한다.
    expect(messageWorkState(msg({ task: { status: "in_progress" } }), { total: 2, unanswered: 1 })).toBe("pending");
    // 완료 표기 + 진행 중 작업 → 진행중.
    expect(messageWorkState(msg({ status: "완료", task: { status: "claimed" } }))).toBe("active");
  });

  it("모르는 필터 이름은 전체로 본다", () => {
    expect(normalizeFilter("nope")).toBe("all");
    expect(normalizeFilter("done")).toBe("done");
    expect(MSG_FILTERS.map((f) => f.id)).toEqual(["all", "pending", "active", "done"]);
  });
});

describe("검색어 대조", () => {
  it("본문·보낸사람·받는사람을 대소문자 무시하고 찾는다", () => {
    expect(matchesSearch(msg(), "")).toBe(true);
    expect(matchesSearch(msg(), "정산")).toBe(true);
    expect(matchesSearch(msg({ sender: "Muse Bot" }), "muse")).toBe(true);
    expect(matchesSearch(msg({ to: "제미나이" }), "제미나")).toBe(true);
    expect(matchesSearch(msg(), "없는말")).toBe(false);
  });

  it("글번호는 #58 과 58 로 찾는다", () => {
    expect(matchesSearch(msg(), "#58")).toBe(true);
    expect(matchesSearch(msg(), "#5")).toBe(true);
    expect(matchesSearch(msg(), "58")).toBe(true);
    expect(matchesSearch(msg({ id: 580, text: "다른 글" }), "#58")).toBe(true);
    expect(matchesSearch(msg({ text: "다른 글" }), "#99")).toBe(false);
    expect(matchesSearch(msg({ id: 7, text: "번호 없음" }), "58")).toBe(false);
  });
});

describe("상태 필터", () => {
  it("전체는 모두 통과하고 나머지는 그 상태만 통과한다", () => {
    const done = msg({ status: "완료" });
    expect(matchesState(done, "all")).toBe(true);
    expect(matchesState(done, "done")).toBe(true);
    expect(matchesState(done, "pending")).toBe(false);
    expect(matchesState(done, "active")).toBe(false);
    expect(matchesState(msg(), "pending")).toBe(false);
  });
});

describe("filterMessages", () => {
  const list = [
    msg({ id: 10, text: "첫 인사", status: null }),
    msg({ id: 11, text: "정산서 부탁", status: "수행중" }),
    msg({ id: 12, text: "끝났습니다", status: "완료" }),
    msg({ id: 13, text: "질문 있습니다", status: null }),
  ];

  it("검색도 필터도 없으면 원본 그대로 돌려준다", () => {
    expect(filterMessages(list, {})).toBe(list);
    expect(filterMessages(list, { query: "  ", filter: "all" })).toBe(list);
  });

  it("검색과 상태를 함께 적용한다", () => {
    expect(filterMessages(list, { query: "정산" }).map((m) => m.id)).toEqual([11]);
    expect(filterMessages(list, { filter: "done" }).map((m) => m.id)).toEqual([12]);
    expect(
      filterMessages(list, { filter: "active", query: "정산" }).map((m) => m.id),
    ).toEqual([11]);
    expect(filterMessages(list, { filter: "pending" })).toEqual([]);
  });

  it("질문 답변 상태를 answeredOf 로 받아 대기·완료를 가른다", () => {
    const answered = new Map([
      [13, { total: 1, unanswered: 1 }],
      [10, { total: 1, unanswered: 0 }],
    ]);
    const answeredOf = (m: { id?: number | string | null }) => answered.get(Number(m.id)) ?? null;
    expect(filterMessages(list, { filter: "pending", answeredOf }).map((m) => m.id)).toEqual([13]);
    expect(filterMessages(list, { filter: "done", answeredOf }).map((m) => m.id)).toEqual([10, 12]);
  });

  it("목록이 아니면 빈 배열로 다룬다", () => {
    expect(filterMessages(undefined as never, {})).toEqual([]);
  });
});
