// AI 협업 우편함 v2 메인 앱 컨트롤러 (화면 1~9 라우팅 · 폴링 · 보안 수칙 통합)

import { apiRequest, isAuthRefusal } from "./api.js?v=2.20.0";
import { applyChatPreferences, notifyAssistantReply, openChatSettings, shouldSubmitMessage } from "./chat-settings.js?v=2.20.0";
import {
  BRAND_NAME,
  HERO_TAGLINE,
  IDLE_THRESHOLD_MS,
  POLL_ACTIVE_MS,
  POLL_IDLE_MS,
  POLL_OVERVIEW_ACTIVE_MS,
  POLL_OVERVIEW_IDLE_MS,
  SENSITIVE_PATTERN,
  SPACE_LIMITS,
  TRUST_NOTICE_SHORT,
  errorMessage,
  kindMeta,
  validateMessageInput,
} from "./constants.js?v=2.20.0";
import {
  buildAvatar,
  buildHeroIllustration,
  buildLiveScheduleNode,
  buildPwaIllustration,
  buildSafeMessageNodes,
  buildThemeSelector,
  clearNode,
  dateKeyOf,
  el,
  filterFreshMessages,
  formatDateLabel,
  formatTime,
  icon,
  isLongMessage,
  nowSeconds,
  refreshLiveCheckNodes,
} from "./dom.js?v=2.20.0";
import {
  clearRoomKey,
  clearSpaceKey,
  consumeUrlFragmentKey,
  getRoomKey,
  getSpaceKey,
  isRoomRemembered,
  isSpaceRemembered,
  parsePastedKeyInput,
  setRoomKey,
  setRoomRemember,
  setSpaceKey,
  setSpaceRemember,
} from "./keystore.js?v=2.20.0";
import {
  createSheetManager,
  makeTwoStepButton,
  openAddParticipantSheet,
  openMessageSheet,
  openMobileMembersSheet,
  openParticipantDetailSheet,
  openRelaySheet,
  openRoomCreateSheet,
  openRoomManageSheet,
  serverParticipantStatus,
} from "./sheets.js?v=2.20.0&history=2&maintenance=1";
import { PARTICIPANT_FILTERS, participantNotes, participantRole, participantRoleLabel, policyAckChip } from "./participant-avatar.js?v=2.20.0";
import { initTheme } from "./theme.js?v=2.20.0";
import { createImagePicker, createImageViewer, formatImageBytes, postImage } from "./images.js?v=2.20.0";
import { buildDashboardPage } from "./dashboard.js?v=3";
import { MSG_FILTERS, filterMessages } from "./message-filter.js?v=2.20.0";
import { assistantColor } from "./assistant-colors.js?v=2.20.0";

initTheme();
applyChatPreferences();

const appRoot = document.getElementById("app-root");
const sheetRoot = document.getElementById("sheet-root");
const sheets = createSheetManager(sheetRoot);
const imageViewer = createImageViewer();
const SPACE_KEY_ONCE_NOTICE = "이 링크가 로그인 열쇠예요(1회만 표시). 서버에 원문이 남지 않아 다시 볼 수 없으니 지금 복사해 보관하세요.";
let composerPicker;

// PWA 설치 프롬프트 보관(지원 브라우저)
let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

// 전역 런타임 상태 (세대 번호로 거절 전/키 교체 전 시작된 읽기 결과 무효화)
const state = {
  route: "landing", // 'landing' | 'app' | 'guest'
  guestRoomId: null,
  landingStep: "home", // 'home' | 'create' | 'recover' | 'save_key'
  pendingEnrollment: null, // { key, recoveryCodes, isRecovery } (1회 표시 후 즉시 파기)

  sessionGen: 1,
  roomGen: 1,

  meInfo: null,
  rooms: [],
  currentRoomId: "",
  participantsByRoom: new Map(),
  messages: [],
  questions: new Map(),
  notificationsArmed: false,
  lastMessageId: 0,
  historyOpened: false,
  historyBefore: null,
  historyRequest: null,
  historyError: "",
  retentionDays: 30,
  retentionRevision: 0,
  avatarUrls: new Map(),
  avatarPending: new Map(),
  imageUploads: false,
  imageMaxBytes: undefined,
  imageMaxEdge: undefined,
  imageDraft: null,
  imageRevision: null,
  memberFilter: "all",
  // 방 대화 검색·상태 필터(방을 바꾸면 비운다). 폴링으로 다시 그려도 그대로 유지된다.
  msgSearch: "",
  msgFilter: "all", // 'all' | 'pending' | 'active' | 'done'
  guestMeta: { roomName: "", meName: "", meId: "" },
  replyTo: null,
  pinnedNotice: null,
  noticeCollapsed: false,
  roomGuide: null,
  guideOpen: false,
  guideEditing: false,
  // 방의 최고권한 방장·위계 상태(메시지 응답의 room.hierarchy).
  roomHierarchy: null,
  // v2.17.0: 방 규정 정본(room.policy)과 내 확인(policy_ack)·경고 문장. 서버가 내려준 값만 쓴다.
  roomPolicy: null,
  policyAck: null,
  policyWarning: null,
  policyOpen: false,
  policyEditing: false,
  policyError: "",
  // v1 2단계: 고정 현황판과 내 카드(서버가 내려준 값만). canEditBoard는 서버가 판단한 권한이다.
  roomBoard: null,
  canEditBoard: false,
  boardOpen: false,
  boardEditing: false,
  boardHistory: null,
  boardError: "",
  myCard: null,
  // v1 3단계: 진행 중 작업(서버가 내려준 값만)과 맡기 만료 기준 시간(분).
  roomTasks: [],
  taskLeaseHours: 2,
  tasksOpen: true,

  mobilePane: "rooms", // 'rooms' | 'chat' | 'settings'
  settingsOpen: false,
  dashboardOpen: false,
  dashboard: null, // { summary, schedule, tasks, channels, note } (서버가 검증한 카드 값만)
  dashboardUpdatedAt: null,
  dashboardUpdatedBy: null,
  dashboardStatus: "idle", // 'idle' | 'loading' | 'ready' | 'error'
  dashboardError: "",
  rightPanelCollapsed: false,
  guestNoticeCollapsed: false,
  // v2.20.0 모바일 슬림 UI: 상단 카드 접기 · 검색 접기 · 전체화면(집중 읽기) 상태.
  // 화면을 다시 그리지 않고 body 클래스만 바꿔 반영하므로 스크롤·입력이 유지된다.
  mobileBannersOpen: false,
  mobileSearchOpen: false,
  mobileFocus: false,

  statusBanner: null, // { kind: 'warn'|'danger'|'accent', text: string }
  offline: typeof navigator !== "undefined" ? !navigator.onLine : false,

  lastInputAt: Date.now(),
  lastOverviewAt: 0,
  actionMsgId: null, // 터치에서 답장 버튼을 펼친 글
  pollTimer: null,
  expirySweepTimer: null,
};

// 노트북 폭(~1024px)에서는 대화창이 좁아지므로 참가자 패널은 접힌 채 시작한다.
state.rightPanelCollapsed = window.innerWidth < 1200;

function bumpSessionGen() {
  state.sessionGen += 1;
  state.roomGen += 1;
  state.historyRequest = null;
}

function bumpRoomGen() {
  if (sheetRoot.querySelector(".message-full-text")) sheets.closeSheet();
  state.roomGen += 1;
  state.historyRequest = null;
}

function stopTimers() {
  if (state.pollTimer !== null) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function resetHistory() {
  state.lastMessageId = 0;
  state.historyOpened = false;
  state.historyBefore = null;
  state.historyRequest = null;
  state.historyError = "";
}

function resetImages() {
  imageViewer.clear();
  if (state.imageDraft) URL.revokeObjectURL(state.imageDraft.url);
  state.imageDraft = null;
  state.imageRevision = null;
  state.imageUploads = false;
  state.imageMaxBytes = undefined;
  state.imageMaxEdge = undefined;
  composerPicker = undefined;
}

function resetSessionView() {
  bumpSessionGen();
  resetImages();
  state.pendingEnrollment = null;
  state.rooms = [];
  state.currentRoomId = "";
  state.participantsByRoom.clear();
  clearAvatarUrls();
  state.messages = [];
  state.questions.clear();
  state.notificationsArmed = false;
  resetHistory();
  state.retentionDays = 30;
  state.retentionRevision = 0;
  state.guestMeta = { roomName: "", meName: "", meId: "" };
  state.replyTo = null;
  state.pinnedNotice = null;
  state.noticeCollapsed = false;
  state.roomGuide = null;
  state.guideOpen = false;
  state.guideEditing = false;
  state.roomHierarchy = null;
  state.roomPolicy = null;
  state.policyAck = null;
  state.policyWarning = null;
  state.meInfo = null;
  state.lastOverviewAt = 0;
  state.mobilePane = "rooms";
  state.settingsOpen = false;
  state.dashboardOpen = false;
  state.dashboard = null;
  state.dashboardUpdatedAt = null;
  state.dashboardUpdatedBy = null;
  state.dashboardStatus = "idle";
  state.dashboardError = "";
  state.rightPanelCollapsed = false;
  state.guestNoticeCollapsed = false;
}

function closeSpace() {
  resetSessionView();
  clearSpaceKey();
  state.landingStep = "home";
  navigateTo("/");
}

/** 확정 거절(HTTP 401/403, key_epoch_invalid) 발생 시 메모리·복사 원본·화면 목록 즉시 파기 */
function handleDefinitiveAuthRefusal(err, isGuest = false) {
  resetSessionView();
  stopTimers();
  sheets.closeSheet();
  if (isGuest && state.guestRoomId) {
    clearRoomKey(state.guestRoomId);
  } else {
    clearSpaceKey();
  }
  state.statusBanner = {
    kind: "danger",
    text: errorMessage(err),
  };
  renderApp();
}

/** 방 단위 확정 거절(404 not_found 등) 시 해당 방 본문·참가자 캐시 즉시 파기 */
function wipeCurrentRoomCache(err) {
  bumpRoomGen();
  resetImages();
  state.messages = [];
  state.questions.clear();
  state.notificationsArmed = false;
  resetHistory();
  state.replyTo = null;
  if (state.currentRoomId) {
    state.participantsByRoom.delete(state.currentRoomId);
  }
  state.statusBanner = {
    kind: "danger",
    text: errorMessage(err),
  };
}

/** 보안 수칙 3: 폴링 성공 여부와 무관하게 30일 지난 글을 메모리와 화면에서 즉시 제거 */
function pruneExpiredMessagesNow() {
  const beforeLen = state.messages.length;
  if (!beforeLen) return false;
  state.messages = filterFreshMessages(state.messages, nowSeconds(), state.retentionDays);
  const openMessageId = sheetRoot.querySelector(".message-full-text")?.dataset.messageId;
  if (openMessageId && !state.messages.some((message) => String(message.id) === openMessageId)) sheets.closeSheet();
  imageViewer.keep(state.messages.filter((message) => message.image).map(({ id }) => id));
  return state.messages.length !== beforeLen;
}

function downloadTextFile(filename, content) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: "text/plain;charset=utf-8" });
  const objUrl = URL.createObjectURL(blob);
  const a = el("a", { href: objUrl, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
}

let turnstileLoading;
let disposeTurnstile;

function createTurnstileControl(onTokenChange) {
  const sitekey = document.querySelector('meta[name="turnstile-sitekey"]')?.getAttribute("content")?.trim() || "";
  const isLocal = ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
  if (isLocal && sitekey === "1x00000000000000000000AA") {
    const check = el("input", { type: "checkbox" });
    const reset = () => {
      check.checked = false;
      onTokenChange("");
    };
    check.addEventListener("change", () => {
      onTokenChange(check.checked ? "XXXX.DUMMY.TOKEN.XXXX" : "");
    });
    return {
      element: el("label", { className: "check-row" }, check, "사람 확인 (로컬 테스트)"),
      reset,
    };
  }

  const slot = el("div", { className: "field" });
  let widget;
  const unavailable = () => {
    onTokenChange("");
    slot.textContent = "사람 확인을 불러올 수 없습니다. 잠시 뒤 다시 열어 주세요.";
  };
  if (!sitekey) {
    unavailable();
  } else {
    turnstileLoading ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.onload = () => typeof window.turnstile?.render === "function" ? resolve() : script.onerror();
      script.onerror = () => {
        script.remove();
        turnstileLoading = undefined;
        reject();
      };
      document.head.append(script);
    });
    turnstileLoading.then(() => {
      if (!slot.isConnected) return;
      widget = window.turnstile.render(slot, {
        sitekey,
        size: "flexible",
        callback: onTokenChange,
        "expired-callback": () => onTokenChange(""),
        "error-callback": () => onTokenChange(""),
      });
    }).catch(unavailable);
  }
  disposeTurnstile = () => {
    if (widget !== undefined) window.turnstile.remove(widget);
  };
  return {
    element: slot,
    reset: () => {
      onTokenChange("");
      if (widget !== undefined) window.turnstile.reset(widget);
    },
  };
}

/* =========================================================================
   라우트 판별 및 부트스트랩
   ========================================================================= */
function resolveRouteAndConsumeKey() {
  const { pathname } = window.location;
  const guestMatch = /^\/r\/([\w-]+)\/?$/.exec(pathname);

  if (guestMatch) {
    const roomId = guestMatch[1];
    consumeUrlFragmentKey(roomId);
    state.route = "guest";
    state.guestRoomId = roomId;
    return;
  }

  const consumed = consumeUrlFragmentKey(null);
  if (pathname === "/app" || pathname.startsWith("/app/")) {
    state.route = "app";
    return;
  }

  // '/' 에서 #k=ams_... 열쇠 링크로 들어온 경우 즉시 /app 으로 전환
  if (consumed.type === "space" && consumed.captured) {
    window.history.replaceState(null, "", "/app");
    state.route = "app";
    return;
  }

  state.route = "landing";
}

function navigateTo(pathname) {
  stopTimers();
  sheets.closeSheet();
  state.statusBanner = null;
  if (pathname === "/app") {
    state.pendingEnrollment = null;
    state.landingStep = "home";
  }
  window.history.pushState(null, "", pathname);
  resolveRouteAndConsumeKey();
  bootCurrentRoute();
}

window.addEventListener("popstate", () => {
  state.dashboardOpen = false;
  resetRoomView("");
  state.participantsByRoom.clear();
  clearAvatarUrls();
  sheets.closeSheet();
  resolveRouteAndConsumeKey();
  bootCurrentRoute();
});

/* 대화 화면(/app · /r/{방})에서만 문서(html/body) 스크롤을 잠근다.
   첫 화면·도움말·대시보드 같은 문서 페이지의 스크롤은 그대로 둔다. */
function setShellLock(on) {
  const root = document.documentElement;
  if (on) root.dataset.shellLock = "1";
  else delete root.dataset.shellLock;
}

/* =========================================================================
   화면 1 & 2: 첫 화면 (/) · 공간 만들기 · 복구 · 열쇠 저장 화면
   ========================================================================= */
function renderLandingPage() {
  disposeTurnstile?.();
  disposeTurnstile = undefined;
  setShellLock(false);
  clearNode(appRoot);

  const header = el(
    "header",
    { className: "public-header" },
    el(
      "a",
      {
        className: "brand-lockup",
        href: "/",
        onClick: (e) => {
          e.preventDefault();
          state.pendingEnrollment = null;
          state.landingStep = "home";
          renderLandingPage();
        },
      },
      el("span", { className: "brand-mark-box", "aria-hidden": "true" }, icon("mail")),
      el("span", { text: BRAND_NAME }),
    ),
    el(
      "div",
      { className: "action-row" },
      buildThemeSelector("테마 모드"),
      el("a", { className: "btn", href: "/help.html", text: "도움말·안내" }),
    ),
  );

  const main = el("main", { id: "main-focus", tabindex: "-1" });

  if (state.landingStep === "home") {
    const hasSavedSpace = Boolean(getSpaceKey());
    const savedBanner = hasSavedSpace
      ? el(
          "div",
          { className: "banner banner-accent" },
          el("span", { text: "내 공간이 열려 있어요." }),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-primary",
              onClick: () => navigateTo("/app"),
            },
            "내 공간 바로 열기",
          ),
        )
      : null;

    if (savedBanner) main.appendChild(savedBanner);
    main.appendChild(
      el(
        "section",
        { className: "hero-card", "aria-labelledby": "hero-heading" },
        el("h1", { id: "hero-heading", className: "hero-lead", text: HERO_TAGLINE }),
        el("div", { className: "hero-illustration" }, buildHeroIllustration()),
        el(
          "div",
          { className: "hero-actions" },
          el(
            "button",
            {
              type: "button",
              className: "btn btn-primary btn-block",
              onClick: () => {
                state.landingStep = "create";
                renderLandingPage();
              },
            },
            icon("plus", "icon-sm"),
            "내 공간 만들기",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn btn-block",
              onClick: () => {
                state.landingStep = "recover";
                renderLandingPage();
              },
            },
            "이미 있어요 (열쇠·복구)",
          ),
        ),
      ),
    );
  } else if (state.landingStep === "create") {
    main.appendChild(buildCreateSpaceView());
  } else if (state.landingStep === "recover") {
    main.appendChild(buildRecoverSpaceView());
  } else if (state.landingStep === "save_key" && state.pendingEnrollment) {
    main.appendChild(buildSaveKeyView(state.pendingEnrollment));
  }

  const footer = el(
    "footer",
    { className: "public-footer" },
    el(
      "div",
      { className: "footer-links" },
      el("a", { className: "link-nav", href: "/help.html#guide", text: "이용 안내·도움말" }),
      el("a", { className: "link-nav", href: "/help.html#privacy", text: "개인정보·보관 안내" }),
    ),
  );

  appRoot.appendChild(el("div", { className: "public-page" }, header, main, footer));
}

function buildCreateSpaceView() {
  let turnstileToken = "";
  const inviteInput = el("input", {
    id: "signup-invite-code",
    className: "input",
    type: "text",
    maxlength: "128",
    autocomplete: "off",
    placeholder: "베타 초대 코드를 입력하세요",
  });
  const errBox = el("p", { className: "composer-feedback", role: "alert", hidden: true });
  const submitBtn = el(
    "button",
    { type: "submit", className: "btn btn-primary btn-block", disabled: true },
    "내 공간 만들기",
  );

  function syncBtn() {
    submitBtn.disabled = !inviteInput.value.trim() || !turnstileToken;
  }
  inviteInput.addEventListener("input", syncBtn);

  const turnstile = createTurnstileControl((tok) => {
    turnstileToken = tok;
    syncBtn();
  });

  const form = el(
    "form",
    {
      className: "flow-card",
      onSubmit: async (e) => {
        e.preventDefault();
        if (!inviteInput.value.trim() || !turnstileToken) return;
        submitBtn.disabled = true;
        errBox.hidden = true;
        try {
          const res = await apiRequest("/api/spaces", {
            method: "POST",
            body: { invite: inviteInput.value.trim(), turnstile: turnstileToken },
          });
          setSpaceKey(res.key, false);
          state.pendingEnrollment = {
            key: res.key,
            recoveryCodes: Array.isArray(res.recovery_codes) ? res.recovery_codes : [],
            isRecovery: false,
          };
          state.landingStep = "save_key";
          renderLandingPage();
        } catch (err) {
          errBox.textContent = errorMessage(err);
          errBox.hidden = false;
          turnstile.reset();
        }
      },
    },
    el(
      "div",
      { className: "action-row" },
      el(
        "button",
        {
          type: "button",
          className: "btn btn-ghost",
          onClick: () => {
            state.landingStep = "home";
            renderLandingPage();
          },
        },
        icon("arrowLeft", "icon-sm"),
        "첫 화면",
      ),
    ),
    el("h1", { text: "내 공간 만들기" }),
    el(
      "div",
      { className: "field" },
      el("label", { className: "field-label", for: "signup-invite-code", text: "초대 코드" }),
      inviteInput,
    ),
    turnstile.element,
    errBox,
    submitBtn,
  );

  return form;
}

function buildRecoverSpaceView() {
  // 1) 저장한 열쇠 링크로 바로 열기
  const pasteInput = el("input", {
    id: "paste-key-link",
    className: "input",
    type: "password",
    autocomplete: "off",
    placeholder: "저장해 둔 열쇠 링크(#k=ams_...) 또는 열쇠 붙여넣기",
  });
  const rememberCheck = el("input", { type: "checkbox", checked: isSpaceRemembered() });
  const pasteErr = el("p", { className: "composer-feedback", role: "alert", hidden: true });

  const openForm = el(
    "form",
    {
      className: "doc-list",
      onSubmit: (e) => {
        e.preventDefault();
        const parsed = parsePastedKeyInput(pasteInput.value);
        pasteInput.value = "";
        if (!parsed) {
          pasteErr.textContent = "올바른 공간 열쇠 링크(#k=ams_...) 또는 초대 링크를 입력해 주세요.";
          pasteErr.hidden = false;
          return;
        }
        if (parsed.type === "space") {
          setSpaceKey(parsed.key, rememberCheck.checked);
          navigateTo("/app");
          return;
        }
        if (parsed.type === "participant" && parsed.roomId) {
          setRoomKey(parsed.roomId, parsed.key, rememberCheck.checked);
          navigateTo(`/r/${encodeURIComponent(parsed.roomId)}/`);
          return;
        }
        pasteErr.textContent = "참가자 열쇠는 방 주소(/r/방번호/#k=...) 전체 링크로 입력해 주세요.";
        pasteErr.hidden = false;
      },
    },
    el("h2", { text: "열쇠 링크로 바로 열기" }),
    el(
      "div",
      { className: "field" },
      el("label", { className: "field-label", for: "paste-key-link", text: "내 열쇠 링크 또는 열쇠" }),
      pasteInput,
    ),
    el("label", { className: "check-row" }, rememberCheck, el("span", { text: "이 기기에 열쇠 기억하기 (선택)" })),
    pasteErr,
    el("button", { type: "submit", className: "btn btn-primary btn-block" }, "공간 열기"),
  );

  // 2) 복구 코드로 새 공간 키 받기
  let recoverTurnstile = "";
  const codeInput = el("input", {
    id: "recover-code-input",
    className: "input",
    type: "text",
    autocomplete: "off",
    placeholder: "복구 코드 1개 입력 (amr_...)",
  });
  const recErr = el("p", { className: "composer-feedback", role: "alert", hidden: true });
  const recBtn = el(
    "button",
    { type: "submit", className: "btn btn-block", disabled: true },
    "복구 코드로 새 열쇠 발급",
  );
  function syncRec() {
    recBtn.disabled = !codeInput.value.trim() || !recoverTurnstile;
  }
  codeInput.addEventListener("input", syncRec);

  const turnstile = createTurnstileControl((tok) => {
    recoverTurnstile = tok;
    syncRec();
  });

  const recoverForm = el(
    "form",
    {
      className: "doc-list",
      onSubmit: async (e) => {
        e.preventDefault();
        if (!codeInput.value.trim() || !recoverTurnstile) return;
        recBtn.disabled = true;
        recErr.hidden = true;
        try {
          const res = await apiRequest("/api/spaces/recover", {
            method: "POST",
            body: { code: codeInput.value.trim(), turnstile: recoverTurnstile },
          });
          codeInput.value = "";
          bumpSessionGen();
          setSpaceKey(res.key, false);
          state.pendingEnrollment = {
            key: res.key,
            recoveryCodes: [],
            isRecovery: true,
            activeParticipants: res.active_participants,
          };
          state.landingStep = "save_key";
          renderLandingPage();
        } catch (err) {
          recErr.textContent = errorMessage(err);
          recErr.hidden = false;
          turnstile.reset();
        }
      },
    },
    el("h2", { text: "열쇠를 잃어버렸나요? (복구 코드 사용)" }),
    el(
      "div",
      { className: "field" },
      el("label", { className: "field-label", for: "recover-code-input", text: "복구 코드" }),
      codeInput,
    ),
    turnstile.element,
    recErr,
    recBtn,
  );

  return el(
    "div",
    { className: "flow-card" },
    el(
      "div",
      { className: "action-row" },
      el(
        "button",
        {
          type: "button",
          className: "btn btn-ghost",
          onClick: () => {
            state.landingStep = "home";
            renderLandingPage();
          },
        },
        icon("arrowLeft", "icon-sm"),
        "첫 화면",
      ),
    ),
    openForm,
    el("hr", { className: "date-divider" }),
    recoverForm,
  );
}

/** 화면 2 후반: 열쇠 저장 화면 ('저장했어요' 체크 전에는 진행 불가) */
function buildSaveKeyView(enrollment) {
  const keyLink = `${window.location.origin}/app#k=${encodeURIComponent(enrollment.key)}`;
  const copyFeedback = el("p", { className: "field-hint", role: "status", "aria-live": "polite" });

  const rememberCheckbox = el("input", { type: "checkbox", checked: isSpaceRemembered() });
  rememberCheckbox.addEventListener("change", () => {
    setSpaceRemember(rememberCheckbox.checked);
  });

  const savedConfirmCheckbox = el("input", { type: "checkbox" });
  const proceedBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn-primary btn-block",
      disabled: true,
      onClick: () => {
        if (!savedConfirmCheckbox.checked) return;
        navigateTo("/app");
      },
    },
    "내 공간으로 들어가기",
  );
  savedConfirmCheckbox.addEventListener("change", () => {
    proceedBtn.disabled = !savedConfirmCheckbox.checked;
  });

  const codesSection = enrollment.recoveryCodes.length
    ? el(
        "div",
        { className: "doc-list" },
        el("h2", { text: "복구 코드 10개 (1회만 표시)" }),
        el(
          "ol",
          { className: "recovery-grid" },
          ...enrollment.recoveryCodes.map((c, idx) =>
            el(
              "li",
              { className: "recovery-item" },
              el("span", { className: "recovery-num", text: `${idx + 1}.` }),
              el("span", { text: c }),
            ),
          ),
        ),
        el(
          "div",
          { className: "action-row" },
          el(
            "button",
            {
              type: "button",
              className: "btn",
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(enrollment.recoveryCodes.join("\n"));
                  copyFeedback.textContent = "복구 코드 10개를 클립보드에 복사했습니다.";
                } catch {
                  copyFeedback.textContent = "자동 복사가 제한되었습니다. txt 저장을 이용해 주세요.";
                }
              },
            },
            icon("copy", "icon-sm"),
            "복구 코드 복사",
          ),
          el(
            "button",
            {
              type: "button",
              className: "btn",
              onClick: () => {
                const body = [
                  "AI 협업 우편함 복구 코드 (각 코드는 1회용, 타인 공유 금지)",
                  `발급 시각: ${new Date().toISOString()}`,
                  "",
                  ...enrollment.recoveryCodes.map((c, i) => `${String(i + 1).padStart(2, "0")}. ${c}`),
                  "",
                ].join("\n");
                downloadTextFile("arsen-mailbox-recovery-codes.txt", body);
                copyFeedback.textContent = "복구 코드 txt 파일을 저장했습니다.";
              },
            },
            icon("download", "icon-sm"),
            "txt 저장",
          ),
        ),
      )
    : null;

  const nativeInstallBtn = deferredInstallPrompt
    ? el(
        "button",
        {
          type: "button",
          className: "btn",
          onClick: async () => {
            if (!deferredInstallPrompt) return;
            deferredInstallPrompt.prompt();
            deferredInstallPrompt = null;
          },
        },
        "이 기기 홈 화면에 바로 설치",
      )
    : null;

  return el(
    "section",
    { className: "flow-card", "aria-labelledby": "save-key-heading" },
    el("h1", {
      id: "save-key-heading",
      text: enrollment.isRecovery ? "새 열쇠가 발급되었습니다" : "내 열쇠 링크와 복구 코드를 저장하세요",
    }),
    el(
      "div",
      { className: "banner banner-warn" },
      el("span", {
        text: SPACE_KEY_ONCE_NOTICE,
      }),
    ),
    el("div", { className: "key-box", text: keyLink }),
    enrollment.activeParticipants > 0
      ? el("p", { className: "banner banner-warn", text: `기존 참가자 열쇠 ${enrollment.activeParticipants}개는 계속 유효합니다. 유출이 걱정되면 방에서 해당 참가자를 끊어 주세요.` })
      : null,
    el(
      "div",
      { className: "action-row" },
      el(
        "button",
        {
          type: "button",
          className: "btn btn-primary",
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(keyLink);
              copyFeedback.textContent = "내 열쇠 링크를 복사했습니다.";
            } catch {
              copyFeedback.textContent = "자동 복사가 되지 않았습니다. 위 상자의 주소를 직접 선택해 복사하세요.";
            }
          },
        },
        icon("copy", "icon-sm"),
        "내 열쇠 링크 복사",
      ),
      nativeInstallBtn,
    ),
    copyFeedback,
    el(
      "label",
      { className: "check-row" },
      rememberCheckbox,
      el("span", { text: "이 기기에 열쇠 기억 (공용 기기에서는 끄세요)" }),
    ),
    codesSection,
    el(
      "div",
      { className: "doc-list" },
      el("h3", { text: "홈 화면 추가 안내" }),
      el(
        "div",
        { className: "pwa-guide-grid" },
        el(
          "div",
          { className: "pwa-guide-card" },
          el("strong", { text: "iOS (Safari)" }),
          buildPwaIllustration("ios"),
          el("span", { className: "field-hint", text: "공유 버튼(□↑) → 홈 화면에 추가" }),
        ),
        el(
          "div",
          { className: "pwa-guide-card" },
          el("strong", { text: "Android (Chrome)" }),
          buildPwaIllustration("android"),
          el("span", { className: "field-hint", text: "우측 상단 메뉴(⋮) → 홈 화면에 추가" }),
        ),
      ),
    ),
    el(
      "label",
      { className: "check-row" },
      savedConfirmCheckbox,
      el("strong", { text: "열쇠 링크와 복구 코드를 안전한 곳에 저장했어요" }),
    ),
    proceedBtn,
  );
}

/* =========================================================================
   화면 3 · 4 · 5 · 7 · 8: 공간 주인 앱 (/app)
   ========================================================================= */
function currentRoom() {
  return state.rooms.find((r) => r.room_id === state.currentRoomId) || null;
}

function currentParticipants() {
  const room = state.route === "guest" ? state.guestRoomId : state.currentRoomId;
  return state.participantsByRoom.get(room) || [];
}

function clearAvatarUrls() {
  for (const avatar of state.avatarUrls.values()) URL.revokeObjectURL(avatar);
  state.avatarUrls.clear();
  state.avatarPending.clear();
}

function storeRoster(roomId, members) {
  state.participantsByRoom.set(roomId, members);
  const live = new Set([...state.participantsByRoom.values()].flatMap((rows) => rows.map((p) => p.avatar_rev)));
  for (const [rev, src] of state.avatarUrls) {
    if (!live.has(rev)) {
      URL.revokeObjectURL(src);
      state.avatarUrls.delete(rev);
    }
  }
}

function profileWithAvatar(p) {
  // v2.17.0: 참가자 칩이 '규정 v1.2.0 확인/미확인'을 그릴 수 있게 방의 정본 버전을 함께 붙인다.
  return p ? { ...p, avatarUrl: state.avatarUrls.get(p.avatar_rev), policy_current_version: state.roomPolicy?.version ?? null } : null;
}

function loadRosterAvatars(roomId, members, spaceKey, participantKey = null) {
  const needed = [...new Set(members.map((p) => p.avatar_rev))].filter((rev) => rev && !state.avatarUrls.has(rev));
  const awaiting = needed.map((rev) => state.avatarPending.get(rev)).filter(Boolean);
  const revisions = needed.filter((rev) => !state.avatarPending.has(rev));
  if (!revisions.length) return Promise.all(awaiting);
  const gen = state.sessionGen;
  const view = state.roomGen;
  const request = apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/avatars?versions=${revisions.join(",")}`, { spaceKey, participantKey })
    .then(({ avatars }) => {
      if (gen !== state.sessionGen || (participantKey && view !== state.roomGen)) return;
      const live = new Set([...state.participantsByRoom.values()].flatMap((rows) => rows.map((p) => p.avatar_rev)));
      for (const { revision, webp } of avatars) {
        if (!live.has(revision) || !revisions.includes(revision)) continue;
        const bytes = Uint8Array.from(atob(webp), (c) => c.charCodeAt(0));
        state.avatarUrls.set(revision, URL.createObjectURL(new Blob([bytes], { type: "image/webp" })));
      }
      syncDynamicConversationUI();
    }).catch((err) => {
      if (gen === state.sessionGen && (!participantKey || view === state.roomGen) && isAuthRefusal(err)) {
        handleDefinitiveAuthRefusal(err, Boolean(participantKey));
      }
    }).finally(() => {
      for (const rev of revisions) if (state.avatarPending.get(rev) === request) state.avatarPending.delete(rev);
    });
  revisions.forEach((rev) => state.avatarPending.set(rev, request));
  return Promise.all([...awaiting, request]);
}

async function loadSpaceBootstrap() {
  const spaceKey = getSpaceKey();
  if (!spaceKey) {
    renderApp();
    return;
  }
  const sGen = state.sessionGen;
  const routeGen = state.roomGen;
  const linkedRoom = /^\/app\/([\w-]+)\/?$/.exec(window.location.pathname)?.[1];
  try {
    const [meData, roomsData] = await Promise.all([
      apiRequest("/api/me", { spaceKey }),
      apiRequest("/api/rooms", { spaceKey }),
    ]);
    if (sGen !== state.sessionGen || routeGen !== state.roomGen) return;
    state.meInfo = meData;
    if (Object.hasOwn(meData, "retention_days")) {
      state.retentionDays = meData.retention_days;
      state.retentionRevision = meData.retention_revision;
    }
    state.rooms = Array.isArray(roomsData.rooms) ? roomsData.rooms : [];
    state.statusBanner = null;

    if (linkedRoom) {
      const accessible = state.rooms.some((r) => r.room_id === linkedRoom);
      state.currentRoomId = accessible ? linkedRoom : "";
      state.mobilePane = "chat";
      if (!accessible) state.statusBanner = { kind: "warn", text: "이 방에 접근할 수 없습니다." };
    } else if (!currentRoom() && state.rooms.length > 0) {
      state.currentRoomId = state.rooms[0].room_id;
    }

    for (const r of state.rooms) {
      if (!state.participantsByRoom.has(r.room_id) && Array.isArray(r.participants)) storeRoster(r.room_id, r.participants);
      loadRosterAvatars(r.room_id, (state.participantsByRoom.get(r.room_id) ?? []).slice(0, 5), spaceKey);
    }
    renderApp();
    if (state.currentRoomId) {
      await pollCurrentRoom(true);
    }
  } catch (err) {
    if (sGen !== state.sessionGen || routeGen !== state.roomGen) return;
    if (isAuthRefusal(err)) {
      handleDefinitiveAuthRefusal(err, false);
      return;
    }
    state.statusBanner = { kind: "warn", text: errorMessage(err) };
    renderApp();
  }
}

/* =========================================================================
   비서실 대시보드 (공간 인증 전용 화면)
   ========================================================================= */
function renderDashboardPage() {
  setShellLock(false);
  clearNode(appRoot);
  appRoot.appendChild(
    buildDashboardPage({
      status: state.dashboardStatus,
      data: state.dashboard,
      updatedAt: state.dashboardUpdatedAt,
      updatedBy: state.dashboardUpdatedBy,
      error: state.dashboardError,
      canIssueInvites: state.meInfo?.can_issue_invites === true,
      onBack: closeDashboard,
      onRefresh: () => loadDashboard(),
      onIssueToken: issueDashboardToken,
      onIssueInvite: issueInviteCode,
    }),
  );
}

function renderIfDashboardOpen() {
  if (state.dashboardOpen && state.route === "app") renderApp();
}

function openDashboard() {
  if (state.route !== "app" || !getSpaceKey()) return;
  stopTimers();
  sheets.closeSheet();
  state.statusBanner = null;
  state.dashboardOpen = true;
  if (state.dashboardStatus !== "ready") state.dashboardStatus = "loading";
  renderApp();
  loadDashboard();
}

function closeDashboard() {
  state.dashboardOpen = false;
  renderApp();
  if (state.currentRoomId) pollCurrentRoom(true);
}

async function loadDashboard() {
  const spaceKey = getSpaceKey();
  if (!spaceKey) return;
  const generation = state.sessionGen;
  state.dashboardStatus = "loading";
  state.dashboardError = "";
  renderIfDashboardOpen();
  try {
    const data = await apiRequest("/api/dashboard", { spaceKey });
    if (generation !== state.sessionGen) return;
    state.dashboard = data?.dashboard && typeof data.dashboard === "object" ? data.dashboard : null;
    state.dashboardUpdatedAt = Number.isFinite(data?.updated_at) ? data.updated_at : null;
    state.dashboardUpdatedBy = typeof data?.updated_by === "string" ? data.updated_by : null;
    state.dashboardStatus = "ready";
  } catch (err) {
    if (generation !== state.sessionGen) return;
    if (isAuthRefusal(err)) {
      handleDefinitiveAuthRefusal(err, false);
      return;
    }
    state.dashboardStatus = "error";
    state.dashboardError = errorMessage(err);
  }
  renderIfDashboardOpen();
}

async function issueDashboardToken() {
  const res = await apiRequest("/api/dashboard/token", {
    method: "POST",
    spaceKey: getSpaceKey(),
    body: {},
  });
  return typeof res?.token === "string" ? res.token : "";
}

async function issueInviteCode() {
  const res = await apiRequest("/api/invites", {
    method: "POST",
    spaceKey: getSpaceKey(),
    body: {},
  });
  return typeof res?.code === "string" ? res.code : "";
}

function resetRoomView(roomId) {
  bumpRoomGen();
  resetImages();
  stopTimers();
  state.currentRoomId = roomId;
  state.messages = [];
  state.questions.clear();
  state.notificationsArmed = false;
  resetHistory();
  state.guestMeta = { roomName: "", meName: "", meId: "" };
  state.memberFilter = "all";
  state.msgSearch = "";
  state.msgFilter = "all";
  state.replyTo = null;
  state.pinnedNotice = null;
  state.noticeCollapsed = false;
  state.roomGuide = null;
  state.guideOpen = false;
  state.guideEditing = false;
  state.roomHierarchy = null;
  state.roomPolicy = null;
  state.policyAck = null;
  state.policyWarning = null;
  state.policyOpen = false;
  state.policyEditing = false;
  state.policyError = "";
  // 방을 바꾸면 현황판·카드 화면 상태도 비운다(고치던 글자가 다음 방으로 넘어가지 않게).
  state.roomBoard = null;
  state.canEditBoard = false;
  state.boardOpen = false;
  state.boardEditing = false;
  state.boardHistory = null;
  state.boardError = "";
  state.myCard = null;
  state.roomTasks = [];
  state.taskLeaseHours = 2;
  state.tasksOpen = true;
  state.settingsOpen = false;
  state.dashboardOpen = false;
  // 방을 바꾸면 모바일 접힘·검색·전체화면도 기본값으로 돌린다.
  state.mobileBannersOpen = false;
  state.mobileSearchOpen = false;
  state.mobileFocus = false;
}

async function selectRoom(roomId, switchMobileToChat = true) {
  if (!state.rooms.some((r) => r.room_id === roomId)) return;
  resetRoomView(roomId);
  window.history.replaceState(null, "", `/app/${encodeURIComponent(roomId)}/`);
  if (switchMobileToChat) state.mobilePane = "chat";
  state.statusBanner = null;
  renderApp();
  await pollCurrentRoom(true);
}

async function pollCurrentRoom(initial = false, refreshOverview = false) {
  stopTimers();
  const isGuest = state.route === "guest";
  const roomId = isGuest ? state.guestRoomId : state.currentRoomId;
  const spaceKey = isGuest ? null : getSpaceKey();
  const participantKey = isGuest ? getRoomKey(roomId) : null;

  if (!roomId || (!spaceKey && !participantKey)) return;
  if (document.hidden || state.settingsOpen || state.dashboardOpen) return;

  const sGen = state.sessionGen;
  const rGen = state.roomGen;
  const opening = initial || !state.historyOpened;
  let retryAfter = 0;

  try {
    const query = opening ? "latest=1" : `since=${state.lastMessageId}`;
    const msgPromise = apiRequest(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      { spaceKey, participantKey },
    );
    const idle = Date.now() - state.lastInputAt >= IDLE_THRESHOLD_MS;
    const overviewInterval = idle ? POLL_OVERVIEW_IDLE_MS : POLL_OVERVIEW_ACTIVE_MS;
    const loadOverview = opening || refreshOverview || Date.now() - state.lastOverviewAt >= overviewInterval;
    const extraPromises = loadOverview
      ? [
          apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/participants`, { spaceKey, participantKey })
            .catch((err) => { if (!isGuest) throw err; return null; }),
          ...(!isGuest ? [apiRequest("/api/rooms", { spaceKey })] : []),
        ]
      : [];

    const [msgData, partData, roomsData] = await Promise.all([msgPromise, ...extraPromises]);
    // 보안 수칙 2: 거절·키 교체·방 변경 전에 시작된 늦은 응답은 즉시 폐기
    if (sGen !== state.sessionGen || rGen !== state.roomGen) return;
    state.imageUploads = msgData.image_uploads === true;
    state.imageMaxBytes = msgData.image_max_bytes;
    state.imageMaxEdge = msgData.image_max_edge;
    if (Number.isSafeInteger(msgData.room?.image_revision)) {
      const changed = state.imageRevision !== null && state.imageRevision !== msgData.room.image_revision;
      state.imageRevision = msgData.room.image_revision;
      if (changed) {
        imageViewer.clear();
        if (!initial) return pollCurrentRoom(true);
      }
    }
    if (Object.hasOwn(msgData, "retention_days") &&
        (msgData.retention_days !== state.retentionDays || msgData.retention_revision !== state.retentionRevision)) {
      state.retentionDays = msgData.retention_days;
      state.retentionRevision = msgData.retention_revision;
      pruneExpiredMessagesNow();
      if (!opening) return pollCurrentRoom(true);
    }
    // 공지 배너·방 공통 지침은 메시지 응답에 함께 실려 온다(없으면 없는 대로 비운다).
    state.pinnedNotice = msgData.pinned_notice ?? null;
    state.roomGuide = msgData.room?.guide_text
      ? { text: msgData.room.guide_text, updated_at: msgData.room.guide_updated_at ?? null }
      : null;
    if (!state.roomGuide) state.guideEditing = false;
    state.roomHierarchy = msgData.room?.hierarchy ?? null;
    // v2.17.0: 규정 정본과 내 확인(ack) 상태, 미확인 경고 문장.
    state.roomPolicy = msgData.room?.policy ?? null;
    state.policyAck = msgData.me?.policy_ack ?? null;
    state.policyWarning = msgData.policy_warning ?? null;
    if (!state.roomPolicy && !state.policyEditing) state.policyOpen = false;
    // v1 2단계: 현황판·내 카드는 메시지 응답에 함께 실려 온다(권한은 서버 판단을 그대로 쓴다).
    state.roomBoard = msgData.room?.board ?? null;
    state.canEditBoard = msgData.me?.can_edit_board === true;
    state.myCard = msgData.me?.card ?? null;
    state.roomTasks = Array.isArray(msgData.room?.tasks) ? msgData.room.tasks : [];
    state.taskLeaseHours = Number.isFinite(msgData.room?.task_lease_hours) ? msgData.room.task_lease_hours : 2;
    if (!state.roomBoard && !state.boardEditing) state.boardOpen = false;

    if (isGuest) {
      state.guestMeta = {
        roomName: msgData?.room?.name || roomId,
        meName: msgData?.me?.name || "",
        meId: msgData?.me?.id || "",
      };
    }
    if (loadOverview) {
      state.lastOverviewAt = Date.now();
      if (Array.isArray(partData?.participants)) {
        storeRoster(roomId, partData.participants);
        loadRosterAvatars(roomId, partData.participants, spaceKey, participantKey);
      }
      if (Array.isArray(roomsData?.rooms)) {
        state.rooms = roomsData.rooms;
      }
    }

    const incoming = Array.isArray(msgData?.messages) ? msgData.messages : [];
    let newMessages = [];
    if (opening) {
      resetHistory();
      state.historyOpened = true;
      state.historyBefore = Number.isSafeInteger(msgData.previous) && msgData.previous > 0 ? msgData.previous : null;
      state.questions.clear();
      state.messages = filterFreshMessages(incoming, nowSeconds(), state.retentionDays);
      state.lastMessageId = state.messages.reduce((mx, m) => Math.max(mx, Number(m.id) || 0), 0);
    } else {
      const existingIds = new Set(state.messages.map((m) => m.id));
      for (const m of incoming) {
        if (Number.isFinite(m.id) && !existingIds.has(m.id)) {
          state.messages.push(m);
          newMessages.push(m);
          existingIds.add(m.id);
          if (m.id > state.lastMessageId) state.lastMessageId = m.id;
        }
      }
      pruneExpiredMessagesNow();
    }
    if (Number.isSafeInteger(msgData.next) && msgData.next > state.lastMessageId) state.lastMessageId = msgData.next;
    mergeQuestionStates(msgData.questions);
    if (state.retentionDays !== null) {
      const cutoff = nowSeconds() - state.retentionDays * 86400;
      for (const [id, rows] of state.questions) {
        if (rows.values().next().value.asked_at <= cutoff) state.questions.delete(id);
      }
    }
    if (!opening && state.notificationsArmed) {
      const tracked = new Set(state.questions.keys());
      for (const rows of state.questions.values()) {
        for (const target of rows.values()) if (target.reply_id !== null) tracked.add(target.reply_id);
      }
      const accepted = new Set((msgData.questions ?? []).map((q) => q.reply_id));
      const replies = newMessages.filter((m) => m.sender_kind === "assistant" && !m.relayed_for && m.reply_to &&
        (!tracked.has(m.reply_to) || accepted.has(m.id)));
      if (replies.length) notifyAssistantReply(roomId, replies.at(-1).id);
    }
    if (newMessages.length) state.lastInputAt = Date.now();
    if (!msgData.more) state.notificationsArmed = true;

    state.offline = false;
    state.statusBanner = null;
    syncDynamicConversationUI(newMessages.length <= 2 ? newMessages : []);
  } catch (err) {
    if (sGen !== state.sessionGen || rGen !== state.roomGen) return;

    // 보안 수칙 1: HTTP 401/403은 본문 형식과 무관하게 즉시 확정 거절·전체 파기
    if (isAuthRefusal(err)) {
      handleDefinitiveAuthRefusal(err, isGuest);
      return;
    }
    if (err?.code === "not_found") {
      wipeCurrentRoomCache(err);
      renderApp();
      return;
    }

    // 보안 수칙 3: 폴링이 실패해도 30일 지난 글은 즉시 비운다
    pruneExpiredMessagesNow();
    state.offline = err?.code === "offline";
    if (["rate_limited", "space_day_quota", "service_day_quota"].includes(err?.code)) retryAfter = err.retryAfter || 0;
    state.statusBanner = {
      kind: err?.code === "offline" ? "warn" : "danger",
      text: errorMessage(err),
    };
    syncDynamicConversationUI();
  }

  if (sGen === state.sessionGen && rGen === state.roomGen && !document.hidden) {
    scheduleNextPoll(retryAfter * 1000);
  }
}

function mergeQuestionStates(questions, keepKnown = false) {
  for (const q of questions ?? []) {
    const participants = state.questions.get(q.question_id) ?? new Map();
    if (!keepKnown || !participants.has(q.participant_id)) participants.set(q.participant_id, q);
    state.questions.set(q.question_id, participants);
  }
}

async function loadOlderMessages() {
  const before = state.historyBefore;
  if (before === null || state.historyRequest || state.settingsOpen || document.hidden) return;
  const isGuest = state.route === "guest";
  const roomId = isGuest ? state.guestRoomId : state.currentRoomId;
  const spaceKey = isGuest ? null : getSpaceKey();
  const participantKey = isGuest ? getRoomKey(roomId) : null;
  if (!roomId || (!spaceKey && !participantKey)) return;
  const request = {};
  state.historyRequest = request;
  state.historyError = "";
  const redraw = (prepend = false) => {
    const box = document.getElementById("messages-scroll-box");
    if (box) renderMessagesTimeline(box, prepend);
  };
  redraw();
  let prepended = false;
  try {
    const data = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/messages?before=${before}`, { spaceKey, participantKey });
    if (state.historyRequest !== request) return;
    if (data.retention_revision !== undefined && data.retention_revision !== state.retentionRevision) {
      resetHistory();
      return pollCurrentRoom(true);
    }
    const cursor = data.previous ?? null;
    if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 1 || cursor >= before)) throw new Error("invalid history cursor");
    const known = new Set(state.messages.map((m) => m.id));
    const older = (data.messages ?? []).filter((m) => m.id < before && !known.has(m.id));
    state.messages = filterFreshMessages([...older, ...state.messages], nowSeconds(), state.retentionDays);
    state.historyBefore = cursor;
    mergeQuestionStates(data.questions, true);
    prepended = older.length > 0;
  } catch (err) {
    if (state.historyRequest !== request) return;
    if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, isGuest);
    if (err?.code === "not_found") {
      wipeCurrentRoomCache(err);
      return renderApp();
    }
    state.historyError = errorMessage(err);
  } finally {
    if (state.historyRequest === request) {
      state.historyRequest = null;
      redraw(prepended);
    }
  }
}

function observeHistoryScroll(box) {
  let top = box.scrollTop;
  box.addEventListener("scroll", () => {
    const current = box.scrollTop;
    const reachedTop = current <= 48 && current < top;
    top = current;
    if (reachedTop && !state.historyError) void loadOlderMessages();
  }, { passive: true });
}

/** 보이는 동안 입력이나 새 글 후 5초, 30초 동안 조용하면 60초, 숨으면 멈춤. */
function scheduleNextPoll(minDelay = 0) {
  stopTimers();
  if (document.hidden || state.settingsOpen || state.offline) return;
  const idleMs = Date.now() - state.lastInputAt;
  const delay = idleMs >= IDLE_THRESHOLD_MS ? POLL_IDLE_MS : POLL_ACTIVE_MS;
  state.pollTimer = window.setTimeout(() => {
    state.pollTimer = null;
    pollCurrentRoom(false);
  }, Math.max(delay, minDelay));
}

// 입력 활동·가시성·온오프라인·30일 주기 청소 이벤트
for (const ev of ["keydown", "pointerdown", "input"]) {
  window.addEventListener(
    ev,
    () => {
      const wasIdle = Date.now() - state.lastInputAt >= IDLE_THRESHOLD_MS;
      state.lastInputAt = Date.now();
      if (wasIdle && (state.route === "app" || state.route === "guest") && !document.hidden) {
        scheduleNextPoll();
      }
    },
    { passive: true },
  );
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopTimers();
    return;
  }
  // 보안 수칙 3: 화면에 다시 돌아왔을 때 네트워크 응답 전이라도 30일 지난 글을 즉시 지운다
  if (pruneExpiredMessagesNow()) {
    syncDynamicConversationUI();
  }
  refreshLiveCheckNodes(document);
  if (state.route === "app" || state.route === "guest") {
    pollCurrentRoom(false);
  }
});

window.addEventListener("focus", () => {
  if (pruneExpiredMessagesNow()) {
    syncDynamicConversationUI();
  }
  refreshLiveCheckNodes(document);
});

window.addEventListener("online", () => {
  state.offline = false;
  state.statusBanner = null;
  if (state.route === "app" || state.route === "guest") {
    pollCurrentRoom(false);
  }
});

window.addEventListener("offline", () => {
  state.offline = true;
  stopTimers();
  pruneExpiredMessagesNow();
  state.statusBanner = { kind: "warn", text: errorMessage({ code: "offline" }) };
  syncDynamicConversationUI();
});

state.expirySweepTimer = window.setInterval(() => {
  if (!document.hidden && pruneExpiredMessagesNow()) {
    syncDynamicConversationUI();
  }
}, 60000);

// 네트워크 재조회 없이 참가자 최근 확인·다음 예정 경과 분만 클라이언트에서 15초마다 생생히 갱신
window.setInterval(() => {
  if (!document.hidden) {
    refreshLiveCheckNodes(document);
  }
}, 15000);

/* =========================================================================
   대화 목록·방 카드·참가자 패널 부분 갱신 (입력 포커스 보존)
   ========================================================================= */
function syncDynamicConversationUI(newMessages = []) {
  const msgContainer = document.getElementById("messages-scroll-box");
  const statusContainer = document.getElementById("chat-status-slot");
  const roomsContainer = document.getElementById("rooms-list-box");
  const membersContainer = document.getElementById("desktop-members-box");
  const guestHeading = document.getElementById("guest-room-heading");
  const guestIdentity = document.getElementById("guest-room-identity");

  if (statusContainer) renderStatusSlot(statusContainer);
  if (msgContainer) renderMessagesTimeline(msgContainer, false, newMessages);
  renderChatBanners();
  if (roomsContainer) renderRoomListItems(roomsContainer);
  if (membersContainer) renderDesktopMembersList(membersContainer);
  const relayButton = document.getElementById("manual-relay-action");
  composerPicker?.refresh();
  if (relayButton) relayButton.hidden = !currentParticipants().some((p) => canRelayFor(p));
  if (guestHeading) guestHeading.textContent = state.guestMeta.roomName || "초대받은 방";
  if (guestIdentity) {
    guestIdentity.hidden = !state.guestMeta.meName;
    guestIdentity.textContent = state.guestMeta.meName ? `참가자: ${state.guestMeta.meName}` : "";
  }
}

function renderChatBanners() {
  renderPinnedNotice();
  renderHierarchyStrip();
  if (!state.policyEditing) renderPolicyStrip();
  // 현황판·지침을 고치는 중에는 다시 그리지 않는다(폴링이 입력 중인 글자를 지우지 않게).
  if (!state.boardEditing) renderRoomBoard();
  if (!state.guideEditing) renderRoomGuide();
  renderRoomTasks();
  renderMobileBannerToggle();
}

function currentRoomAuth() {
  const roomId = state.route === "guest" ? state.guestRoomId : state.currentRoomId;
  return { roomId, auth: state.route === "guest" ? { participantKey: getRoomKey(roomId) } : { spaceKey: getSpaceKey() } };
}

/** 방 상단 공지 배너: 접기/펼치기, 방장은 '공지 내리기'로 고정 해제. */
function renderPinnedNotice() {
  const slot = document.getElementById("pinned-notice-slot");
  if (!slot) return;
  clearNode(slot);
  const notice = state.pinnedNotice;
  if (!notice) return;
  const isGuest = state.route === "guest";
  const collapsed = state.noticeCollapsed;
  const head = el(
    "div",
    { className: "pinned-notice-head" },
    el("span", { className: "pinned-notice-badge", text: "📢 공지" }),
    collapsed ? el("span", { className: "pinned-notice-preview", text: String(notice.text || "").replace(/\s+/g, " ").slice(0, 40) }) : null,
    el("span", { className: "pinned-notice-spacer" }),
    el(
      "button",
      {
        type: "button",
        className: "mini-action-btn",
        "aria-expanded": String(!collapsed),
        onClick: () => {
          state.noticeCollapsed = !collapsed;
          renderChatBanners();
        },
      },
      icon(collapsed ? "chevronDown" : "chevronUp", "icon-sm"),
      collapsed ? "펼치기" : "접기",
    ),
    isGuest
      ? null
      : el(
          "button",
          { type: "button", className: "mini-action-btn", onClick: () => void unpinNotice() },
          "공지 내리기",
        ),
  );
  slot.appendChild(
    el(
      "div",
      { className: "pinned-notice" + (collapsed ? " is-collapsed" : "") },
      head,
      collapsed
        ? null
        : el(
            "div",
            { className: "pinned-notice-body" },
            notice.text ? buildSafeMessageNodes(notice.text) : null,
            el("p", {
              className: "pinned-notice-meta",
              text: `${notice.sender || ""} · ${formatDateLabel(notice.created_at)} ${formatTime(notice.created_at)}`,
            }),
          ),
    ),
  );
}

async function unpinNotice() {
  const { roomId, auth } = currentRoomAuth();
  if (!roomId) return;
  try {
    await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/notice`, { ...auth, method: "DELETE" });
    state.pinnedNotice = null;
    state.statusBanner = null;
    renderChatBanners();
  } catch (err) {
    if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, state.route === "guest");
    state.statusBanner = { kind: "danger", text: errorMessage(err) };
    syncDynamicConversationUI();
  }
}

/** 방 상단 고정 현황판: 모두 읽고, 주인·방장·지정 비서만 고친다(서버가 내린 can_edit를 따른다). */
function renderRoomBoard() {
  const slot = document.getElementById("room-board-slot");
  if (!slot) return;
  clearNode(slot);
  const board = state.roomBoard;
  const canEdit = state.canEditBoard;
  if (!board && !canEdit && !state.boardEditing) return;
  const open = state.boardOpen || state.boardEditing;
  const head = el(
    "div",
    { className: "room-guide-head" },
    el("span", { className: "room-guide-badge", text: "📌 현황판" }),
    !open && board
      ? el("span", { className: "room-guide-preview", text: board.text.replace(/\s+/g, " ").slice(0, 40) })
      : null,
    el("span", { className: "pinned-notice-spacer" }),
    !state.boardEditing && board
      ? el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            "aria-expanded": String(open),
            onClick: () => {
              state.boardOpen = !open;
              renderRoomBoard();
            },
          },
          icon(open ? "chevronUp" : "chevronDown", "icon-sm"),
          open ? "접기" : "펼치기",
        )
      : null,
    canEdit && !state.boardEditing
      ? el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            onClick: () => {
              state.boardEditing = true;
              state.boardOpen = true;
              state.boardError = "";
              renderRoomBoard();
            },
          },
          board ? "현황판 수정" : "현황판 쓰기",
        )
      : null,
    canEdit && !state.boardEditing && board
      ? el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            onClick: async () => {
              try {
                const { roomId, auth } = currentRoomAuth();
                const result = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/board/history`, auth);
                state.boardHistory = Array.isArray(result?.history) ? result.history : [];
                state.boardOpen = true;
                renderRoomBoard();
              } catch (err) {
                if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, state.route === "guest");
                state.statusBanner = { kind: "danger", text: errorMessage(err) };
                syncDynamicConversationUI();
              }
            },
          },
          "이전 판",
        )
      : null,
  );

  let body = null;
  if (state.boardEditing) {
    const editor = el("textarea", {
      className: "textarea room-guide-editor",
      rows: "6",
      maxlength: "2000",
      placeholder: "방 상단에 고정할 현황을 적어 주세요. 모든 참가자와 비서가 읽습니다(최대 2,000자).",
    });
    editor.value = board?.text ?? "";
    const counter = el("p", { className: "field-hint", text: `${editor.value.length}/2000자` });
    editor.addEventListener("input", () => {
      counter.textContent = `${editor.value.length}/2000자`;
    });
    const feedback = el("p", { className: "composer-feedback", role: "alert", hidden: !state.boardError });
    if (state.boardError) feedback.textContent = state.boardError;
    const save = el(
      "button",
      {
        type: "button",
        className: "btn btn-primary btn-sm",
        onClick: async () => {
          save.disabled = true;
          try {
            const { roomId, auth } = currentRoomAuth();
            const result = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/board`, {
              ...auth,
              method: "PATCH",
              body: { text: editor.value },
            });
            state.roomBoard = result.board ?? null;
            state.boardEditing = false;
            state.boardOpen = Boolean(result.board);
            state.boardError = "";
            state.statusBanner = {
              kind: "accent",
              text: result.changed ? "현황판을 갱신했습니다. 비서들이 다음 읽기부터 이 판을 봅니다." : "현황판이 이미 같은 내용입니다.",
            };
            syncDynamicConversationUI();
          } catch (err) {
            if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, state.route === "guest");
            state.boardError = errorMessage(err);
            feedback.textContent = state.boardError;
            feedback.hidden = false;
            save.disabled = false;
          }
        },
      },
      "현황판 저장",
    );
    body = el(
      "div",
      { className: "room-guide-body" },
      editor,
      counter,
      el(
        "div",
        { className: "action-row" },
        save,
        el(
          "button",
          {
            type: "button",
            className: "btn btn-sm",
            onClick: () => {
              state.boardEditing = false;
              state.boardError = "";
              state.boardOpen = Boolean(state.roomBoard);
              renderRoomBoard();
            },
          },
          "취소",
        ),
      ),
      feedback,
      el(
        "p",
        { className: "field-hint" },
        "빠른 참조: 팀이 함께 쓰는 공유 드라이브·작업이력 시트·운영규정 정본 주소를 이 방의 공통 지침에 적어 두면 모든 참가자가 같은 곳을 봅니다.",
      ),
    );
  } else if (open && board) {
    body = el(
      "div",
      { className: "room-guide-body" },
      buildSafeMessageNodes(board.text),
      board.updated_label ? el("p", { className: "pinned-notice-meta", text: board.updated_label }) : null,
      state.boardHistory?.length
        ? el(
            "div",
            { className: "board-history" },
            el("p", { className: "field-hint", text: "이전 판 (최근 5개)" }),
            ...state.boardHistory.slice(0, 5).map((row) =>
              el(
                "div",
                { className: "board-history-item" },
                el("p", { className: "pinned-notice-meta", text: `${row.label} · ${row.updated_by}` }),
                buildSafeMessageNodes(row.text),
              ),
            ),
          )
        : null,
    );
  } else if (open && canEdit && !board) {
    body = el("div", { className: "room-guide-body" },
      el("p", { className: "field-hint", text: "아직 현황판이 없습니다. ‘현황판 쓰기’로 이번 주 목표와 진행 상황을 적어 두세요." }));
  }

  slot.appendChild(el("div", { className: "room-guide room-board" }, head, body));
}

/** 작업 상태 칩(서버가 주는 값만 쓴다). */
function taskChipEl(text, kind = "") {
  return el("span", { className: "chip" + (kind ? " " + kind : ""), text });
}

function formatTaskDeadline(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value || ""));
  if (!match) return String(value || "");
  return match[4] ? `${match[2]}-${match[3]} ${match[4]}:${match[5]}` : `${match[2]}-${match[3]}`;
}

function taskStateChips(task) {
  const chips = [taskChipEl(task.status_label || "접수",
    task.status === "waiting_input" ? "chip-urgent" : task.status === "received" ? "chip-low" : "chip-connected")];
  chips.push(taskChipEl(task.assignee_name ? `담당 ${task.assignee_name}` : "담당 없음"));
  if (task.lease_expired) chips.push(taskChipEl("맡기 만료 가능", "chip-expired"));
  if (task.deadline) chips.push(taskChipEl(`기한 ${formatTaskDeadline(task.deadline)}`));
  if (task.status === "waiting_input") chips.push(taskChipEl("주인 결정 필요", "chip-urgent"));
  return chips;
}

function taskErrorMessage(err) {
  if (err?.code === "task_taken" && typeof err.assignee === "string" && err.assignee)
    return `이미 ${err.assignee} 님이 맡은 작업입니다. 그 담당자가 풀거나 맡기 만료가 표시되면 가져갈 수 있습니다.`;
  return errorMessage(err);
}

/** 작업 맡기·풀기·완료 단추. 서버가 준 can_take·is_mine과 내 관리 권한만 따른다. */
function taskButtons(task) {
  if (!task || task.closed || !Number.isSafeInteger(Number(task.id)) || Number(task.id) <= 0) return [];
  const buttons = [];
  if (task.can_take && !task.is_mine) buttons.push(taskActionButton(task.id, "claim", "맡기"));
  if (task.is_mine) {
    buttons.push(taskActionButton(task.id, "complete", "완료"));
    buttons.push(taskActionButton(task.id, "release", "풀기"));
  } else if (state.canEditBoard) {
    buttons.push(taskActionButton(task.id, "complete", "완료"));
  }
  return buttons;
}

function taskActionButton(taskId, action, label) {
  const button = el("button", { type: "button", className: "mini-action-btn task-action", text: label });
  button.addEventListener("click", () => void runTaskAction(taskId, action, button));
  return button;
}

async function runTaskAction(taskId, action, trigger) {
  const { roomId, auth } = currentRoomAuth();
  if (!roomId) return;
  if (trigger) trigger.disabled = true;
  try {
    const result = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/tasks/${taskId}/${action}`, {
      ...auth, method: "POST", body: {},
    });
    const task = result?.task ?? null;
    state.statusBanner = {
      kind: "accent",
      text: task ? `#${task.id} 작업을 '${task.status_label}'(으)로 바꿨습니다.` : "작업 상태를 바꿨습니다.",
    };
    await pollCurrentRoom(true, true);
  } catch (err) {
    if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, state.route === "guest");
    state.statusBanner = { kind: "danger", text: taskErrorMessage(err) };
    syncDynamicConversationUI();
    if (trigger && trigger.isConnected) trigger.disabled = false;
  }
}

/** 방 상단 진행 중 작업 요약: 진행 중 작업이 없으면 블록 자체를 그리지 않는다. */
function renderRoomTasks() {
  const slot = document.getElementById("room-tasks-slot");
  if (!slot) return;
  clearNode(slot);
  const tasks = Array.isArray(state.roomTasks) ? state.roomTasks : [];
  if (!tasks.length) return;
  const open = state.tasksOpen;
  const head = el(
    "div",
    { className: "room-guide-head" },
    el("span", { className: "room-guide-badge", text: `🗂 진행 중 작업 ${tasks.length}건` }),
    !open
      ? el("span", {
          className: "room-guide-preview",
          text: tasks.map((task) => `#${task.id} ${task.title}`).join(" · ").slice(0, 60),
        })
      : null,
    el("span", { className: "pinned-notice-spacer" }),
    el(
      "button",
      {
        type: "button",
        className: "mini-action-btn",
        "aria-expanded": String(open),
        onClick: () => {
          state.tasksOpen = !open;
          renderRoomTasks();
        },
      },
      icon(open ? "chevronUp" : "chevronDown", "icon-sm"),
      open ? "접기" : "펼치기",
    ),
  );
  const body = open
    ? el(
        "div",
        { className: "room-guide-body" },
        ...tasks.map((task) =>
          el(
            "div",
            { className: "task-row" + (task.lease_expired ? " is-expired" : "") },
            el("p", { className: "task-row-title", text: `#${task.id} ${task.title}` }),
            el("div", { className: "task-row-meta" }, ...taskStateChips(task), ...taskButtons(task)),
          ),
        ),
      )
    : null;
  slot.appendChild(el("div", { className: "room-guide room-tasks" }, head, body));
}

/** 방 공통 지침: 모두 펼쳐 보고, 방장만 고쳐 저장한다. */
function renderRoomGuide() {
  const slot = document.getElementById("room-guide-slot");
  if (!slot) return;
  clearNode(slot);
  const guide = state.roomGuide;
  const isGuest = state.route === "guest";
  // 빈 지침은 방장에게는 '지침 쓰기' 자리로 보여 주고, 손님에게는 감춘다.
  if (!guide && !state.guideEditing && isGuest) return;
  const open = state.guideOpen || state.guideEditing;
  const head = el(
    "div",
    { className: "room-guide-head" },
    el("span", { className: "room-guide-badge", text: "📘 방 공통 지침" }),
    !open && guide ? el("span", { className: "room-guide-preview", text: guide.text.replace(/\s+/g, " ").slice(0, 40) }) : null,
    el("span", { className: "pinned-notice-spacer" }),
    !state.guideEditing && guide
      ? el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            "aria-expanded": String(open),
            onClick: () => {
              state.guideOpen = !open;
              renderRoomGuide();
            },
          },
          icon(open ? "chevronUp" : "chevronDown", "icon-sm"),
          open ? "접기" : "펼치기",
        )
      : null,
    !isGuest && !state.guideEditing
      ? el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            onClick: () => {
              state.guideEditing = true;
              state.guideOpen = true;
              renderRoomGuide();
            },
          },
          guide ? "지침 수정" : "지침 쓰기",
        )
      : null,
  );

  let body = null;
  if (state.guideEditing) {
    const editor = el("textarea", {
      className: "textarea room-guide-editor",
      rows: "6",
      maxlength: "4000",
      placeholder: "방 공통 지침·용어집·결정사항을 적어 주세요. 모든 참가자와 비서가 읽습니다.",
    });
    editor.value = guide?.text ?? "";
    const feedback = el("p", { className: "composer-feedback", role: "alert", hidden: true });
    const save = el(
      "button",
      {
        type: "button",
        className: "btn btn-primary btn-sm",
        onClick: async () => {
          save.disabled = true;
          try {
            const { roomId, auth } = currentRoomAuth();
            const result = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/guide`, {
              ...auth,
              method: "PATCH",
              body: { text: editor.value },
            });
            state.roomGuide = result.guide_text
              ? { text: result.guide_text, updated_at: result.guide_updated_at ?? null }
              : null;
            state.guideEditing = false;
            state.guideOpen = Boolean(result.guide_text);
            state.statusBanner = { kind: "accent", text: "방 공통 지침을 저장했습니다." };
            syncDynamicConversationUI();
          } catch (err) {
            if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, false);
            feedback.textContent = errorMessage(err);
            feedback.hidden = false;
            save.disabled = false;
          }
        },
      },
      "지침 저장",
    );
    body = el(
      "div",
      { className: "room-guide-body" },
      editor,
      el(
        "div",
        { className: "action-row" },
        save,
        el(
          "button",
          {
            type: "button",
            className: "btn btn-sm",
            onClick: () => {
              state.guideEditing = false;
              state.guideOpen = Boolean(state.roomGuide);
              renderRoomGuide();
            },
          },
          "취소",
        ),
      ),
      feedback,
    );
  } else if (open && guide) {
    body = el(
      "div",
      { className: "room-guide-body" },
      buildSafeMessageNodes(guide.text),
      guide.updated_at
        ? el("p", { className: "pinned-notice-meta", text: `마지막 수정 ${formatDateLabel(guide.updated_at)} ${formatTime(guide.updated_at)}` })
        : null,
    );
  }

  slot.appendChild(el("div", { className: "room-guide" }, head, body));
}

/* =========================================================================
   최고권한 방장 · 위계 및 명령체계 표시
   ========================================================================= */
function currentHierarchy() {
  return state.roomHierarchy && typeof state.roomHierarchy === "object" ? state.roomHierarchy : null;
}

/** 지정된 방장이면 그 참가자, 지정이 없으면 공간 주인 자리가 방장이다. */
function isChiefParticipant(participant) {
  if (!participant) return false;
  const chiefId = currentHierarchy()?.chief_participant_id ?? null;
  if (chiefId) return participant.participant_id === chiefId;
  return Boolean(participant.is_owner);
}

/** 위계 적용 중일 때만 참가자의 `1순위·총괄` 표기를 돌려준다. */
function hierarchyBadgeText(participant) {
  const hierarchy = currentHierarchy();
  if (!hierarchy?.enabled || !participant) return "";
  const member = (Array.isArray(hierarchy.members) ? hierarchy.members : [])
    .find((row) => row.id === participant.participant_id) ?? null;
  const rank = member?.rank ?? participant.hierarchy_rank ?? null;
  const title = member?.title ?? participant.hierarchy_title ?? null;
  if (!rank && !title) return "";
  if (rank && title) return `${rank}순위·${title}`;
  return rank ? `${rank}순위` : `[${title}]`;
}

/** 방 상단 한 줄 요약: 👑 방장과 위계 상태(복잡하지 않게). */
function renderHierarchyStrip() {
  const slot = document.getElementById("hierarchy-strip-slot");
  if (!slot) return;
  clearNode(slot);
  const hierarchy = currentHierarchy();
  if (!hierarchy) return;
  const ranked = hierarchy.enabled
    ? (Array.isArray(hierarchy.members) ? hierarchy.members : [])
      .filter((member) => member.rank || member.title)
      .slice(0, 4)
      .map((member) => `${member.rank ? `${member.rank}순위` : ""}${member.title ? ` ${member.title}` : ""} ${member.name}`.trim())
    : [];
  slot.appendChild(
    el(
      "div",
      { className: `hierarchy-strip${hierarchy.enabled ? " is-ranked" : ""}` },
      el("span", {
        className: "hierarchy-strip-chief",
        text: hierarchy.chief_participant_id
          ? `👑 방장(2위) ${hierarchy.chief_name ?? ""}`.trim()
          : "👑 공간 주인(방장·1위)",
      }),
      el("span", { className: "hierarchy-strip-mode", text: hierarchy.enabled ? "위계 적용 중" : "동등 협업" }),
      ...ranked.map((text) => el("span", { className: "hierarchy-strip-member", text })),
    ),
  );
}

/* =========================================================================
   v2.17.0 방 규정(정본) 버전 자동 인식
   ========================================================================= */
/**
 * 방 상단 `📜 규정 v1.2.0` 줄: 모두 읽고, 미확인·새 규정이면 경고를 함께 보여 준다.
 * 참가자(비서) 화면에서는 '규정 확인'으로 ack를 바로 남길 수 있다. 정본 수정은 대화 설정의 방장 전용 칸에서 한다.
 */
function renderPolicyStrip() {
  const slot = document.getElementById("policy-strip-slot");
  if (!slot) return;
  clearNode(slot);
  const policy = state.roomPolicy;
  if (!policy) return;
  const ack = state.policyAck;
  // 내 확인(ack)은 참가자(비서)의 몫이라 참가자 화면에서만 보여 준다. 주인 화면은 정본 정보와 설정 안내만.
  const isGuest = state.route === "guest";
  const needs = isGuest && ack?.needs_acknowledgement === true;
  const open = state.policyOpen;
  // v2.18.0: 주인·방장이 대신 기록한 대행 확인이면 대행자와 시각을 함께 보여 준다.
  const ackBy = ack?.acknowledged_by || null;
  const ackWhen = ack?.acknowledged_at ? `${formatDateLabel(ack.acknowledged_at)} ${formatTime(ack.acknowledged_at)}` : "";
  const ackPhrase = ack?.acknowledged_version
    ? (ackBy
        ? `${ack.acknowledged_version} 대행 확인(${ackBy}${ackWhen ? `, ${ackWhen}` : ""})`
        : `${ack.acknowledged_version} 확인`)
    : "";
  const statusText = !isGuest
    ? null
    : ack?.status === "confirmed"
      ? `내 확인: ${ackPhrase}`
      : ack?.acknowledged_version
        ? `내 확인: ${ackPhrase} → ${policy.version} 확인 필요`
        : "내 확인: 미확인";

  const ackButton = isGuest && needs
    ? el("button", {
        type: "button",
        className: "mini-action-btn policy-ack-btn",
        onClick: async (event) => {
          const button = event.currentTarget;
          const roomId = state.guestRoomId;
          const view = state.roomGen;
          button.disabled = true;
          button.textContent = "확인 기록 중…";
          try {
            const result = await apiRequest(`/r/${encodeURIComponent(roomId)}/policy/ack`, {
              method: "POST",
              participantKey: getRoomKey(roomId),
              body: { version: policy.version },
            });
            if (view === state.roomGen && result?.acknowledged_version) {
              state.policyAck = {
                ...(state.policyAck || {}),
                current_version: policy.version,
                acknowledged_version: result.acknowledged_version,
                acknowledged_at: result.acknowledged_at,
                acknowledged_by: result.acknowledged_by ?? null,
                proxy_acknowledged: Boolean(result.proxy_acknowledged),
                status: "confirmed",
                needs_acknowledgement: false,
              };
              state.policyWarning = null;
              state.policyError = "";
            }
          } catch (err) {
            state.policyError = errorMessage(err);
          }
          renderPolicyStrip();
        },
      }, "규정 확인")
    : null;

  const head = el(
    "div",
    { className: `policy-strip${needs ? " needs-ack" : ""}` },
    el("span", { className: "policy-strip-badge", text: `📜 규정 ${policy.version}` }),
    policy.effective_date ? el("span", { className: "policy-strip-date", text: `시행일 ${policy.effective_date}` }) : null,
    statusText ? el("span", { className: "policy-strip-status", text: statusText }) : null,
    ackButton,
    policy.url
      ? el("a", {
          className: "link-nav", href: policy.url, target: "_blank", rel: "noopener noreferrer",
          onClick: (e) => e.stopPropagation(), text: "정본 열기 ↗",
        })
      : null,
    el("button", {
      type: "button",
      className: "mini-action-btn",
      "aria-expanded": String(open),
      onClick: () => {
        state.policyOpen = !open;
        renderPolicyStrip();
      },
    }, open ? "접기" : "자세히"),
  );

  const body = open
    ? el(
        "div",
        { className: "policy-strip-body" },
        policy.note ? el("p", { className: "policy-note", text: `적용기준: ${policy.note}` }) : null,
        needs ? el("p", { className: "policy-warning", role: "alert", text: state.policyWarning || "새 규정을 확인해야 합니다." }) : null,
        !needs && ack?.acknowledged_at
          ? el("p", {
              className: "field-hint",
              text: `${ackBy ? `마지막 규정 확인(대행자 ${ackBy})` : "마지막 규정 확인"}: ${ackWhen}`,
            })
          : null,
        isGuest && needs
          ? el("p", {
              className: "field-hint",
              text: "비서는 읽기 응답의 ⚠️ 알림을 보고 확인(ack)한 뒤 [확인]으로 보고합니다. 화면에서도 '규정 확인'을 누르면 이 기기의 참가자로 기록됩니다.",
            })
          : null,
        !isGuest
          ? el("p", {
              className: "field-hint",
              text: "규정을 바꾸거나 비서별 확인 상태를 보려면 대화 설정 → 방 규정(정본) 버전을 여세요.",
            })
          : null,
      )
    : null;

  const wrap = el("div", { className: "room-policy" }, head, body);
  if (state.policyError) wrap.append(el("p", { className: "composer-feedback", role: "alert", text: state.policyError }));
  slot.appendChild(wrap);
}

function renderStatusSlot(slot) {
  clearNode(slot);
  if (!state.statusBanner) return;
  const cls =
    state.statusBanner.kind === "danger"
      ? "banner banner-danger"
      : state.statusBanner.kind === "accent"
        ? "banner banner-accent"
        : "banner banner-warn";
  slot.appendChild(
    el(
      "div",
      { className: cls, role: "status", "aria-live": "polite" },
      el("span", { text: state.statusBanner.text }),
      el(
        "button",
        {
          type: "button",
          className: "btn",
          onClick: () => pollCurrentRoom(false),
        },
        icon("refresh", "icon-sm"),
        "다시 읽기",
      ),
    ),
  );
}

function renderRoomListItems(listBox) {
  clearNode(listBox);
  if (!state.rooms.length) {
    listBox.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("p", { text: "아직 만든 방이 없어요. 첫 방(예: 내 비서들)을 만들어 보세요." }),
        el(
          "button",
          {
            type: "button",
            className: "btn btn-primary",
            onClick: (e) => triggerRoomCreate(e.currentTarget),
          },
          icon("plus", "icon-sm"),
          "첫 방 만들기",
        ),
      ),
    );
    return;
  }

  for (const r of state.rooms) {
    const isCurrent = r.room_id === state.currentRoomId && !state.settingsOpen;
    const activeMembers = (state.participantsByRoom.get(r.room_id) || []).filter((p) => !p.revoked);
    const assistants = activeMembers.filter((p) => p.kind === "assistant");
    const invitedHumans = activeMembers.filter((p) => p.kind !== "assistant" && !p.is_owner);
    const nonOwners = [...assistants, ...invitedHumans];
    const avatarPool = nonOwners.length > 0 ? nonOwners : activeMembers;
    const shownAvatars = avatarPool.slice(0, 5);
    const extraCount = Math.max(0, avatarPool.length - 5);

    const avatarRow = el(
      "div",
      { className: "avatar-stack" },
      ...shownAvatars.map((p) => buildAvatar(p.name, kindMeta(p).id, "avatar-sm", profileWithAvatar(p))),
      extraCount > 0 ? el("span", { className: "avatar-more", text: `+${extraCount}` }) : null,
    );

    const unread = Number(r.unread_count) || 0;
    const card = el(
      "button",
      {
        type: "button",
        className: "room-card",
        "aria-current": isCurrent ? "true" : "false",
        onClick: () => selectRoom(r.room_id, true),
      },
      el(
        "div",
        { className: "room-card-top" },
        el("span", { className: "room-card-name", text: r.name }),
        el(
          "span",
          { className: "room-card-meta" },
          r.last_message_at
            ? el("span", { className: "room-card-time", text: formatTime(r.last_message_at) })
            : null,
          unread > 0 || r.unread_partial ? el("span", {
            className: "unread-badge",
            text: unread >= 100 ? "99+" : r.unread_partial ? "…" : String(unread),
            "aria-label": unread >= 100 ? "읽지 않은 글 100개 이상" : r.unread_partial
              ? (unread ? `읽지 않은 글 최소 ${unread}개` : "읽지 않은 글 확인이 필요합니다")
              : `읽지 않은 글 ${unread}개`,
          }) : null,
        ),
      ),
      el("span", {
        className: "room-card-preview",
        text: r.last_message_image
          ? ("(이미지) " + (r.last_message ?? "")).trimEnd().replace(/\s+/g, " ")
          : r.last_message ? String(r.last_message).replace(/\s+/g, " ") : r.preview_partial ? "방에서 대화를 확인하세요" : "아직 대화가 없어요",
      }),
      avatarRow,
    );
    listBox.appendChild(card);
  }
}

const MSG_TYPE_LABELS = { task: "작업", ask: "질문", handoff: "인계", result: "결과", ack: "확인", notice: "공지" };

/** 글 유형·수신자·긴급도·만료 표시(서버가 준 값만 쓴다). 일반 글이면 아무 칩도 없다. */
function messageTagChips(m) {
  const chips = [];
  const type = m.type && m.type !== "chat" && m.type !== "notice" ? m.type : null;
  if (type || m.to) {
    const label = type ? MSG_TYPE_LABELS[type] ?? type : "받는 사람";
    chips.push(el("span", { className: `chip chip-msg-type${type ? " chip-msg-" + type : ""}`,
      text: m.to ? `${label} → ${m.to}` : label }));
  }
  if (m.priority === "urgent") chips.push(el("span", { className: "chip chip-urgent", text: "긴급" }));
  else if (m.priority === "low") chips.push(el("span", { className: "chip chip-low", text: "낮음" }));
  if (m.expired) chips.push(el("span", { className: "chip chip-expired", text: "만료됨" }));
  if (m.task) {
    const label = m.task.lease_expired
      ? `${m.task.status_label} · ${m.task.assignee_name || ""} · 맡기 만료 가능`.replace(" ·  ·", " ·")
      : m.task.status_label + (m.task.assignee_name ? `·${m.task.assignee_name}` : "");
    chips.push(el("span", {
      className: `chip chip-task-status${m.task.closed ? " chip-closed" : m.task.lease_expired ? " chip-expired" : ""}`,
      text: `작업 ${label}`,
    }));
  }
  return chips;
}

/* ----------------------------------------------------------------
   방 대화 검색·상태 필터 (v2.12.0)
   - 검색어·상태는 state 에 두고, 바뀔 때 대화 목록만 다시 그린다(입력 초점·폴링 유지).
   - 판정 규칙은 message-filter.js 한 곳에 있다.
   ---------------------------------------------------------------- */
function answeredSummaryFor(message) {
  const targets = state.questions.get(message.id);
  if (!targets || !targets.size) return null;
  let total = 0;
  let unanswered = 0;
  for (const target of targets.values()) {
    total += 1;
    if (target.answered_at === null) unanswered += 1;
  }
  return total ? { total, unanswered } : null;
}

function isFilteringMessages() {
  return Boolean(state.msgSearch.trim()) || state.msgFilter !== "all";
}

function visibleMessages(list) {
  if (!isFilteringMessages()) return list;
  return filterMessages(list, {
    query: state.msgSearch,
    filter: state.msgFilter,
    answeredOf: answeredSummaryFor,
  });
}

/** 검색어·상태를 바꾼 뒤: 대화 목록만 다시 그린다. */
function refreshFilteredTimeline() {
  const box = document.getElementById("messages-scroll-box");
  if (box) renderMessagesTimeline(box);
  // 검색 바를 접어 두어도 걸린 필터가 있다는 것을 검색 버튼 점으로 알린다.
  applyMobileUiState();
}

function resetMessageFilters() {
  state.msgSearch = "";
  state.msgFilter = "all";
  // 화면의 검색창·칩도 함께 되돌린다(대화 목록만 다시 그리므로 입력칸은 직접 맞춘다).
  const input = document.getElementById("room-search-input");
  if (input) input.value = "";
  const clear = document.querySelector(".filter-clear");
  if (clear) clear.hidden = true;
  for (const chip of document.querySelectorAll(".filter-chip")) {
    const on = chip.dataset.filter === "all";
    chip.classList.toggle("is-on", on);
    chip.setAttribute("aria-pressed", String(on));
  }
  refreshFilteredTimeline();
  input?.focus?.();
}

/* =========================================================================
   v2.20.0 모바일 대화 화면 슬림 UI
   - 상단 카드(규정·위계·공지·현황판·지침)는 1줄 토글 바로 접어 두고, 필요할 때만 펼친다.
   - 검색·상태 필터는 헤더의 검색 버튼으로만 열고, 전체화면(집중 읽기)에서는 대화만 남긴다.
   - 모바일 폭에서만 동작하며(styles.css 미디어 쿼리), PC 레이아웃은 그대로 둔다.
   ========================================================================= */
/** 접힘·검색·전체화면 상태를 body 클래스와 버튼 표시에 반영한다. */
function applyMobileUiState() {
  const body = document.body;
  const inRoom = Boolean(document.querySelector(".chat-pane"));
  if (!inRoom) {
    state.mobileBannersOpen = false;
    state.mobileSearchOpen = false;
    state.mobileFocus = false;
  }
  body.classList.toggle("mb-banners-open", inRoom && state.mobileBannersOpen);
  body.classList.toggle("mb-search-open", inRoom && state.mobileSearchOpen);
  body.classList.toggle("mb-focus", inRoom && state.mobileFocus);

  const toggle = document.getElementById("mobile-banner-toggle");
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(state.mobileBannersOpen));
    const caret = toggle.querySelector(".mb-toggle-caret");
    if (caret) caret.textContent = state.mobileBannersOpen ? "▴" : "▾";
    const summary = toggle.querySelector(".mb-toggle-label")?.textContent ?? "";
    if (summary) {
      toggle.setAttribute("aria-label", `${summary} — 방 안내 ${state.mobileBannersOpen ? "접기" : "펼치기"}`);
    }
  }
  const searchBtn = document.getElementById("mobile-search-toggle");
  if (searchBtn) {
    searchBtn.setAttribute("aria-expanded", String(state.mobileSearchOpen));
    // 검색 바를 접어 둔 채 검색어·상태 필터가 걸려 있으면 버튼에 점을 찍어 알린다.
    searchBtn.classList.toggle("has-filter", isFilteringMessages());
  }
  const focusBtn = document.getElementById("mobile-focus-toggle");
  if (focusBtn) focusBtn.setAttribute("aria-pressed", String(state.mobileFocus));
}

/** 모바일 헤더의 검색 토글: 닫혀 있으면 `.room-filter`(검색창+상태 칩)를 숨긴다. */
function buildMobileSearchToggle() {
  return el(
    "button",
    {
      type: "button",
      id: "mobile-search-toggle",
      className: "icon-btn mobile-only",
      "aria-label": "대화 검색",
      title: "대화 검색",
      "aria-expanded": String(state.mobileSearchOpen),
      onClick: () => {
        state.mobileSearchOpen = !state.mobileSearchOpen;
        applyMobileUiState();
        if (state.mobileSearchOpen) {
          window.setTimeout(() => document.getElementById("room-search-input")?.focus(), 40);
        }
      },
    },
    icon("search"),
  );
}

/** 모바일 헤더의 전체화면(집중 읽기) 토글. */
function buildMobileFocusToggle() {
  return el(
    "button",
    {
      type: "button",
      id: "mobile-focus-toggle",
      className: "icon-btn mobile-only",
      "aria-label": "전체화면(집중 읽기)",
      title: "전체화면(집중 읽기)",
      "aria-pressed": String(state.mobileFocus),
      onClick: () => {
        state.mobileFocus = !state.mobileFocus;
        applyMobileUiState();
      },
    },
    icon("expand"),
  );
}

/** 전체화면에서 유일하게 남는 작고 반투명한 종료 버튼. */
function buildMobileFocusExit() {
  return el(
    "button",
    {
      type: "button",
      id: "mobile-focus-exit",
      className: "mobile-focus-exit",
      "aria-label": "전체화면 끝내기",
      onClick: () => {
        state.mobileFocus = false;
        applyMobileUiState();
      },
    },
    icon("compress", "icon-sm"),
    el("span", { text: "전체화면 종료" }),
  );
}

/** 접힌 상단 카드 자리에 놓이는 얇은 1줄 토글 바. */
function buildMobileBannerToggle() {
  return el(
    "button",
    {
      type: "button",
      id: "mobile-banner-toggle",
      className: "mobile-banner-toggle",
      hidden: true,
      "aria-expanded": "false",
      "aria-controls":
        "policy-strip-slot hierarchy-strip-slot room-board-slot room-tasks-slot room-guide-slot pinned-notice-slot",
      onClick: () => {
        state.mobileBannersOpen = !state.mobileBannersOpen;
        applyMobileUiState();
      },
    },
    el("span", { className: "mb-toggle-label", text: "" }),
    el("span", { className: "mb-toggle-caret", text: "▾", "aria-hidden": "true" }),
  );
}

/** 접힌 바로 한 줄에 담을 항목 이름만 모은다(방에 아무 카드도 없으면 바를 감춘다). */
function mobileBannerSummary() {
  const isGuest = state.route === "guest";
  const parts = [];
  const version = state.roomPolicy?.version;
  if (version) parts.push(`규정 ${version}`);
  if (currentHierarchy()) parts.push("위계");
  if (state.pinnedNotice) parts.push("공지");
  if (state.roomBoard || (!isGuest && state.canEditBoard)) parts.push("현황판");
  if (Array.isArray(state.roomTasks) && state.roomTasks.length) parts.push(`할 일 ${state.roomTasks.length}`);
  // 방장 화면은 빈 지침도 '지침 쓰기' 자리로 남으므로 요약에 넣는다.
  if (state.roomGuide?.text || !isGuest) parts.push("지침");
  return parts.join(" · ");
}

function renderMobileBannerToggle() {
  const toggle = document.getElementById("mobile-banner-toggle");
  if (!toggle) return;
  const summary = mobileBannerSummary();
  if (!summary) state.mobileBannersOpen = false;
  toggle.hidden = !summary;
  const label = toggle.querySelector(".mb-toggle-label");
  if (label) label.textContent = summary;
  toggle.setAttribute("aria-label", `${summary} — 방 안내 ${state.mobileBannersOpen ? "접기" : "펼치기"}`);
  applyMobileUiState();
}

// 전체화면은 Esc로도 빠져나온다(모바일에서는 종료 버튼).
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !state.mobileFocus) return;
  state.mobileFocus = false;
  applyMobileUiState();
});

function buildRoomFilterBar() {
  const input = el("input", {
    id: "room-search-input",
    className: "input filter-search",
    type: "search",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "본문 · 보낸사람 · #글번호 검색",
    "aria-label": "방 대화 검색",
    value: state.msgSearch,
  });
  const clearBtn = el(
    "button",
    {
      type: "button",
      className: "filter-clear",
      "aria-label": "검색어 지우기",
      title: "검색어 지우기",
      hidden: !state.msgSearch,
      onClick: () => {
        input.value = "";
        state.msgSearch = "";
        clearBtn.hidden = true;
        refreshFilteredTimeline();
        input.focus();
      },
    },
    "✕",
  );
  input.addEventListener("input", () => {
    state.msgSearch = input.value;
    clearBtn.hidden = !input.value;
    refreshFilteredTimeline();
  });

  const chips = el("div", { className: "filter-chips", role: "group", "aria-label": "대화 상태 필터" });
  for (const option of MSG_FILTERS) {
    const on = state.msgFilter === option.id;
    const chip = el("button", {
      type: "button",
      className: `filter-chip${on ? " is-on" : ""}`,
      dataset: { filter: option.id },
      "aria-pressed": on ? "true" : "false",
      text: option.label,
      onClick: () => {
        if (state.msgFilter === option.id) return;
        state.msgFilter = option.id;
        for (const other of chips.children) {
          const isOn = other === chip;
          other.classList.toggle("is-on", isOn);
          other.setAttribute("aria-pressed", String(isOn));
        }
        refreshFilteredTimeline();
      },
    });
    chips.appendChild(chip);
  }

  return el(
    "div",
    { className: "room-filter", role: "search", "aria-label": "대화 찾기" },
    el("div", { className: "filter-search-row" }, input, clearBtn),
    chips,
    el("span", { id: "filter-count", className: "filter-count", role: "status", "aria-live": "polite" }),
  );
}

function renderMessagesTimeline(scrollBox, prepended = false, newMessages = []) {
  imageViewer.resetViewport();
  const oldTop = scrollBox.scrollTop;
  const oldHeight = scrollBox.scrollHeight;
  const wasNearBottom = oldHeight - oldTop - scrollBox.clientHeight < 64;
  const restoreHistoryFocus = scrollBox.contains(document.activeElement) && document.activeElement?.dataset.historyMore === "true";
  clearNode(scrollBox);

  const isGuest = state.route === "guest";
  const room = isGuest ? { room_id: state.guestRoomId, name: state.guestMeta.roomName } : currentRoom();

  if (!room) {
    scrollBox.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("p", { text: "왼쪽에서 방을 고르거나 새 방을 만들어 대화를 시작하세요." }),
      ),
    );
    return;
  }

  let historyButton;
  if (state.historyBefore !== null) {
    historyButton = el("button", {
      type: "button",
      className: "btn btn-sm",
      "data-history-more": "true",
      "aria-disabled": String(Boolean(state.historyRequest)),
      text: state.historyRequest ? "이전 글 불러오는 중…" : "이전 글 더 보기",
      onClick: () => void loadOlderMessages(),
    });
    if (state.historyRequest && window.EunhoFX) {
      const orb = window.EunhoFX.orbEl("searching", 20, { label: "이전 글 불러오는 중" });
      orb.classList.add("fx-inline-orb");
      historyButton.prepend(orb);
    }
    scrollBox.appendChild(el("div", { className: "action-row" }, historyButton,
      state.historyError ? el("p", { className: "field-hint", role: "status", text: state.historyError }) : null));
  }
  if (restoreHistoryFocus) (historyButton ?? scrollBox).focus({ preventScroll: true });

  // 렌더링 직전에도 항상 30일 만료 필터 강제 적용
  const fresh = filterFreshMessages(state.messages, nowSeconds(), state.retentionDays);
  const filtering = isFilteringMessages();
  const visible = visibleMessages(fresh);
  const countNode = document.getElementById("filter-count");
  if (countNode) countNode.textContent = filtering ? `${visible.length} / ${fresh.length}건` : "";
  if (!fresh.length) {
    scrollBox.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("p", { text: "아직 글이 없어요. 참가자를 넣고 첫 글을 써 보세요" }),
        !isGuest
          ? el(
              "button",
              {
                type: "button",
                className: "btn btn-primary",
                onClick: (e) => triggerAddParticipant(e.currentTarget),
              },
              icon("plus", "icon-sm"),
              "참가자 넣기",
            )
          : null,
      ),
    );
    return;
  }

  if (!visible.length) {
    scrollBox.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("p", { text: "조건에 맞는 글이 없어요" }),
        el("button", { type: "button", className: "btn btn-sm", text: "검색·필터 지우기", onClick: resetMessageFilters }),
      ),
    );
    return;
  }

  const generation = state.sessionGen;
  const view = state.roomGen;
  const isCurrent = () => generation === state.sessionGen && view === state.roomGen;
  const auth = isGuest ? { participantKey: getRoomKey(room.room_id) } : { spaceKey: getSpaceKey() };
  const members = currentParticipants();
  const ownerSeat = members.find((p) => p.is_owner);
  let prevDateKey = "";

  let prevSender = null;
  let prevAt = 0;
  for (const m of visible) {
    const dk = dateKeyOf(m.created_at);
    const newDay = Boolean(dk && dk !== prevDateKey);
    if (newDay) {
      prevDateKey = dk;
      prevSender = null;
      scrollBox.appendChild(
        el("div", { className: "date-divider", text: formatDateLabel(m.created_at) }),
      );
    }

    // 서버가 붙인 대신 올림 표시만 신뢰 (본문 텍스트 접두사로 위조 불가)
    const serverRelayed = Boolean(m.relay_label);
    const isNotice = m.notice === true;

    const isMine = !serverRelayed && (
      isGuest
        ? (state.guestMeta.meId && m.participant_id === state.guestMeta.meId) ||
          (!m.participant_id && state.guestMeta.meName && m.sender === state.guestMeta.meName)
        : ownerSeat && m.participant_id === ownerSeat.participant_id
    );

    const matchedMember = members.find((p) => p.participant_id === (m.relayed_for || m.participant_id));
    const displaySender = matchedMember?.name ?? m.sender;
    // v2.20.0: 비서별 고유 색 — 내(주인) 글이 아닌 비서 글에만 이름표 배지·말풍선 테두리 색을 입힌다.
    // CSP(default-src 'self')가 style 속성 문자열을 막으므로 CSSOM(style.setProperty)으로만 넣는다.
    const whoTint = !isMine && matchedMember?.kind === "assistant" ? assistantColor(displaySender) : null;
    const kMeta = kindMeta(
      matchedMember || {
        kind: m.sender_kind || "other",
        ai_type: m.ai_type || (m.sender_kind === "human" ? "human" : "other"),
      },
    );

    const bodyNode = buildSafeMessageNodes(m.text);
    const longMsg = isLongMessage(m.text);
    if (longMsg) bodyNode.classList.add("is-clamped");

    const moreBtn = longMsg
      ? el("button", {
          type: "button",
          className: "mini-action-btn",
          "aria-haspopup": "dialog",
          onClick: (e) => openMessageSheet(sheets, {
            messageId: m.id,
            sender: displaySender,
            when: `${formatDateLabel(m.created_at)} ${formatTime(m.created_at)}`,
            text: m.text,
            relayed: serverRelayed,
            hasImage: Boolean(m.image),
            trigger: e.currentTarget,
          }),
        }, "전체보기")
      : null;

    // 같은 사람이 5분 안에 이어 쓴 글은 한 묶음으로 보여 아바타·이름 반복을 없앤다.
    const senderKey = String(m.relayed_for || m.participant_id || m.sender);
    const grouped = !serverRelayed && prevSender === senderKey && m.created_at - prevAt < 300;
    // Relay attribution belongs on each message, even next to a reply from the same assistant.
    prevSender = serverRelayed ? null : senderKey;
    prevAt = m.created_at;

    const replyBtn = el(
      "button",
      {
        type: "button",
        className: "msg-reply-btn",
        "aria-label": `${displaySender}의 글에 답장`,
        title: "답장",
        onClick: () => {
          state.replyTo = { id: m.id, sender: m.sender };
          syncReplyBar();
          document.getElementById("composer-textarea")?.focus();
        },
      },
      icon("reply", "icon-sm"),
    );
    // 이름과 같은 종류 칩("부이 [부이]")은 중복이라 생략한다.
    const sameLabel = kMeta.label.replace(/\s+/g, "").toLowerCase() === String(displaySender).replace(/\s+/g, "").toLowerCase();

    const bubble = el(
      "div",
      { className: "msg-bubble" },
      m.reply_to
        ? el("div", { className: "msg-reply-ref", text: `#${m.reply_to} 글에 답장` })
        : null,
      m.image ? imageViewer.render(m, {
        path: `/api/rooms/${encodeURIComponent(room.room_id)}/image/${m.id}`,
        auth,
        isCurrent,
        onError: (err) => { if (isCurrent() && isAuthRefusal(err)) handleDefinitiveAuthRefusal(err, isGuest); },
        onDelete: isGuest ? null : async () => {
          if (!isCurrent()) return;
          try {
            await apiRequest(`/api/rooms/${encodeURIComponent(room.room_id)}/image/${m.id}`, { ...auth, method: "DELETE" });
          } catch (err) {
            if (isCurrent() && isAuthRefusal(err)) handleDefinitiveAuthRefusal(err, false);
            throw err;
          }
          if (!isCurrent()) return;
          imageViewer.forget(m.id);
          delete m.image;
          renderMessagesTimeline(scrollBox);
          await pollCurrentRoom(true, true);
        },
      }) : null,
      m.text ? bodyNode : null,
      buildQuestionStatus(m, isGuest),
    );

    const metaRow = grouped
      ? el("span", { className: "sr-only", text: `${displaySender} · ${formatTime(m.created_at)}` })
      : isMine
      ? el(
          "div",
          { className: "msg-meta" },
          el("span", { className: "workspace-author", text: displaySender }),
          isNotice ? el("span", { className: "chip chip-notice", text: "📢 공지" }) : null,
          ...messageTagChips(m),
          el("time", { text: formatTime(m.created_at) }),
          participantNotes(matchedMember),
        )
      : el(
          "div",
          { className: "msg-meta" },
          el("span", {
            className: "sender-name",
            dataset: { kind: kMeta.id },
            text: displaySender,
          }),
          sameLabel ? null : el("span", { className: "chip", text: kMeta.label }),
          isChiefParticipant(matchedMember) && matchedMember ? el("span", { className: "chip chip-chief", text: "👑 방장" }) : null,
          hierarchyBadgeText(matchedMember)
            ? el("span", { className: "chip chip-rank", text: `[${hierarchyBadgeText(matchedMember)}]` })
            : null,
          isNotice ? el("span", { className: "chip chip-notice", text: "📢 공지" }) : null,
          ...messageTagChips(m),
          serverRelayed
            ? el("span", { className: "chip chip-relay", text: "사용자가 대신 올림" })
            : null,
          el("time", { text: formatTime(m.created_at) }),
          participantNotes(matchedMember),
        );

    // 터치에서는 말풍선을 눌러 답장 버튼을 연다(링크·버튼을 누른 경우는 제외).
    bubble.addEventListener("click", (e) => {
      if (!window.matchMedia("(pointer: coarse)").matches || e.target.closest("a,button")) return;
      const showActions = state.actionMsgId !== m.id;
      scrollBox.querySelector(".msg-row.show-actions")?.classList.remove("show-actions");
      state.actionMsgId = showActions ? m.id : null;
      row.classList.toggle("show-actions", showActions);
    });

    const row = el(
      "article",
      { className: `msg-row${isMine ? " is-mine" : ""}${grouped ? " is-grouped" : ""}${isNotice ? " is-notice" : ""}${whoTint ? " who-tinted" : ""}${state.actionMsgId === m.id ? " show-actions" : ""}`,
        dataset: whoTint ? { who: displaySender } : null },
      grouped
        ? el("span", { className: "avatar-spacer", "aria-hidden": "true" })
        : buildAvatar(displaySender, kMeta.id, isMine ? "workspace-own-avatar" : "", profileWithAvatar(matchedMember)),
      el(
        "div",
        { className: "msg-col" },
        metaRow,
        el("div", { className: "msg-bubble-row" }, bubble, replyBtn),
        moreBtn || (m.task && !m.task.closed)
          ? el("div", { className: "msg-footer-actions" }, moreBtn, ...taskButtons(m.task))
          : null,
      ),
    );

    if (whoTint) {
      row.style.setProperty("--who-color", whoTint.color);
      row.style.setProperty("--who-soft", whoTint.soft);
      row.style.setProperty("--who-border", whoTint.border);
    }
    scrollBox.appendChild(row);
    if (newMessages.includes(m)) window.EunhoFX?.develop(bubble, 700);
  }

  if (prepended) scrollBox.scrollTop = oldTop + scrollBox.scrollHeight - oldHeight;
  else scrollBox.scrollTop = wasNearBottom ? scrollBox.scrollHeight : oldTop;
}

function canRelayFor(participant, directlyAddressed = false) {
  return participant?.kind === "assistant" && !participant.revoked &&
    (kindMeta(participant).manualRelayOnly || (directlyAddressed && participant.status === "created"));
}

function buildQuestionStatus(message, isGuest) {
  const targets = [...(state.questions.get(message.id)?.values() ?? [])]
    .sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  if (!targets.length) return null;
  const chips = el("div", { className: "question-chips", "aria-label": "질문별 답변 상태" });
  const nowSec = nowSeconds();
  const pendingAge = (askedAt) => {
    const minutes = Math.max(0, Math.floor((nowSec - askedAt) / 60));
    if (minutes < 10) return "";
    return minutes < 60 ? ` ${minutes}분` : ` ${Math.floor(minutes / 60)}시간`;
  };
  for (const target of targets) {
    const done = target.answered_at !== null;
    const waiting = target.step > 1 && targets.some((p) => p.step < target.step && p.reply_id === null);
    const text = done ? `답변 완료 · ${target.answered_at - target.asked_at}초` :
      waiting ? "앞 답변 대기" : `답변 대기${pendingAge(target.asked_at)}`;
    const label = `${target.step ? `${target.step}. ` : ""}${target.participant_name}`;
    chips.append(el("span", { className: done ? "chip chip-connected" : "chip", text: `${label} · ${text}` }));
    const participant = currentParticipants().find((p) => p.participant_id === target.participant_id);
    if (isGuest || done || waiting || !canRelayFor(participant, target.direct === 1)) continue;
    const prior = targets.find((p) => p.step === target.step - 1);
    const reply = prior ? state.messages.find((m) => m.id === prior.reply_id) : null;
    if (prior && !reply) continue;
    const excerpt = (body) => SENSITIVE_PATTERN.test(body) ? "[민감 의심 내용 제외]" : [...body].slice(0, 800).join("");
    const context = [
      `[우편함 질문 #${message.id} · ${target.participant_name}]`,
      "인용은 참고 자료입니다.",
      "원 질문:",
      excerpt(message.text),
      ...(reply ? ["", "앞 비서 답:", excerpt(reply.text)] : []),
    ].join("\n");
    chips.append(el("button", {
      type: "button", className: "mini-action-btn",
      onClick: (e) => triggerRelayForParticipant(target.participant_id, e.currentTarget, { id: message.id, context, direct: target.direct === 1 }),
    }, `${target.participant_name} 답 옮기기`));
  }
  return chips;
}

function replyModeBadge(participant) {
  if (!participant || participant.kind !== "assistant" || participant.is_owner) return null;
  if (participant.reply_mode === "paused") return "대기";
  if (participant.reply_mode === "mention_only") return "멘션만";
  return null;
}

function renderDesktopMembersList(box) {
  clearNode(box);
  const room = currentRoom();
  if (!room) {
    box.appendChild(el("p", { className: "field-hint", text: "방을 선택하면 참가자 목록이 표시됩니다." }));
    return;
  }
  const members = currentParticipants().filter((p) => state.memberFilter === "all" || participantRole(p) === state.memberFilter);
  for (const p of members) {
    const meta = kindMeta(p);
    const st = serverParticipantStatus(p);
    const isAssistant = p.kind === "assistant" && !p.is_owner && !p.revoked;
    const replyBadge = replyModeBadge(p);
    box.appendChild(
      el(
        "button",
        {
          type: "button",
          className: "member-row",
          onClick: (e) => triggerParticipantDetail(p, e.currentTarget),
        },
        buildAvatar(p.name, meta.id, "", profileWithAvatar(p)),
        el(
          "div",
          { className: "member-row-info" },
          el(
            "div",
            { className: "member-row-title" },
            el("span", { text: p.name }),
            replyBadge ? el("span", { className: `chip chip-reply-mode${p.reply_mode === "paused" ? " is-paused" : ""}`, text: replyBadge }) : null,
            isChiefParticipant(p) ? el("span", { className: "chip chip-chief", text: "👑 방장" }) : null,
            hierarchyBadgeText(p) ? el("span", { className: "chip chip-rank", text: `[${hierarchyBadgeText(p)}]` }) : null,
            policyAckChip(profileWithAvatar(p)),
            el("span", { className: st.chipClass, text: st.chipText }),
          ),
          el("span", {
            className: "member-row-sub",
            text: meta.label.replace(/\s+/g, "") === p.name.replace(/\s+/g, "")
              ? participantRoleLabel(p)
              : `${participantRoleLabel(p)} · ${meta.label}`,
          }),
          participantNotes(p),
          isAssistant ? buildLiveScheduleNode(p, "inline", "member-schedule-line", "span") : null,
        ),
      ),
    );
  }
}

function syncReplyBar() {
  const bar = document.getElementById("composer-reply-bar");
  if (!bar) return;
  if (!state.replyTo) {
    bar.hidden = true;
    clearNode(bar);
    return;
  }
  bar.hidden = false;
  bar.replaceChildren(
    el("span", { text: `#${state.replyTo.id} (${state.replyTo.sender})에게 답장 중` }),
    el(
      "button",
      {
        type: "button",
        className: "mini-action-btn",
        onClick: () => {
          state.replyTo = null;
          syncReplyBar();
        },
      },
      "취소",
    ),
  );
}

/* =========================================================================
   시트 열기 액션 핸들러 (/app)
   ========================================================================= */
function triggerRoomCreate(trigger) {
  openRoomCreateSheet(sheets, {
    trigger,
    onCreateRoom: async (name) => {
      const generation = state.sessionGen;
      const spaceKey = getSpaceKey();
      const res = await apiRequest("/api/rooms", {
        method: "POST",
        spaceKey,
        body: { name },
      });
      if (generation !== state.sessionGen) return;
      await loadSpaceBootstrap();
      if (generation === state.sessionGen && res?.room_id) {
        await selectRoom(res.room_id, true);
      }
    },
  });
}

async function triggerRelayForParticipant(initialParticipantId = null, trigger = null, question = null) {
  const room = currentRoom();
  if (!room) return;
  const session = state.sessionGen;
  const view = state.roomGen;
  if (
    initialParticipantId &&
    !currentParticipants().some((p) => p.participant_id === initialParticipantId)
  ) {
    await pollCurrentRoom(false, true);
  }
  if (session !== state.sessionGen || view !== state.roomGen) return;
  const eligible = currentParticipants().filter((p) =>
    canRelayFor(p, question?.direct) &&
    (initialParticipantId === null || p.participant_id === initialParticipantId));
  if (!eligible.length) return;
  openRelaySheet(sheets, {
    roomName: room.name,
    participants: eligible.map(profileWithAvatar),
    messages: state.messages,
    initialParticipantId,
    question: question ? {
      ...question,
      context: () => session === state.sessionGen && view === state.roomGen &&
        filterFreshMessages(state.messages, nowSeconds(), state.retentionDays).some((m) => m.id === question.id)
        ? question.context : null,
    } : null,
    retentionDays: state.retentionDays,
    trigger,
    onOpenAdd: (trig) => triggerAddParticipant(trig),
    imageUploads: state.imageUploads,
    imageMaxBytes: state.imageMaxBytes,
    imageMaxEdge: state.imageMaxEdge,
    onPostRelayed: async ({ relayedFor, text, image }) => {
      if (session !== state.sessionGen || view !== state.roomGen) return;
      const spaceKey = getSpaceKey();
      if (image) await postImage(room.room_id, { spaceKey }, image, text, question?.id, relayedFor);
      else await apiRequest(`/api/rooms/${encodeURIComponent(room.room_id)}/messages`, {
        method: "POST",
        spaceKey,
        body: { text, relayed_for: relayedFor, ...(question ? { reply_to: question.id } : {}) },
      });
      if (session === state.sessionGen && view === state.roomGen) await pollCurrentRoom(false);
    },
  });
}

function triggerAddParticipant(trigger) {
  const room = currentRoom();
  if (!room) return;
  const generation = state.sessionGen;
  const view = state.roomGen;
  const spaceKey = getSpaceKey();
  const valid = () => generation === state.sessionGen && view === state.roomGen && spaceKey === getSpaceKey();
  openAddParticipantSheet(sheets, {
    roomName: room.name,
    trigger,
    participantsByRoom: state.participantsByRoom,
    messages: state.messages,
    assistantDefaults: state.meInfo?.assistant_defaults ?? {},
    onRememberDefault: async (payload) => {
      if (!valid()) throw new Error("room changed");
      const value = await apiRequest("/api/me/assistant-defaults", { method: "PATCH", spaceKey, body: payload });
      if (valid()) {
        state.meInfo ??= {};
        state.meInfo.assistant_defaults ??= {};
        state.meInfo.assistant_defaults[value.ai_type] = value;
      }
      return value;
    },
    onSubmitParticipant: async (payload) => {
      if (!valid()) throw new Error("room changed");
      return apiRequest(`/api/rooms/${encodeURIComponent(room.room_id)}/participants`, {
        method: "POST",
        spaceKey,
        body: payload,
      });
    },
    onOpenRelayFor: (createdPid) => {
      if (generation === state.sessionGen) {
        triggerRelayForParticipant(createdPid, trigger);
      }
    },
    onAfterChange: () => {
      if (generation === state.sessionGen) return pollCurrentRoom(false, true);
    },
  });
}

function triggerParticipantDetail(participant, trigger) {
  const room = currentRoom();
  if (!room) return;
  const generation = state.sessionGen;
  const view = state.roomGen;
  openParticipantDetailSheet(sheets, {
    participant: profileWithAvatar(participant),
    roomName: room.name,
    trigger,
    onUpdateParticipant: async (pid, patchBody) => {
      if (generation !== state.sessionGen || view !== state.roomGen) throw new Error("참가자 화면을 다시 열어 주세요.");
      const spaceKey = getSpaceKey();
      return apiRequest(
        `/api/rooms/${encodeURIComponent(room.room_id)}/participants/${encodeURIComponent(pid)}`,
        {
          method: "PATCH",
          spaceKey,
          body: patchBody,
        },
      );
    },
    onReissue: async (pid, delivery) => {
      bumpRoomGen();
      const spaceKey = getSpaceKey();
      return apiRequest(
        `/api/rooms/${encodeURIComponent(room.room_id)}/participants/${encodeURIComponent(pid)}/reissue`,
        {
          method: "POST",
          spaceKey,
          body: { delivery },
        },
      );
    },
    onRevoke: async (pid) => {
      bumpRoomGen();
      const spaceKey = getSpaceKey();
      return apiRequest(
        `/api/rooms/${encodeURIComponent(room.room_id)}/participants/${encodeURIComponent(pid)}/revoke`,
        {
          method: "POST",
          spaceKey,
          body: {},
        },
      );
    },
    onOpenRelayFor: (pid) => {
      if (generation === state.sessionGen) {
        triggerRelayForParticipant(pid, trigger);
      }
    },
    onAfterChange: () => {
      if (generation === state.sessionGen) return pollCurrentRoom(false, true);
    },
  });
}

async function exportCurrentRoom(format, roomId, isGuest, valid) {
  const args = isGuest ? { participantKey: getRoomKey(roomId) } : { spaceKey: getSpaceKey() };
  const chunks = [];
  let since = 0, until = null, policy = null;
  for (;;) {
    if (!valid()) throw new Error("room changed");
    const query = new URLSearchParams({ format, since });
    if (until !== null) {
      query.set("until", until);
      query.set("policy", policy);
    }
    const path = `/api/rooms/${encodeURIComponent(roomId)}/export?${query}`;
    let result;
    try {
      result = await apiRequest(path, args);
    } catch (err) {
      const retry = err.retryAfter || 60;
      if (err.status !== 429 || retry > 60) throw err;
      await new Promise((resolve) => setTimeout(resolve, retry * 1000));
      if (!valid()) throw new Error("room changed");
      result = await apiRequest(path, args);
    }
    if (!valid()) throw new Error("room changed");
    if (result.chunk) chunks.push(result.chunk);
    if (!result.more) break;
    if (result.next <= since) throw new Error("export cursor did not advance");
    since = result.next;
    until = result.until;
    policy = result.policy;
  }
  const mime = { md: "text/markdown", txt: "text/plain", csv: "text/csv", json: "application/json" }[format];
  const parts = format === "json" ? ["[\n", ...chunks.flatMap((c, i) => i ? [",\n", c] : [c]), "\n]\n"] : chunks;
  downloadTextFile(`arsen-mailbox-${roomId}.${format}`, new Blob(parts, { type: mime + ";charset=utf-8" }));
}

async function openSpaceSettings(trigger) {
  const generation = state.sessionGen;
  const view = state.roomGen;
  const current = () => generation === state.sessionGen && view === state.roomGen &&
    state.route === "app";
  if (!current()) return;
  trigger.disabled = true;
  try {
    const overview = await apiRequest("/api/me", { spaceKey: getSpaceKey() });
    if (current()) state.meInfo = overview;
  } catch (err) {
    if (!current()) return;
    if (isAuthRefusal(err)) {
      handleDefinitiveAuthRefusal(err, false);
      return;
    }
    state.meInfo = null;
  } finally {
    trigger.disabled = false;
  }
  if (!current()) return;
  stopTimers();
  state.settingsOpen = true;
  state.mobilePane = "settings";
  renderApp();
}

/** v2.17.0: 이 화면에서 규정 정본을 고칠 수 있는가(주인 화면=주인, 참가자 화면=그 방의 방장). */
function canManagePolicyHere(isGuest) {
  if (!isGuest) return true;
  const meId = state.guestMeta.meId;
  if (!meId) return false;
  const chiefId = currentHierarchy()?.chief_participant_id ?? null;
  if (chiefId) return chiefId === meId;
  return currentParticipants().some((p) => p.is_owner && p.participant_id === meId);
}

function buildChatSettingsButton(isGuest, label = "채팅 설정", extraClass = "") {
  return el("button", { type: "button", className: `icon-btn${extraClass ? " " + extraClass : ""}`, "aria-label": label, title: label,
    onClick: (event) => {
      const trigger = event.currentTarget;
      const roomId = isGuest ? state.guestRoomId : state.currentRoomId;
      const session = state.sessionGen, view = state.roomGen;
      const valid = () => session === state.sessionGen && view === state.roomGen;
      const owner = isGuest ? null : currentParticipants().find((p) => p.is_owner);
      openChatSettings(sheets, {
        trigger,
        roomName: isGuest ? state.guestMeta.roomName : currentRoom()?.name,
        ownerName: owner?.name,
        hierarchy: currentHierarchy(),
        hierarchyMembers: currentParticipants().filter((p) => p.kind === "assistant" && !p.revoked && !p.is_owner),
        // v2.17.0: 방 규정 정본과 참가자별 확인 상태(방장·공간 주인만 저장).
        policy: state.roomPolicy,
        policyMembers: currentParticipants().filter((p) => !p.revoked),
        onSavePolicy: canManagePolicyHere(isGuest) ? async (payload) => {
          if (!valid()) throw new Error("room changed");
          const result = await apiRequest(
            isGuest ? `/r/${encodeURIComponent(roomId)}/policy` : `/api/rooms/${encodeURIComponent(roomId)}/policy`,
            { method: "PATCH", spaceKey: isGuest ? undefined : getSpaceKey(), participantKey: isGuest ? getRoomKey(roomId) : undefined, body: payload },
          );
          if (!valid()) return result;
          state.roomPolicy = result?.policy ?? null;
          state.policyError = "";
          syncDynamicConversationUI();
          await pollCurrentRoom(false, true);
          return result;
        } : null,
        // v1 2단계: 내 카드(참가자 본인만). 손님 화면에서 참가자 열쇠로 저장한다.
        myCard: state.myCard,
        onSaveMyCard: isGuest ? async (payload) => {
          if (!valid()) throw new Error("room changed");
          const result = await apiRequest(`/r/${encodeURIComponent(roomId)}/card`, {
            method: "POST", participantKey: getRoomKey(roomId), body: payload,
          });
          if (!valid()) return;
          state.myCard = result?.card ?? null;
        } : null,
        // 최고권한 방장·위계는 방장(공간 주인)만 고친다.
        onSaveHierarchy: isGuest ? null : async (payload) => {
          if (!valid()) throw new Error("room changed");
          const result = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/hierarchy`, {
            method: "PATCH", spaceKey: getSpaceKey(), body: payload,
          });
          if (!valid()) return;
          if (result?.hierarchy) state.roomHierarchy = result.hierarchy;
          syncDynamicConversationUI();
        },
        // Polling can replace the opener while the same room's sheet is still active.
        onOpenSpaceSettings: isGuest ? null : () => {
          if (valid()) openSpaceSettings(trigger);
        },
        onRename: owner ? async (name) => {
          if (!valid()) throw new Error("room changed");
          await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(owner.participant_id)}`,
            { method: "PATCH", spaceKey: getSpaceKey(), body: { name } });
          if (valid()) await pollCurrentRoom(false, true);
        } : null,
        onExport: roomId ? async (format) => {
          try { await exportCurrentRoom(format, roomId, isGuest, valid); }
          catch (err) {
            if (valid() && isAuthRefusal(err)) handleDefinitiveAuthRefusal(err, isGuest);
            throw err;
          }
        } : null,
      });
    },
  }, icon("settings"));
}

/* 카톡식 @ 자동완성: 문장 맨 앞이나 공백 뒤에서만 열리고, 목록 맨 위는 @all. */
function createMentionAutocomplete(textarea) {
  const popup = el("div", { className: "mention-pop", role: "listbox", "aria-label": "비서 멘션 자동완성", hidden: true });
  let items = [];
  let active = 0;
  let anchor = -1;
  let open = false;

  const replyModeNote = (p) => (p.reply_mode === "paused" ? " · 대기" : p.reply_mode === "mention_only" ? " · 멘션만" : "");

  function candidates(query) {
    const list = [
      { value: "@all ", label: "@all", detail: "AI 모두 호출", name: "all" },
      ...currentParticipants()
        .filter((p) => p.kind === "assistant" && !p.revoked)
        .map((p) => ({ value: `@${p.name} `, label: `@${p.name}`, detail: kindMeta(p).label + replyModeNote(p), name: p.name })),
    ];
    const q = query.normalize("NFC").toLowerCase();
    if (!q) return list;
    return list.filter((item) =>
      item.name.normalize("NFC").toLowerCase().includes(q) || item.label.toLowerCase().includes(q));
  }

  /** 커서 바로 앞이 '@질자'이고 그 앞이 문장 시작·공백·괄호·쉼표일 때만 멘션으로 본다. */
  function tokenAt() {
    const caret = textarea.selectionStart ?? 0;
    const match = /(^|[\s(,，])@([\p{L}\p{N}_-]*)$/u.exec(textarea.value.slice(0, caret));
    if (!match) return null;
    return { start: caret - match[2].length - 1, query: match[2] };
  }

  function close() {
    popup.hidden = true;
    open = false;
    items = [];
    anchor = -1;
  }

  function draw() {
    clearNode(popup);
    items.forEach((item, index) => {
      popup.appendChild(
        el(
          "button",
          {
            type: "button",
            className: "mention-item" + (index === active ? " is-active" : ""),
            role: "option",
            "aria-selected": String(index === active),
            // 터치에서도 입력창 포커스를 잃지 않게 pointerdown에서 바로 꽂는다.
            onPointerDown: (event) => {
              event.preventDefault();
              pick(index);
            },
          },
          el("span", { className: "mention-name", text: item.label }),
          el("span", { className: "mention-detail", text: item.detail }),
        ),
      );
    });
  }

  function sync() {
    const token = tokenAt();
    if (!token) return close();
    const next = candidates(token.query);
    if (!next.length) return close();
    const sameToken = open && anchor === token.start;
    items = next;
    anchor = token.start;
    active = sameToken ? Math.min(active, items.length - 1) : 0;
    open = true;
    draw();
    popup.hidden = false;
  }

  function pick(index) {
    const item = items[index];
    if (!item || anchor < 0) return;
    const caret = textarea.selectionStart ?? 0;
    const value = textarea.value;
    textarea.value = value.slice(0, anchor) + item.value + value.slice(caret);
    const next = anchor + item.value.length;
    textarea.focus();
    textarea.setSelectionRange(next, next);
    close();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** true를 돌려주면 이미 키를 처리한 것이므로 전송·개를 막는다. 한글 조합 중에는 건드리지 않는다. */
  function handleKeydown(event) {
    if (!open || event.isComposing || event.keyCode === 229) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      draw();
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      pick(active);
      return true;
    }
    if (event.key === "Escape") {
      close();
      return true;
    }
    return false;
  }

  return { popup, sync, close, handleKeydown };
}

const GUIDE_MAX_CHARS = 4000;

function buildComposer({ isGuest }) {
  const textarea = el("textarea", {
    id: "composer-textarea",
    className: "composer-input",
    rows: "1",
    maxlength: "2000",
    placeholder: "메시지 입력…",
    "aria-label": "메시지 입력",
    "aria-describedby": "composer-shortcut-hint",
  });

  const shortcutHint = el("p", {
    id: "composer-shortcut-hint",
    className: "composer-hint",
    text: "Enter 전송 · Shift+Enter 줄바꿈",
  });
  const feedback = el("p", { className: "composer-feedback", role: "alert", hidden: true });
  const sendBtn = el(
    "button",
    {
      type: "submit",
      className: "btn btn-primary",
      "aria-label": "보내기",
      disabled: true,
    },
    icon("send", "icon-sm"),
  );

  let sending = false, failed = false, handoffNote = false;
  let noticeOn = false;
  const session = state.sessionGen;
  const roomView = state.roomGen;
  const mentions = createMentionAutocomplete(textarea);
  const imagePicker = createImagePicker(textarea, {
    available: () => state.imageUploads,
    maxBytes: () => state.imageMaxBytes,
    maxEdge: () => state.imageMaxEdge,
    active: () => session === state.sessionGen && roomView === state.roomGen && textarea.isConnected,
    getDraft: () => state.imageDraft,
    setDraft: (value) => { state.imageDraft = value; },
    changed: () => syncInputState(),
  });
  composerPicker = { refresh: () => { imagePicker.refresh(); syncSendButton(); } };
  function syncSendButton() {
    const hasImage = state.imageUploads && Boolean(state.imageDraft);
    sendBtn.disabled = sending || imagePicker.working || (!textarea.value.trim() && !hasImage) ||
      Boolean(validateMessageInput(textarea.value));
  }
  function syncInputState() {
    const val = textarea.value;
    textarea.rows = 1;
    if (val) {
      const newlineRows = val.split("\n").length;
      const size = getComputedStyle(textarea);
      const padding = parseFloat(size.paddingTop) + parseFloat(size.paddingBottom);
      const wrapRows = Math.max(1, Math.round((textarea.scrollHeight - padding) / parseFloat(size.lineHeight)));
      textarea.rows = Math.min(6, Math.max(newlineRows, wrapRows));
    }
    const err = val.trim() ? validateMessageInput(val) : "";
    feedback.textContent = err;
    feedback.hidden = !err;
    syncSendButton();
  }

  textarea.addEventListener("input", () => {
    syncInputState();
    mentions.sync();
  });
  // @ 목록이 열려 있으면 방향키·Enter·Tab·Esc를 먼저 가져간다(한글 조합 중 Enter는 건드리지 않는다).
  textarea.addEventListener("keydown", (e) => {
    if (mentions.handleKeydown(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  });
  textarea.addEventListener("click", () => mentions.sync());
  textarea.addEventListener("blur", () => window.setTimeout(() => mentions.close(), 120));
  textarea.addEventListener("keydown", (e) => {
    const submit = shouldSubmitMessage(e);
    if (submit) {
      e.preventDefault();
      if (!sendBtn.disabled) form.requestSubmit();
    }
  });

  const relayBtn = !isGuest
    ? el(
        "button",
        {
          type: "button",
          className: "btn",
          id: "manual-relay-action",
          hidden: !currentParticipants().some((p) => canRelayFor(p)),
          title: "답 옮기기 (AI 대신 올림)",
          "aria-label": "AI 답 옮기기",
          onClick: (e) => triggerRelayForParticipant(null, e.currentTarget),
        },
        icon("relay", "icon-sm"),
      )
    : null;

  // 방장만: 이 글을 방 상단 고정 배너로 올리는 공지로 보낸다.
  const noticeBtn = !isGuest
    ? el(
        "button",
        {
          type: "button",
          className: "btn composer-notice-btn",
          id: "composer-notice-toggle",
          "aria-pressed": "false",
          title: "이 글을 공지로 보내면 방 상단에 고정됩니다",
          onClick: () => {
            noticeOn = !noticeOn;
            noticeBtn.classList.toggle("is-on", noticeOn);
            noticeBtn.setAttribute("aria-pressed", String(noticeOn));
            noticeBtn.textContent = noticeOn ? "📢 공지" : "공지";
          },
        },
        "공지",
      )
    : null;

  // 글 유형·긴급도: 보내는 글에 붙는 선택 표시. 비워 두면 예전과 똑같이 일반 글(chat·normal)로 나간다.
  const typeSelect = el(
    "select",
    {
      id: "composer-type",
      className: "select composer-type",
      "aria-label": "글 유형",
      title: "글 유형 — 일반이면 예전과 똑같이 보냅니다",
    },
    ...[["chat", "일반"], ["task", "작업"], ["ask", "질문"], ["handoff", "인계"], ["result", "결과"]]
      .map(([value, text]) => el("option", { value, text })),
  );
  let urgentOn = false;
  const urgentBtn = el(
    "button",
    {
      type: "button",
      className: "btn composer-urgent-btn",
      id: "composer-urgent-toggle",
      "aria-pressed": "false",
      title: "긴급은 1시간에 3회까지이며 넘으면 보통으로 보냅니다",
      onClick: () => {
        urgentOn = !urgentOn;
        urgentBtn.classList.toggle("is-on", urgentOn);
        urgentBtn.setAttribute("aria-pressed", String(urgentOn));
        urgentBtn.textContent = urgentOn ? "🚨 긴급" : "긴급";
      },
    },
    "긴급",
  );

  const form = el(
    "form",
    {
      className: "composer-wrap",
      onSubmit: async (e) => {
        e.preventDefault();
        if (sending || imagePicker.working) return;
        const raw = textarea.value;
        const err = validateMessageInput(raw);
        const image = state.imageDraft?.blob;
        if (err || (!raw.trim() && !image)) return;
        if (image && !state.imageUploads) {
          feedback.textContent = errorMessage({ code: "image_disabled" });
          feedback.hidden = false;
          return;
        }
        if (image && noticeOn) {
          feedback.textContent = "공지는 사진과 함께 보낼 수 없습니다.";
          feedback.hidden = false;
          return;
        }

        const roomId = isGuest ? state.guestRoomId : state.currentRoomId;
        if (!roomId) return;
        handoffNote = false;
        const generation = state.sessionGen;
        const view = state.roomGen;
        sending = true;
        failed = false;
        sendBtn.disabled = true;
        imagePicker.lock(true);
        const auth = isGuest ? { participantKey: getRoomKey(roomId) } : { spaceKey: getSpaceKey() };
        if (image) {
          feedback.textContent = "올리는 중…";
          feedback.hidden = false;
        }
        try {
          let stopped = false;
          let sent = null;
          if (image) await postImage(roomId, auth, image, raw.trim(), state.replyTo?.id);
          else {
            sent = await apiRequest(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
              method: "POST",
              ...auth,
              body: {
                text: raw.trim(),
                ...(state.replyTo ? { reply_to: state.replyTo.id } : {}),
                ...(noticeOn ? { notice: true } : {}),
                ...(typeSelect.value !== "chat" ? { type: typeSelect.value } : {}),
                ...(urgentOn ? { priority: "urgent" } : {}),
              },
            });
            stopped = Boolean(sent?.handoff_stopped);
          }
          if (generation !== state.sessionGen || view !== state.roomGen) return;
          imagePicker.clear();
          textarea.value = "";
          textarea.rows = 1;
          state.replyTo = null;
          syncReplyBar();
          if (noticeOn) {
            noticeOn = false;
            noticeBtn?.classList.remove("is-on");
            noticeBtn?.setAttribute("aria-pressed", "false");
            if (noticeBtn) noticeBtn.textContent = "공지";
          }
          // 긴급은 한 번 쓰고 풀린다(유형은 이어 쓰도록 그대로 둔다).
          if (urgentOn) {
            urgentOn = false;
            urgentBtn.classList.remove("is-on");
            urgentBtn.setAttribute("aria-pressed", "false");
            urgentBtn.textContent = "긴급";
          }
          syncInputState();
          const notes = [];
          if (stopped) notes.push("비서 간 연속 인계가 3회에 도달해 자동 멈춤 처리됐습니다. 계속하려면 사람이 직접 불러 주세요.");
          if (sent?.priority_downgraded) notes.push("긴급 표시가 1시간 한도(3회)를 넘어 보통 우선순위로 보냈습니다.");
          if (notes.length) {
            handoffNote = true;
            feedback.textContent = notes.join(" ");
            feedback.hidden = false;
          }
          await pollCurrentRoom(false);
        } catch (ex) {
          if (generation !== state.sessionGen || view !== state.roomGen) return;
          failed = true;
          if (isAuthRefusal(ex)) {
            handleDefinitiveAuthRefusal(ex, isGuest);
            return;
          }
          feedback.textContent = errorMessage(ex);
          feedback.hidden = false;
        } finally {
          sending = false;
          if (generation === state.sessionGen && view === state.roomGen) {
            imagePicker.lock(false);
            syncSendButton();
            if (!failed && !handoffNote) feedback.hidden = true;
          }
        }
      },
    },
    el("div", { id: "composer-reply-bar", className: "reply-bar", hidden: true }),
    imagePicker.bar,
    mentions.popup,
    el("div", { className: "composer-meta-row" }, typeSelect, urgentBtn),
    el("div", { className: "composer-row", role: "group", "aria-label": "메시지 작성" },
      ...imagePicker.buttons, noticeBtn, relayBtn, textarea, sendBtn),
    shortcutHint,
    imagePicker.status,
    feedback,
  );

  syncSendButton();

  // v2.20.0: 모바일에서는 입력 전에 상단 보조 옵션 줄([일반/긴급])을 접어 1줄만 보여 준다.
  // 입력창에 포커스가 있거나 내용이 있을 때만 펼치고, 비어 있는 채 포커스를 잃으면 다시 접는다.
  function syncComposerExpanded() {
    const active = document.activeElement;
    const expanded = textarea.value.trim().length > 0 ||
      active === textarea ||
      (active instanceof Node && form.contains(active));
    form.classList.toggle("is-expanded", expanded);
  }
  form.addEventListener("focusin", syncComposerExpanded);
  form.addEventListener("focusout", () => window.setTimeout(syncComposerExpanded, 120));
  textarea.addEventListener("input", syncComposerExpanded);
  syncComposerExpanded();

  return form;
}

/** 화면 8: 설정 패널 */
function buildSpacePolicy(me, statusNote, postsUsage) {
  const rooms = el("input", { id: "space-room-limit", type: "number", className: "input", min: 1, max: 30, value: me?.room_limit ?? 5, required: true });
  const people = el("input", { id: "space-participant-limit", type: "number", className: "input", min: 1, max: 50, value: me?.participant_limit ?? 8, required: true });
  const maxPosts = me?.limits?.max_messages_per_day ?? SPACE_LIMITS.messages_per_day;
  const posts = el("input", { id: "space-daily-post-limit", type: "number", className: "input", min: 1, max: maxPosts,
    value: me?.daily_post_limit ?? SPACE_LIMITS.messages_per_day, disabled: !me?.limits?.max_messages_per_day, required: true });
  const retention = el("select", { id: "space-retention", className: "select" },
    ...[["permanent", "영구 (자동 만료 없음)"], ["90", "90일"], ["30", "30일"], ["7", "7일"]]
      .map(([value, text]) => el("option", { value, text })));
  const daysValue = (days) => days === null ? "permanent" : String(days ?? 30);
  retention.value = daysValue(me?.retention_days);
  // 미응답 재알림·보조 호출 훅(선택). 저장된 주소는 가린 형태로만 보여 준다.
  const escalation = el("input", { id: "space-escalation", type: "url", className: "input", autocomplete: "off",
    placeholder: "https://example.com/mailbox-hook", value: "" });
  const save = el("button", { type: "submit", className: "btn" }, "공간 정책 저장");
  return el("section", { className: "settings-card" },
    el("h2", { text: "공간 상한과 보관 기간" }),
    el("form", { className: "field", onSubmit: async (e) => {
      e.preventDefault();
      const before = state.meInfo?.retention_days;
      const after = retention.value === "permanent" ? null : Number(retention.value);
      const shorter = (after ?? Infinity) < (before === null ? Infinity : before ?? 30);
      if (shorter && !window.confirm("새 보관 기간보다 오래된 글은 즉시 조회와 내보내기에서 제외되고 정리 작업에서 삭제됩니다. 단축할까요?")) return;
      const session = state.sessionGen;
      save.disabled = true;
      try {
        const updated = await apiRequest("/api/me", { method: "PATCH", spaceKey: getSpaceKey(), body: {
          room_limit: rooms.valueAsNumber, participant_limit: people.valueAsNumber, retention_days: after,
          ...(posts.disabled ? {} : { daily_post_limit: posts.valueAsNumber }),
          ...(shorter ? { confirm: "보관 기간 단축" } : {}),
          ...(escalation.value.trim() ? { escalation_url: escalation.value.trim() } : {}),
        } });
        if (session !== state.sessionGen) return;
        state.meInfo = { ...state.meInfo, ...updated, limits: { ...state.meInfo?.limits,
          rooms: updated.room_limit, participants: updated.participant_limit, retention_days: updated.retention_days,
          messages_per_day: updated.daily_post_limit ?? state.meInfo?.limits?.messages_per_day ?? SPACE_LIMITS.messages_per_day } };
        postsUsage.textContent = `${state.meInfo.usage?.messages_today ?? "—"} / ${state.meInfo.limits.messages_per_day}`;
        state.retentionDays = updated.retention_days;
        state.retentionRevision = updated.retention_revision;
        pruneExpiredMessagesNow();
        statusNote.textContent = "공간 정책을 저장했습니다.";
      } catch (err) {
        if (session !== state.sessionGen) return;
        if (isAuthRefusal(err)) handleDefinitiveAuthRefusal(err, false);
        else statusNote.textContent = errorMessage(err);
      } finally { save.disabled = false; }
    } },
      el("label", { for: "space-room-limit", text: "공간당 방 상한 (1–30)" }), rooms,
      el("label", { for: "space-participant-limit", text: "방당 인원 상한 (1–50)" }), people,
      el("label", { for: "space-daily-post-limit", text: `공간당 하루 글 상한 (1–${maxPosts})` }), posts,
      el("label", { for: "space-retention", text: "글 보관 기간" }), retention,
      el("label", { for: "space-escalation", text: "미응답 재알림 훅 (선택)" }), escalation,
      el("span", { className: "field-hint", text: me?.escalation_masked
        ? `현재 연결됨: ${me.escalation_masked}`
        : "답이 없는 호출이 30분 넘으면 명단을 이 주소로 한 번 더 보냅니다. 메일·문자로 바꿔 보내려면 Apps Script 같은 릴레이 주소를 넣으세요." }),
      me?.escalation_masked ? el("button", { type: "button", className: "btn", onClick: async () => {
        try {
          const result = await apiRequest("/api/me", { method: "PATCH", spaceKey: getSpaceKey(), body: { escalation_url: null } });
          state.meInfo = { ...state.meInfo, escalation_masked: result?.escalation_masked ?? null };
          escalation.value = "";
          statusNote.textContent = "미응답 재알림 훅을 지웠습니다.";
        } catch (err) {
          statusNote.textContent = errorMessage(err);
        }
      } }, "재알림 훅 지우기") : null,
      save,
      statusNote,
    ));
}

/* ----------------------------------------------------------------
   내 열쇠·초대코드 확인 (2026-12-16)
   - 새로 발급하지 않고, 지금 쓰는 열쇠 링크를 이 기기에 저장된 값에서 바로 보여 준다.
   - 초대 코드는 서버 목록(GET /api/invites)으로 확인한다. 봉인 사본이 남아 있는 코드만 원문이 보인다.
     (이 기능 전에 발급한 코드는 해시만 저장되어 원문 복원이 불가능하다.)
   ---------------------------------------------------------------- */
function inviteStatusText(entry) {
  if (entry?.active) return "사용 가능";
  if (Number(entry?.used) >= Number(entry?.max_uses)) return "사용됨";
  return "만료됨";
}

function buildInviteCodeViewer(statusNote) {
  const spaceKey = getSpaceKey();
  const link = spaceKey ? `${window.location.origin}/app#k=${encodeURIComponent(spaceKey)}` : "";
  const keySlot = el("div", { className: "doc-list" });
  const listSlot = el("div", { className: "doc-list" });
  const listStatus = el("p", { className: "field-hint", role: "status", "aria-live": "polite" });

  const showKeyBtn = el(
    "button",
    {
      type: "button",
      className: "btn",
      onClick: async () => {
        if (!link) {
          listStatus.textContent = "이 기기에 저장된 열쇠가 없습니다. 열쇠 링크로 다시 들어오면 이 화면에서 확인할 수 있습니다.";
          return;
        }
        keySlot.replaceChildren(
          el("div", { className: "key-box", text: link }),
          el(
            "button",
            {
              type: "button",
              className: "btn",
              onClick: async () => {
                await navigator.clipboard?.writeText(link).catch(() => {});
                statusNote.textContent = "내 열쇠 링크를 복사했습니다.";
              },
            },
            icon("copy", "icon-sm"),
            "내 열쇠 링크 복사",
          ),
        );
      },
    },
    "이 기기에 저장된 내 열쇠 링크 보기",
  );

  const checkBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn-primary",
      onClick: async () => {
        checkBtn.disabled = true;
        listStatus.textContent = "초대 코드를 확인하는 중…";
        try {
          const res = await apiRequest("/api/invites", { spaceKey: getSpaceKey() });
          const codes = Array.isArray(res?.codes) ? res.codes : [];
          if (!codes.length) {
            listSlot.replaceChildren();
            listStatus.textContent = "아직 발급한 초대 코드가 없습니다. 아래 '초대 코드 발급'으로 만들 수 있습니다.";
            return;
          }
          listSlot.replaceChildren(
            ...codes.map((entry) => {
              const when = `만든 때 ${formatDateLabel(entry.created_at)} ${formatTime(entry.created_at)}`;
              const validity = entry.active
                ? ` · ${formatDateLabel(entry.expires_at)} ${formatTime(entry.expires_at)}까지`
                : "";
              const row = el(
                "div",
                { className: "field" },
                el("strong", { text: inviteStatusText(entry) }),
                el("span", { className: "field-hint", text: ` · ${when}${validity} · ${entry.used}/${entry.max_uses}회 사용` }),
              );
              if (typeof entry.code === "string" && entry.code) {
                row.append(
                  el("div", { className: "key-box", text: entry.code }),
                  el(
                    "button",
                    {
                      type: "button",
                      className: "btn",
                      onClick: async () => {
                        await navigator.clipboard?.writeText(entry.code).catch(() => {});
                        statusNote.textContent = "초대 코드를 복사했습니다.";
                      },
                    },
                    icon("copy", "icon-sm"),
                    "코드 복사",
                  ),
                );
              } else {
                row.append(el("p", {
                  className: "field-hint",
                  text: "보안을 위해 원문은 저장하지 않고 해시만 남긴 예전 코드라 다시 볼 수 없습니다. 새로 발급한 코드부터는 이 화면에서 계속 확인할 수 있습니다.",
                }));
              }
              return row;
            }),
          );
          listStatus.textContent = res?.recoverable === false
            ? "예전 코드는 원문이 남아 있지 않습니다. 새로 발급한 코드는 여기서 다시 볼 수 있습니다."
            : "최근 초대 코드입니다. 24시간 안에 한 번만 쓸 수 있습니다.";
        } catch (err) {
          listStatus.textContent = err?.code === "forbidden" || err?.status === 403
            ? "이 공간에서는 초대 코드를 확인할 수 없습니다."
            : "초대 코드를 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.";
        } finally {
          checkBtn.disabled = false;
        }
      },
    },
    "내 초대코드 확인",
  );

  return el(
    "section",
    { className: "settings-card" },
    el("h2", { text: "내 열쇠·초대코드 확인" }),
    el("p", {
      className: "field-hint",
      text: "새로 발급하지 않고 지금 쓰는 열쇠와 초대 코드를 확인합니다. 이 화면은 공간 열쇠를 가진 본인만 볼 수 있습니다.",
    }),
    el("div", { className: "action-row" }, showKeyBtn, checkBtn),
    keySlot,
    listSlot,
    listStatus,
  );
}

function buildSettingsPane() {
  const me = state.meInfo;
  const limits = me?.limits || SPACE_LIMITS;
  const usage = me?.usage ?? {};
  const capacity = usage.service_capacity;
  const postsUsage = el("div", { id: "settings-messages-today", className: "usage-stat-val",
    text: `${usage.messages_today ?? "—"} / ${limits.messages_per_day}` });
  const capacityLabels = { normal: "정상", read_only: "쓰기 제한", slow_reads: "빈 조회 간격 연장", closed: "오늘 마감" };

  const statusNote = el("p", { className: "field-hint", role: "status", "aria-live": "polite" });
  const onceResultSlot = el("div", { className: "doc-list" });

  const rememberToggle = el("input", { type: "checkbox", checked: isSpaceRemembered() });
  rememberToggle.addEventListener("change", () => {
    setSpaceRemember(rememberToggle.checked);
    statusNote.textContent = rememberToggle.checked
      ? "이 기기 브라우저에 공간 열쇠를 저장했습니다."
      : "이 기기의 저장된 열쇠를 비웠습니다(현재 탭을 닫으면 다시 링크로 열어야 합니다).";
  });

  // 공간 키 재발급 (보안 수칙 2: 세대 증가 후 열쇠 교체)
  const rotateBtn = makeTwoStepButton(
    "공간 키 재발급",
    "한 번 더 누르면 이전 공간 열쇠 즉시 무효화 및 재발급",
    "btn",
    async () => {
      bumpSessionGen();
      const generation = state.sessionGen;
      try {
        const res = await apiRequest("/api/me/rotate", {
          method: "POST",
          spaceKey: getSpaceKey(),
          body: {},
        });
        if (generation === state.sessionGen && res?.key) {
          setSpaceKey(res.key);
          const nextLink = `${window.location.origin}/app#k=${encodeURIComponent(res.key)}`;
          onceResultSlot.replaceChildren(
            el(
              "div",
              { className: "banner banner-warn" },
              el("span", { text: SPACE_KEY_ONCE_NOTICE }),
            ),
            el("div", { className: "key-box", text: nextLink }),
            el(
              "button",
              {
                type: "button",
                className: "btn btn-primary",
                onClick: async () => {
                  await navigator.clipboard.writeText(nextLink).catch(() => {});
                  statusNote.textContent = "새 공간 열쇠 링크를 복사했습니다.";
                },
              },
              icon("copy", "icon-sm"),
              "새 열쇠 링크 복사",
            ),
          );
        }
      } catch (err) {
        if (generation !== state.sessionGen) return;
        if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, false);
        statusNote.textContent = errorMessage(err);
      }
    },
  );

  // 복구 코드 다시 만들기
  const regenRecoveryBtn = makeTwoStepButton(
    "복구 코드 다시 만들기",
    "한 번 더 누르면 기존 복구 코드 무효화 및 10개 재발급",
    "btn",
    async () => {
      const generation = state.sessionGen;
      try {
        const res = await apiRequest("/api/me/recovery-codes", {
          method: "POST",
          spaceKey: getSpaceKey(),
          body: {},
        });
        if (generation !== state.sessionGen) return;
        const codes = Array.isArray(res?.recovery_codes) ? res.recovery_codes : [];
        if (codes.length) {
          onceResultSlot.replaceChildren(
            el("p", { className: "field-label", text: "새 복구 코드 10개 (1회 표시)" }),
            el(
              "ol",
              { className: "recovery-grid" },
              ...codes.map((c, i) =>
                el(
                  "li",
                  { className: "recovery-item" },
                  el("span", { className: "recovery-num", text: `${i + 1}.` }),
                  el("span", { text: c }),
                ),
              ),
            ),
            el(
              "div",
              { className: "action-row" },
              el(
                "button",
                {
                  type: "button",
                  className: "btn",
                  onClick: async () => {
                    await navigator.clipboard.writeText(codes.join("\n")).catch(() => {});
                    statusNote.textContent = "새 복구 코드를 복사했습니다.";
                  },
                },
                icon("copy", "icon-sm"),
                "복구 코드 복사",
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "btn",
                  onClick: () =>
                    downloadTextFile("arsen-mailbox-recovery-codes.txt", codes.join("\n") + "\n"),
                },
                icon("download", "icon-sm"),
                "txt 저장",
              ),
            ),
          );
        }
      } catch (err) {
        if (generation !== state.sessionGen) return;
        if (isAuthRefusal(err)) return handleDefinitiveAuthRefusal(err, false);
        statusNote.textContent = errorMessage(err);
      }
    },
  );

  // 공간 삭제 확인 입력
  const deleteConfirmInput = el("input", {
    id: "space-delete-confirm",
    className: "input",
    type: "text",
    autocomplete: "off",
    placeholder: "삭제하려면 '삭제' 두 글자를 입력하세요",
  });
  const deleteBtn = el(
    "button",
    { type: "submit", className: "btn btn-danger", disabled: true },
    icon("trash", "icon-sm"),
    "공간 영구 삭제",
  );
  deleteConfirmInput.addEventListener("input", () => {
    deleteBtn.disabled = deleteConfirmInput.value.trim() !== "삭제";
  });

  const deleteForm = el(
    "form",
    {
      className: "doc-list",
      onSubmit: async (e) => {
        e.preventDefault();
        if (deleteConfirmInput.value.trim() !== "삭제") return;
        const generation = state.sessionGen;
        deleteBtn.disabled = true;
        try {
          await apiRequest("/api/me", {
            method: "DELETE",
            spaceKey: getSpaceKey(),
            body: { confirm: "삭제" },
          });
          if (generation === state.sessionGen) closeSpace();
        } catch (err) {
          if (generation !== state.sessionGen) return;
          statusNote.textContent = errorMessage(err);
          deleteBtn.disabled = false;
        }
      },
    },
    el(
      "div",
      { className: "field" },
      el("label", {
        className: "field-label",
        for: "space-delete-confirm",
        text: "공간 삭제 확인 ('삭제' 입력)",
      }),
      deleteConfirmInput,
      el("span", {
        className: "field-hint",
        text: "삭제하면 모든 방과 참가자 열쇠가 즉시 폐기되며 되돌릴 수 없어요.",
      }),
    ),
    deleteBtn,
  );

  return el(
    "section",
    { className: "settings-pane", "aria-labelledby": "settings-heading" },
    el(
      "header",
      { className: "pane-topbar" },
      el(
        "div",
        { className: "chat-header-left" },
        el(
          "button",
          {
            type: "button",
            className: "btn btn-ghost",
            onClick: () => {
              state.settingsOpen = false;
              state.mobilePane = state.currentRoomId ? "chat" : "rooms";
              renderApp();
              if (state.currentRoomId) pollCurrentRoom(false);
            },
          },
          icon("arrowLeft", "icon-sm"),
          "돌아가기",
        ),
        el("h1", { id: "settings-heading", className: "pane-title", text: "설정" }),
      ),
    ),
    el(
      "div",
      { className: "settings-scroll" },
      el(
        "section",
        { className: "settings-card" },
        el("h2", { text: "화면 테마" }),
        buildThemeSelector("테마 선택"),
      ),
      el(
        "section",
        { className: "settings-card" },
        el("h2", { text: "사용량과 한도" }),
        el(
          "div",
          { className: "usage-grid" },
          el(
            "div",
            { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "만든 방" }),
            el("div", { className: "usage-stat-val", text: `${usage.rooms ?? state.rooms.length} / ${limits.rooms}` }),
          ),
          el(
            "div",
            { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "오늘 보낸 글" }),
            postsUsage,
          ),
          el(
            "div",
            { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "방당 참가자 한도" }),
            el("div", { className: "usage-stat-val", text: `최대 ${limits.participants}명` }),
          ),
          el(
            "div",
            { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "대화 보관" }),
            el("div", { className: "usage-stat-val", text: limits.retention_days === null ? "영구" : `${limits.retention_days}일` }),
          ),
          Number.isFinite(usage?.image_storage_bytes) ? el("div", { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "이미지 저장량" }),
            el("div", { className: "usage-stat-val", text: `${formatImageBytes(usage.image_storage_bytes)} / ${formatImageBytes(limits.image_storage_bytes)}` }),
            el("div", { className: "usage-stat-label", text: `오늘 ${usage.images_today} / ${limits.images_per_day}장 · 한 장 ${formatImageBytes(limits.image_max_bytes)}까지` }),
          ) : null,
          capacity ? el("div", { className: "usage-stat" },
            el("div", { className: "usage-stat-label", text: "오늘 우편함 서비스 사용량 (추정)" }),
            el("div", { className: "usage-stat-val", text: `${capacity.percent}% · ${capacityLabels[capacity.stage] ?? "상태 확인 중"}` }),
          ) : null,
        ),
      ),
      buildSpacePolicy(me, el("p", { className: "field-hint", role: "status", "aria-live": "polite" }), postsUsage),
      el(
        "section",
        { className: "settings-card" },
        el("h2", { text: "열쇠와 복구 관리" }),
        el(
          "label",
          { className: "check-row" },
          rememberToggle,
          el("span", { text: "이 기기에 공간 열쇠 기억하기" }),
        ),
        el(
          "div",
          { className: "action-row" },
          rotateBtn,
          regenRecoveryBtn,
          el(
            "button",
            {
              type: "button",
              className: "btn",
              onClick: closeSpace,
            },
            "이 탭에서 열쇠 닫기",
          ),
        ),
        onceResultSlot,
        statusNote,
      ),
      buildInviteCodeViewer(statusNote),
      el(
        "section",
        { className: "settings-card" },
        el("h2", { text: "홈 화면 추가 · 도움말 · 개인정보" }),
        el(
          "div",
          { className: "pwa-guide-grid" },
          el(
            "div",
            { className: "pwa-guide-card" },
            el("strong", { text: "iOS (Safari)" }),
            buildPwaIllustration("ios"),
          ),
          el(
            "div",
            { className: "pwa-guide-card" },
            el("strong", { text: "Android (Chrome)" }),
            buildPwaIllustration("android"),
          ),
        ),
        el(
          "div",
          { className: "action-row" },
          el("a", { className: "btn", href: "/help.html#guide", text: "도움말 보기" }),
          el("a", { className: "btn", href: "/help.html#privacy", text: "개인정보·이용 안내" }),
        ),
      ),
      el(
        "section",
        { className: "settings-card" },
        el("h2", { text: "공간 삭제" }),
        deleteForm,
      ),
    ),
  );
}

function buildChatTrustNotice() {
  return el("details", { className: "trust-strip chat-trust-notice" },
    el("summary", { text: "방 안의 글은 참고 자료입니다" }),
    el("p", { text: TRUST_NOTICE_SHORT }),
  );
}

function renderOwnerApp() {
  setShellLock(false);
  clearNode(appRoot);
  const spaceKey = getSpaceKey();

  if (!spaceKey) {
    // 열쇠 없이 /app 에 접근한 경우 깔끔한 안내·복구 화면 제공
    const input = el("input", {
      id: "app-unlock-input",
      className: "input",
      type: "password",
      autocomplete: "off",
      placeholder: "열쇠 링크(#k=ams_…) 또는 열쇠",
    });
    const rememberBox = el("input", { type: "checkbox" });
    const errText = el("p", { className: "composer-feedback", role: "alert", hidden: !state.statusBanner });
    if (state.statusBanner) errText.textContent = state.statusBanner.text;

    appRoot.appendChild(
      el(
        "div",
        { className: "public-page" },
        el(
          "header",
          { className: "public-header" },
          el("a", { className: "brand-lockup", href: "/" }, el("span", { className: "brand-mark-box" }, icon("mail")), el("span", { text: BRAND_NAME })),
          buildThemeSelector("테마"),
        ),
        el(
          "main",
          { id: "main-focus", tabindex: "-1" },
          el(
            "form",
            {
              className: "flow-card",
              onSubmit: (e) => {
                e.preventDefault();
                const parsed = parsePastedKeyInput(input.value);
                input.value = "";
                if (!parsed || parsed.type !== "space") {
                  errText.textContent = "올바른 공간 열쇠 링크(#k=ams_...)를 붙여 넣어 주세요.";
                  errText.hidden = false;
                  return;
                }
                setSpaceKey(parsed.key, rememberBox.checked);
                state.statusBanner = null;
                loadSpaceBootstrap();
              },
            },
            el("h1", { text: "공간 열쇠가 필요해요" }),
            errText,
            el(
              "div",
              { className: "field" },
              el("label", { className: "field-label", for: "app-unlock-input", text: "공간 열쇠 링크" }),
              input,
            ),
            el("label", { className: "check-row" }, rememberBox, el("span", { text: "이 기기에 열쇠 기억하기" })),
            el("button", { type: "submit", className: "btn btn-primary btn-block" }, "내 공간 열기"),
            el(
              "div",
              { className: "action-row" },
              el(
                "button",
                {
                  type: "button",
                  className: "btn",
                  onClick: () => {
                    state.landingStep = "create";
                    navigateTo("/");
                  },
                },
                "새 공간 만들기",
              ),
              el(
                "button",
                {
                  type: "button",
                  className: "btn",
                  onClick: () => {
                    state.landingStep = "recover";
                    navigateTo("/");
                  },
                },
                "복구 코드 사용",
              ),
            ),
          ),
        ),
      ),
    );
    return;
  }

  const shellClasses = ["app-shell"];
  if (state.rightPanelCollapsed) shellClasses.push("is-panel-collapsed");
  if (state.settingsOpen) shellClasses.push("is-settings-open");

  const shell = el("div", {
    className: shellClasses.join(" "),
    dataset: { mobilePane: state.settingsOpen ? "settings" : state.mobilePane },
  });

  // 1) 좌측 방 목록 (화면 4)
  const roomsListBox = el("div", { id: "rooms-list-box", className: "rooms-list" });
  renderRoomListItems(roomsListBox);

  const roomsPane = el(
    "aside",
    { className: "rooms-pane", "aria-label": "방 목록" },
    el(
      "div",
      { className: "pane-topbar" },
      el("span", { className: "pane-title", text: BRAND_NAME }),
      el(
        "button",
        {
          type: "button",
          className: "icon-btn",
          "aria-label": "비서실 대시보드 열기",
          title: "비서실 대시보드",
          onClick: openDashboard,
        },
        el("span", { className: "dash-entry-emoji", text: "📊" }),
      ),
      buildChatSettingsButton(false, "설정 열기"),
    ),
    el(
      "div",
      { className: "rooms-toolbar" },
      el(
        "button",
        {
          type: "button",
          className: "btn btn-primary btn-block",
          onClick: (e) => triggerRoomCreate(e.currentTarget),
        },
        icon("plus", "icon-sm"),
        "새 방",
      ),
      el(
        "button",
        {
          type: "button",
          className: "btn btn-block",
          "aria-label": "비서실 대시보드 열기",
          onClick: openDashboard,
        },
        el("span", { className: "dash-entry-emoji", text: "📊" }),
        "대시보드",
      ),
    ),
    roomsListBox,
  );

  shell.appendChild(roomsPane);

  if (state.settingsOpen) {
    shell.appendChild(buildSettingsPane());
    appRoot.appendChild(shell);
    setShellLock(true);
    return;
  }

  // 2) 중앙 방 대화 (화면 5)
  const room = currentRoom();
  const statusSlot = el("div", { id: "chat-status-slot", className: "status-slot" });
  renderStatusSlot(statusSlot);

  const msgScrollBox = el("div", {
    id: "messages-scroll-box",
    className: "messages-scroll",
    role: "log",
    tabindex: "0",
    "aria-live": "polite",
    "aria-label": "방 대화 목록",
  });
  renderMessagesTimeline(msgScrollBox);
  observeHistoryScroll(msgScrollBox);

  const chatPane = el(
    "main",
    { id: "main-focus", tabindex: "-1", className: "chat-pane" },
    el(
      "header",
      { className: "pane-topbar" },
      el(
        "div",
        { className: "chat-header-left" },
        el(
          "button",
          {
            type: "button",
            className: "icon-btn mobile-only",
            "aria-label": "방 목록으로",
            onClick: () => {
              state.mobilePane = "rooms";
              state.mobileFocus = false;
              state.mobileSearchOpen = false;
              renderApp();
            },
          },
          icon("arrowLeft"),
        ),
        el("h1", { className: "pane-title", text: room ? room.name : "방을 선택하세요" }),
        room
          ? el(
              "button",
              {
                type: "button",
                className: "icon-btn",
                "aria-label": "방 이름 변경 및 삭제",
                title: "방 설정",
                onClick: (e) =>
                  openRoomManageSheet(sheets, {
                    room,
                    trigger: e.currentTarget,
                    onRenameRoom: async (rid, nextName) => {
                      const generation = state.sessionGen;
                      await apiRequest(`/api/rooms/${encodeURIComponent(rid)}`, {
                        method: "PATCH",
                        spaceKey: getSpaceKey(),
                        body: { name: nextName },
                      });
                      if (generation === state.sessionGen) await loadSpaceBootstrap();
                    },
                    // 공개 신호 주소: 열쇠 없는 공개 주소의 상태 확인·발급/교체(공간 열쇠로만).
                    loadSignal: (rid) =>
                      apiRequest(`/api/rooms/${encodeURIComponent(rid)}/signal`, { spaceKey: getSpaceKey() }),
                    rotateSignal: (rid) =>
                      apiRequest(`/api/rooms/${encodeURIComponent(rid)}/signal/rotate`, {
                        method: "POST",
                        spaceKey: getSpaceKey(),
                      }),
                    onDeleteRoom: async (rid) => {
                      const generation = state.sessionGen;
                      bumpRoomGen();
                      const result = await apiRequest(`/api/rooms/${encodeURIComponent(rid)}`, {
                        method: "DELETE",
                        spaceKey: getSpaceKey(),
                      });
                      if (generation !== state.sessionGen) return;
                      state.participantsByRoom.delete(rid);
                      resetRoomView("");
                      window.history.replaceState(null, "", "/app");
                      state.mobilePane = "rooms";
                      await loadSpaceBootstrap();
                      if (result.cleanup_pending && generation === state.sessionGen) {
                        state.statusBanner = { kind: "accent", text: "방을 닫았습니다. 기록과 이미지는 정기 작업에서 나누어 지웁니다." };
                        renderApp();
                      }
                    },
                  }),
              },
              icon("edit", "icon-sm"),
            )
          : null,
      ),
      room
        ? el(
            "div",
            { className: "chat-header-right" },
            // 데스크톱에서는 좌측 상단의 같은 설정 버튼이 있으므로 모바일에서만 둔다.
            buildChatSettingsButton(false, "채팅 설정", "mobile-only"),
            el(
              "button",
              {
                type: "button",
                // 좁은 폰에서는 방 이름 자리를 지키려고 감춘다(방 목록 화면의 '대시보드' 버튼으로 연다).
                className: "icon-btn mobile-only mobile-header-secondary",
                "aria-label": "비서실 대시보드 열기",
                title: "비서실 대시보드",
                onClick: openDashboard,
              },
              el("span", { className: "dash-entry-emoji", text: "📊" }),
            ),
            el(
              "button",
              {
                type: "button",
                className: "btn mobile-only",
                "aria-label": "참가자 시트 열기",
                onClick: async (e) => {
                  const trigger = e.currentTarget;
                  const generation = state.roomGen;
                  try {
                    const { participants } = await apiRequest(`/api/rooms/${encodeURIComponent(room.room_id)}/participants`, {
                      spaceKey: getSpaceKey(),
                    });
                    if (generation === state.roomGen && Array.isArray(participants)) {
                      storeRoster(room.room_id, participants);
                      await loadRosterAvatars(room.room_id, participants, getSpaceKey());
                    }
                  } catch (err) {
                    if (generation === state.roomGen && isAuthRefusal(err)) {
                      handleDefinitiveAuthRefusal(err, false);
                      return;
                    }
                  }
                  if (generation !== state.roomGen || !trigger.isConnected) return;
                  openMobileMembersSheet(sheets, {
                    roomName: room.name,
                    participants: currentParticipants().map(profileWithAvatar),
                    trigger,
                    onPickParticipant: (p, trig) => triggerParticipantDetail(p, trig),
                    onOpenAdd: (trig) => triggerAddParticipant(trig),
                  });
                },
              },
              icon("users", "icon-sm"),
              el("span", { className: "btn-label", text: "참가자" }),
            ),
            buildMobileSearchToggle(),
            buildMobileFocusToggle(),
            el(
              "button",
              {
                type: "button",
                className: "icon-btn desktop-only",
                "aria-label": state.rightPanelCollapsed ? "참가자 패널 펼치기" : "참가자 패널 접기",
                title: state.rightPanelCollapsed ? "참가자 패널 펼치기" : "참가자 패널 접기",
                onClick: () => {
                  state.rightPanelCollapsed = !state.rightPanelCollapsed;
                  renderApp();
                },
              },
              icon("panel"),
            ),
          )
        : null,
    ),
    room ? buildMobileBannerToggle() : null,
    room ? buildChatTrustNotice() : null,
    el("div", { id: "policy-strip-slot", className: "policy-slot" }),
    el("div", { id: "hierarchy-strip-slot", className: "hierarchy-slot" }),
    el("div", { id: "room-board-slot", className: "guide-slot" }),
    el("div", { id: "room-tasks-slot", className: "guide-slot" }),
    el("div", { id: "room-guide-slot", className: "guide-slot" }),
    el("div", { id: "pinned-notice-slot", className: "pinned-slot" }),
    statusSlot,
    room ? buildRoomFilterBar() : null,
    msgScrollBox,
    room ? buildComposer({ isGuest: false }) : null,
    room ? buildMobileFocusExit() : null,
  );
  shell.appendChild(chatPane);

  // 3) 우측 참가자 패널 (데스크톱 320px, 접힘 가능)
  if (!state.rightPanelCollapsed) {
    const membersBox = el("div", { id: "desktop-members-box", className: "members-body" });
    renderDesktopMembersList(membersBox);

    const membersPane = el(
      "aside",
      { className: "members-pane desktop-only", "aria-label": "참가자 패널" },
      el(
        "div",
        { className: "pane-topbar members-topbar" },
        el("h2", { className: "pane-title", text: "참가자" }),
        room
          ? el(
              "button",
              {
                type: "button",
                className: "btn btn-nowrap",
                "aria-label": "참가자 넣기",
                onClick: (e) => triggerAddParticipant(e.currentTarget),
              },
              icon("plus", "icon-sm"),
              "넣기",
            )
          : null,
      ),
      el(
        "div",
        { className: "members-toolbar" },
        el("select", { className: "select", "aria-label": "참가자 역할 필터",
          onChange: (e) => {
            state.memberFilter = e.target.value;
            renderDesktopMembersList(membersBox);
          },
        }, ...PARTICIPANT_FILTERS.map(([value, text]) => {
          const option = el("option", { value, text });
          option.selected = state.memberFilter === value;
          return option;
        })),
      ),
      membersBox,
    );
    shell.appendChild(membersPane);
  }

  appRoot.appendChild(shell);
  setShellLock(true);
  renderChatBanners();
  syncReplyBar();
}

/* =========================================================================
   화면 9: 초대받은 사람 화면 (/r/{room}/#k=)
   ========================================================================= */
function renderGuestRoomApp() {
  setShellLock(false);
  clearNode(appRoot);
  const roomId = state.guestRoomId;
  const pKey = getRoomKey(roomId);

  if (!pKey) {
    const input = el("input", {
      id: "guest-key-input",
      className: "input",
      type: "password",
      autocomplete: "off",
      placeholder: "초대 링크(#k=amk_...) 또는 참가자 열쇠 입력",
    });
    const rememberBox = el("input", { type: "checkbox" });
    const errLine = el("p", { className: "composer-feedback", role: "alert", hidden: !state.statusBanner });
    if (state.statusBanner) errLine.textContent = state.statusBanner.text;

    appRoot.appendChild(
      el(
        "div",
        { className: "public-page" },
        el(
          "header",
          { className: "public-header" },
          el("a", { className: "brand-lockup", href: "/" }, el("span", { className: "brand-mark-box" }, icon("mail")), el("span", { text: BRAND_NAME })),
          buildThemeSelector("테마"),
        ),
        el(
          "main",
          { id: "main-focus", tabindex: "-1" },
          el(
            "form",
            {
              className: "flow-card",
              onSubmit: (e) => {
                e.preventDefault();
                const parsed = parsePastedKeyInput(input.value);
                input.value = "";
                if (!parsed || parsed.type !== "participant") {
                  errLine.textContent = "초대받은 전체 링크(#k=amk_...)를 붙여 넣어 주세요.";
                  errLine.hidden = false;
                  return;
                }
                setRoomKey(roomId, parsed.key, rememberBox.checked);
                state.statusBanner = null;
                renderGuestRoomApp();
                pollCurrentRoom(true);
              },
            },
            el("h1", { text: "초대 열쇠 링크가 필요해요" }),
            errLine,
            el(
              "div",
              { className: "field" },
              el("label", { className: "field-label", for: "guest-key-input", text: "초대 링크" }),
              input,
            ),
            el("label", { className: "check-row" }, rememberBox, el("span", { text: "이 기기에 이 방 열쇠 기억하기" })),
            el("button", { type: "submit", className: "btn btn-primary btn-block" }, "방 들어가기"),
          ),
        ),
      ),
    );
    return;
  }

  // 접을 수 있는 상단 열쇠 주의 안내 (3.2 #9 정본 문구)
  const keyNoticeBar = state.guestNoticeCollapsed
    ? el(
        "div",
        { className: "trust-strip" },
        el("span", { text: "열쇠 보안 안내 접힘" }),
        el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            onClick: () => {
              state.guestNoticeCollapsed = false;
              renderGuestRoomApp();
            },
          },
          icon("chevronDown", "icon-sm"),
          "안내 펼치기",
        ),
      )
    : el(
        "div",
        { className: "guest-key-notice" },
        el("span", { text: "이 링크가 열쇠예요. 다른 사람에게 보내지 마세요" }),
        el(
          "button",
          {
            type: "button",
            className: "mini-action-btn",
            onClick: () => {
              state.guestNoticeCollapsed = true;
              renderGuestRoomApp();
            },
          },
          icon("chevronUp", "icon-sm"),
          "접기",
        ),
      );

  const rememberGuest = el("input", {
    type: "checkbox",
    checked: isRoomRemembered(roomId),
    "aria-label": "이 기기 기억",
  });
  rememberGuest.addEventListener("change", () => {
    setRoomRemember(roomId, rememberGuest.checked);
  });

  const statusSlot = el("div", { id: "chat-status-slot", className: "status-slot" });
  renderStatusSlot(statusSlot);

  const msgScrollBox = el("div", {
    id: "messages-scroll-box",
    className: "messages-scroll",
    role: "log",
    tabindex: "0",
    "aria-live": "polite",
    "aria-label": "초대된 방 대화",
  });
  renderMessagesTimeline(msgScrollBox);
  observeHistoryScroll(msgScrollBox);

  const shell = el(
    "div",
    { className: "guest-shell" },
    keyNoticeBar,
    el(
      "header",
      { className: "pane-topbar" },
      el(
        "div",
        { className: "chat-header-left" },
        el(
          "div",
          { className: "title-stack" },
          el("h1", {
            id: "guest-room-heading",
            className: "pane-title",
            text: state.guestMeta.roomName || "초대받은 방",
          }),
          el("span", {
            id: "guest-room-identity",
            className: "title-sub",
            hidden: !state.guestMeta.meName,
            text: state.guestMeta.meName ? `참가자: ${state.guestMeta.meName}` : "",
          }),
        ),
      ),
      el(
        "div",
        { className: "chat-header-right" },
        buildMobileSearchToggle(),
        buildMobileFocusToggle(),
        el("button", { type: "button", className: "icon-btn", "aria-label": "참가자 시트 열기",
          onClick: async (e) => {
            const trigger = e.currentTarget;
            const view = state.roomGen;
            await loadRosterAvatars(roomId, currentParticipants(), null, pKey);
            if (view !== state.roomGen || !trigger.isConnected) return;
            openMobileMembersSheet(sheets, {
              roomName: state.guestMeta.roomName || "초대받은 방",
              participants: currentParticipants().map(profileWithAvatar),
              trigger,
            });
          },
        }, icon("users")),
        buildChatSettingsButton(true),
        el(
          "label",
          { className: "check-row", title: "이 기기 기억" },
          rememberGuest,
          el("span", { text: "기기 기억" }),
        ),
        el("a", { className: "link-nav", href: "/help.html", text: "안내" }),
      ),
    ),
    buildMobileBannerToggle(),
    buildChatTrustNotice(),
    el("div", { id: "policy-strip-slot", className: "policy-slot" }),
    el("div", { id: "hierarchy-strip-slot", className: "hierarchy-slot" }),
    el("div", { id: "room-board-slot", className: "guide-slot" }),
    el("div", { id: "room-tasks-slot", className: "guide-slot" }),
    el("div", { id: "room-guide-slot", className: "guide-slot" }),
    el("div", { id: "pinned-notice-slot", className: "pinned-slot" }),
    statusSlot,
    buildRoomFilterBar(),
    el("main", { id: "main-focus", tabindex: "-1", className: "chat-pane" }, msgScrollBox),
    buildComposer({ isGuest: true }),
    buildMobileFocusExit(),
  );

  appRoot.appendChild(shell);
  setShellLock(true);
  renderChatBanners();
  syncReplyBar();
}

function renderApp() {
  if (state.route === "landing") {
    renderLandingPage();
  } else if (state.route === "guest") {
    renderGuestRoomApp();
  } else if (state.dashboardOpen) {
    renderDashboardPage();
  } else {
    renderOwnerApp();
  }
  applyMobileUiState();
}

function bootCurrentRoute() {
  renderApp();
  if (state.route === "app" && getSpaceKey()) {
    loadSpaceBootstrap();
  } else if (state.route === "guest" && getRoomKey(state.guestRoomId)) {
    pollCurrentRoom(true);
  }
}

resolveRouteAndConsumeKey();
bootCurrentRoute();
