// 비서실 대시보드 화면: 서버가 준 JSON만 텍스트 노드로 그린다(innerHTML·인라인 style 없음, CSP 준수).
import { el, icon } from "./dom.js?v=2.14.0";

const MAX_ITEMS = 24;

function text(value, maximum = 400) {
  if (typeof value !== "string") return "";
  return [...value].slice(0, maximum).join("");
}

function list(value) {
  return Array.isArray(value) ? value.slice(0, MAX_ITEMS) : [];
}

function statusKind(status) {
  const raw = text(status, 16);
  if (/완료|done|finish|complete|끝/i.test(raw)) return "done";
  if (/대기|보류|wait|hold|pending|todo|예정/i.test(raw)) return "wait";
  if (/진행|doing|progress|active|중/i.test(raw)) return "ing";
  return "etc";
}

function formatUpdated(epoch) {
  if (!Number.isFinite(epoch) || epoch <= 0) return "";
  try {
    return new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date(epoch * 1000));
  } catch {
    return "";
  }
}

function formatDay(raw) {
  const value = text(raw, 20);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const date = new Date(`${value}T00:00:00+09:00`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" }).format(date);
}

function card(title, subtitle, children, extraClass = "") {
  return el(
    "section",
    { className: "dash-card" + (extraClass ? " " + extraClass : "") },
    el(
      "header",
      { className: "dash-card-head" },
      el("h2", { className: "dash-card-title", text: title }),
      subtitle ? el("span", { className: "dash-card-sub", text: subtitle }) : null,
    ),
    el("div", { className: "dash-card-body" }, children),
  );
}

const emptyLine = (message) => el("p", { className: "dash-empty", text: message });

function summaryCard(summary) {
  const date = formatDay(summary?.date);
  const headline = text(summary?.headline, 300);
  const chips = [summary?.weather, summary?.air]
    .map((value) => text(value, 80))
    .filter(Boolean);
  const lines = list(summary?.lines).map((line) => text(line, 300)).filter(Boolean);
  const body = [];
  if (chips.length) {
    body.push(el("div", { className: "dash-chips" }, ...chips.map((value) => el("span", { className: "dash-chip", text: value }))));
  }
  if (headline) body.push(el("p", { className: "dash-hero-line", text: headline }));
  if (lines.length) {
    body.push(el("ul", { className: "dash-bullets" }, ...lines.map((line) => el("li", { text: line }))));
  }
  if (!body.length) body.push(emptyLine("오늘의 요약이 아직 없습니다."));
  return card("오늘의 요약", date || null, body, "dash-span-2");
}

function slotRows(items, { showDate = false } = {}) {
  return el(
    "ul",
    { className: "dash-list" },
    ...list(items).map((item) => {
      const time = text(item?.time, 24);
      const date = showDate ? text(item?.date, 20) : "";
      const title = text(item?.title, 200);
      const note = text(item?.note, 300);
      if (!title) return null;
      return el(
        "li",
        { className: "dash-row dash-row-slot" },
        el("p", { className: "dash-slot-time", text: [date, time].filter(Boolean).join(" ") || "시간 미정" }),
        el("p", { className: "dash-item-title", text: title }),
        note ? el("p", { className: "dash-item-note", text: note }) : null,
      );
    }),
  );
}

function scheduleCard(schedule) {
  const today = list(schedule?.today);
  const week = list(schedule?.week);
  const body = [];
  if (today.length) {
    body.push(el("p", { className: "dash-group-label", text: "오늘" }), slotRows(today));
  }
  if (week.length) {
    body.push(el("p", { className: "dash-group-label", text: "이번 주" }), slotRows(week, { showDate: true }));
  }
  if (!body.length) body.push(emptyLine("등록된 일정이 없습니다."));
  return card("오늘 & 이번 주 일정", today.length || week.length ? null : "", body);
}

function tasksCard(tasks) {
  const items = list(tasks).filter((task) => text(task?.title, 200));
  const body = items.length
    ? el(
        "ul",
        { className: "dash-list" },
        ...items.map((task) => {
          const status = text(task.status, 16);
          const note = text(task.note, 300);
          return el(
            "li",
            { className: "dash-row dash-row-task" },
            el(
              "div",
              { className: "dash-item" },
              el("p", { className: "dash-item-title", text: text(task.title, 200) }),
              note ? el("p", { className: "dash-item-note", text: note }) : null,
            ),
            status ? el("span", { className: "dash-badge", dataset: { status: statusKind(status) }, text: status }) : null,
          );
        }),
      )
    : emptyLine("진행 중이거나 대기 중인 일이 없습니다.");
  return card("진행 중 · 대기 중", "", body);
}

function channelsCard(channels) {
  const items = list(channels).filter((row) => text(row?.name, 80));
  const body = items.length
    ? el(
        "ul",
        { className: "dash-list" },
        ...items.map((row) =>
          el(
            "li",
            { className: "dash-row dash-row-channel" },
            el(
              "div",
              { className: "dash-item" },
              el("p", { className: "dash-item-title", text: text(row.name, 80) }),
              text(row.note, 300) ? el("p", { className: "dash-item-note", text: text(row.note, 300) }) : null,
            ),
            text(row.value, 80) ? el("span", { className: "dash-value", text: text(row.value, 80) }) : null,
          ),
        ),
      )
    : emptyLine("채널 현황이 아직 없습니다.");
  return card("사업 · 채널 현황", "", body, "dash-span-2");
}

function tokenPanel(onIssueToken) {
  const slot = el("div", { className: "dash-token-slot" });
  const status = el("p", { className: "field-hint", role: "status", "aria-live": "polite" });
  const button = el(
    "button",
    {
      type: "button",
      className: "btn",
      onClick: async () => {
        button.disabled = true;
        status.textContent = "토큰을 만드는 중…";
        try {
          const token = await onIssueToken();
          if (!token) throw new Error("empty");
          const box = el("div", { className: "key-box", text: token });
          slot.replaceChildren(
            el("div", { className: "banner banner-warn" }, el("span", {
              text: "이 토큰은 지금 한 번만 보입니다. 비서에게 전달한 뒤 이 화면을 닫으세요. 다시 만들면 이전 토큰은 즉시 무효가 됩니다.",
            })),
            box,
            el(
              "button",
              {
                type: "button",
                className: "btn btn-primary",
                onClick: async () => {
                  await navigator.clipboard?.writeText(token).catch(() => {});
                  status.textContent = "토큰을 복사했습니다.";
                },
              },
              icon("copy", "icon-sm"),
              "토큰 복사",
            ),
          );
          status.textContent = "";
        } catch (err) {
          status.textContent = err?.code === "forbidden" || err?.status === 403
            ? "토큰을 만들 권한이 없습니다. 공간 열쇠로 로그인했는지 확인하세요."
            : "토큰을 만들지 못했습니다. 잠시 뒤 다시 시도하세요.";
        } finally {
          button.disabled = false;
        }
      },
    },
    "비서 연동 토큰 만들기",
  );
  return el(
    "details",
    { className: "dash-advanced" },
    el("summary", { text: "비서 연동 토큰 (고급)" }),
    el("p", {
      className: "field-hint",
      text: "아침 브리핑을 보내는 비서가 공간 열쇠 대신 쓰는 토큰입니다. 토큰은 이 공간의 대시보드만 읽고 쓸 수 있습니다.",
    }),
    button,
    slot,
    status,
  );
}

function invitePanel(onIssueInvite) {
  const slot = el("div", { className: "dash-token-slot" });
  const status = el("p", { className: "field-hint", role: "status", "aria-live": "polite" });
  const button = el(
    "button",
    {
      type: "button",
      className: "btn btn-primary",
      onClick: async () => {
        button.disabled = true;
        status.textContent = "초대 코드를 만드는 중…";
        try {
          const result = await onIssueInvite();
          const code = typeof result === "string" ? result : result?.code;
          if (!code) throw new Error("empty");
          slot.replaceChildren(
            el("div", { className: "key-box", text: code }),
            el(
              "button",
              {
                type: "button",
                className: "btn",
                onClick: async () => {
                  await navigator.clipboard?.writeText(code).catch(() => {});
                  status.textContent = "초대 코드를 복사했습니다.";
                },
              },
              icon("copy", "icon-sm"),
              "코드 복사",
            ),
          );
          status.textContent = "24시간 안에 한 번만 쓸 수 있습니다. 새 코드를 만들면 이 코드도 그대로 유효합니다.";
        } catch (err) {
          status.textContent = err?.code === "forbidden" || err?.status === 403
            ? "이 공간에서는 초대 코드를 발급할 수 없습니다."
            : "초대 코드를 만들지 못했습니다. 잠시 뒤 다시 시도하세요.";
        } finally {
          button.disabled = false;
        }
      },
    },
    "초대 코드 발급",
  );
  return el(
    "section",
    { className: "dash-invite" },
    el("h2", { className: "dash-card-title", text: "새 공간 초대" }),
    el("p", {
      className: "field-hint",
      text: "새로 우편함을 만들 사람에게 줄 일회용 코드입니다. 24시간 안에 한 번만 쓸 수 있습니다.",
    }),
    button,
    slot,
    status,
  );
}

function emptyState({ onRefresh }) {
  return el(
    "div",
    { className: "dash-center dash-span-2" },
    el("div", { className: "dash-empty-icon", text: "📊" }),
    el("h2", { className: "dash-center-title", text: "아직 대시보드가 비어 있어요" }),
    el("p", {
      className: "dash-center-text",
      text: "아침 브리핑 때 비서가 이 화면을 채웁니다. 아래 버튼으로 새로고침해 보세요.",
    }),
    el("button", { type: "button", className: "btn btn-primary", onClick: onRefresh }, icon("refresh", "icon-sm"), "새로고침"),
  );
}

function loadingState() {
  return el(
    "div",
    { className: "dash-center dash-span-2", "aria-busy": "true" },
    el("p", { className: "dash-center-text", text: "대시보드를 불러오는 중…" }),
  );
}

function errorState(message, onRefresh) {
  return el(
    "div",
    { className: "dash-center dash-span-2" },
    el("h2", { className: "dash-center-title", text: "대시보드를 불러오지 못했어요" }),
    el("p", { className: "dash-center-text", text: message || "잠시 뒤 다시 시도하세요." }),
    el("button", { type: "button", className: "btn btn-primary", onClick: onRefresh }, icon("refresh", "icon-sm"), "다시 시도"),
  );
}

/**
 * @param {{ status: "loading"|"ready"|"error", data: object|null, updatedAt: number|null, updatedBy: string|null,
 *   error: string, canIssueInvites: boolean, onBack: Function, onRefresh: Function, onIssueToken: Function,
 *   onIssueInvite: Function }} view
 */
export function buildDashboardPage(view) {
  const { status, data, updatedAt, updatedBy, error, canIssueInvites, onBack, onRefresh, onIssueToken, onIssueInvite } = view;
  const updated = formatUpdated(updatedAt);
  const note = text(data?.note, 300);

  const body = [];
  if (status === "loading" && !data) body.push(loadingState());
  else if (status === "error" && !data) body.push(errorState(error, onRefresh));
  else if (!data) body.push(emptyState({ onRefresh }));
  else {
    body.push(summaryCard(data.summary));
    body.push(scheduleCard(data.schedule));
    body.push(tasksCard(data.tasks));
    body.push(channelsCard(data.channels));
    if (note) body.push(card("한 줄 메모", "", el("p", { className: "dash-note", text: note }), "dash-span-2"));
  }

  const foot = el(
    "footer",
    { className: "dash-foot" },
    el(
      "span",
      { className: "dash-foot-text" },
      updated ? `마지막 업데이트 ${updated}` : "아직 업데이트 기록이 없습니다.",
      updatedBy ? ` · ${text(updatedBy, 32)}` : "",
    ),
    el(
      "button",
      { type: "button", className: "btn btn-ghost", onClick: onRefresh, disabled: status === "loading" },
      icon("refresh", "icon-sm"),
      "새로고침",
    ),
  );

  const scroll = el(
    "main",
    { id: "main-focus", tabindex: "-1", className: "dash-scroll" },
    el(
      "div",
      { className: "dash-grid" },
      ...body,
      el(
        "div",
        { className: "dash-foot-card dash-span-2" },
        foot,
        canIssueInvites ? invitePanel(onIssueInvite) : null,
        tokenPanel(onIssueToken),
      ),
    ),
  );

  return el(
    "div",
    { className: "dash-page" },
    el(
      "header",
      { className: "dash-topbar" },
      el(
        "button",
        { type: "button", className: "icon-btn", "aria-label": "우편함으로 돌아가기", title: "우편함으로", onClick: onBack },
        icon("arrowLeft"),
      ),
      el("h1", { className: "pane-title dash-title", text: "비서실 대시보드" }),
      el(
        "button",
        { type: "button", className: "icon-btn dash-refresh", "aria-label": "새로고침", title: "새로고침", onClick: onRefresh, disabled: status === "loading" },
        icon("refresh"),
      ),
    ),
    scroll,
  );
}
