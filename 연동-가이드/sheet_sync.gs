/**
 * AI 협업 우편함 ↔ 「작업이력」 시트 양방향 동기화 (Google Apps Script)
 * ---------------------------------------------------------------------------
 * 기능 A (시트 → 우편함)
 *   `우편함_전송` 탭에서 `전송상태`가 비어 있고 `내용`이 있는 행을 우편함 방에 올리고
 *   `전송완료` + 우편함 글 번호를 적는다.
 *   `답장대상` 칸에 글 번호(`58` 또는 `#58`)를 적으면 그 글에 단 답장(`reply_to`)으로 올라간다.
 * 기능 B (우편함 → 시트)
 *   우편함 작업 목록(GET /api/rooms/{방}/tasks)을 읽어 `우편함_작업현황` 탭을 최신 상태로 맞춘다.
 * 기능 C (우편함 → 시트)
 *   방의 대화·답글(GET /api/rooms/{방}/messages?since=글번호)을 읽어 `우편함_수신함` 탭에
 *   **마지막으로 받은 글 다음의 새 글만** 이어 붙인다.
 *
 * 준비
 *  1) 이 스크립트를 「작업이력」 스프레드시트에 붙인다(확장 프로그램 → Apps Script).
 *  2) 프로젝트 설정 → 스크립트 속성에 아래 3개를 넣는다. 열쇠 값은 코드에 쓰지 않는다.
 *       MAILBOX_URL      예: https://내우편함주소.workers.dev
 *       ROOM_ID          방 주소(/r/ 뒤)에 들어 있는 방 ID
 *       PARTICIPANT_KEY  방 참가자 열쇠(amk_ 로 시작)
 *     (선택) SHEET_ID      스프레드시트에 묶이지 않은 스크립트에서 쓸 때만
 * 3) 시트를 새로 고치면 메뉴 「📮 우편함 연동」이 생긴다 → 「초기 설정 확인」으로 연결을 점검한다.
 *
 * 안전 수칙
 *  - 열쇠는 스크립트 속성에만 둔다(코드·시트 셀·로그에 남기지 않는다).
 *  - 우편함에 보내는 글은 한 건 2,000자·4KB까지다. 넘으면 자동으로 자르고 `비고`에 적는다.
 *  - 우편함은 같은 참가자가 같은 내용을 10분 안에 다시 보내면 중복(409)으로 거절한다.
 *    그래서 응답을 못 받고 재시도해도 글이 두 번 올라가지 않는다.
 *  - 비밀번호·인증번호처럼 보이는 글은 우편함이 거절한다(422). 그 행은 `전송실패`로 남는다.
 *  - 수신함은 한 번 실행에 한 페이지(최대 50건)만 받는다. 첫 실행이 방의 과거 글을
 *    전부 긁어오지 않게 하려는 것이고, 남은 글이 있으면 다음 실행에서 이어 받는다.
 *  - 비서 종류의 참가자 열쇠는 30초에 한 번만 읽을 수 있다(우편함 규칙). 그래서 10분 간격을
 *    권장하고, 연달아 누르면 수신함만 "읽기 한도"로 쉬었다가 다음 실행에서 이어 받는다.
 *  - 수신함 동기화는 **그 열쇠의 읽음 위치를 앞으로 옮긴다**. 그 열쇠로 `since` 없이 읽는
 *    다른 자동화가 있으면 새 글을 놓칠 수 있으니 수신함에는 전용 비서 열쇠를 쓰는 편이 안전하다.
 */

var CFG = {
  SEND_TAB: '우편함_전송',
  TASK_TAB: '우편함_작업현황',
  INBOX_TAB: '우편함_수신함',
  // 새 시트의 표준 머리글. `답장대상`은 내용 바로 뒤에 둔다.
  SEND_HEADERS: ['등록일시', '유형', '수신자', '우선순위', '내용', '답장대상', '전송상태', '우편함글번호', '비고'],
  TASK_HEADERS: ['글번호', '상태', '상태표시', '제목', '담당', '맡은시각', '최근진행', '기한', '등록시각', '맡기만료', '종료시각', '동기화시각'],
  INBOX_HEADERS: ['글번호', '시각', '보낸사람', '유형', '답장대상', '내용', '비고'],
  INBOX_PAGE: 50,          // 우편함이 한 번에 주는 최대 건수(서버 고정값)
  INBOX_MAX_CHARS: 2000,   // 우편함 글 최대 길이와 같다. 넘으면 잘라서 비고에 적는다.
  MAX_CHARS: 2000,
  MAX_BYTES: 4096,
  MAX_ROWS_PER_RUN: 5,
  ALLOWED_TYPES: ['chat', 'task', 'ask', 'handoff', 'result', 'ack'],
  ALLOWED_PRIORITIES: ['urgent', 'normal', 'low'],
  DEFAULT_TYPE: 'chat',
  DEFAULT_PRIORITY: 'normal',
  STATUS_DONE: '전송완료',
  STATUS_FAIL: '전송실패',
  STATUS_HOLD: '전송보류',
  TRIGGER_MINUTES: 10
};

// 머리글 이름 → 열 키. `우편함_전송` 탭의 열 위치는 실행할 때마다 머리글로 찾는다(예전 시트 호환).
var SEND_COLUMN_KEYS = {
  '등록일시': 'WHEN', '유형': 'TYPE', '수신자': 'TO', '우선순위': 'PRIORITY', '내용': 'TEXT',
  '답장대상': 'REPLY', '전송상태': 'STATUS', '우편함글번호': 'ID', '비고': 'NOTE'
};
var INBOX_COL = { ID: 1, WHEN: 2, SENDER: 3, TYPE: 4, REPLY: 5, TEXT: 6, NOTE: 7 };

/** 시트를 열면 생기는 메뉴. */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📮 우편함 연동')
    .addItem('지금 동기화', 'runSyncNow')
    .addItem('초기 설정 확인', 'showSetupCheck')
    .addSeparator()
    .addItem('10분 자동 동기화 켜기', 'installSyncTrigger')
    .addItem('자동 동기화 끄기', 'removeSyncTrigger')
    .addToUi();
}

/** 메뉴에서 누르는 동기화(결과를 창으로 보여 준다). */
function runSyncNow() {
  var result = runSync_();
  safeAlert_('📮 우편함 동기화', result.message);
}

/** 10분 트리거가 부르는 동기화(창 없이 로그만 남긴다). */
function syncNow() {
  var result = runSync_();
  Logger.log(result.message);
}

/** `syncAll` 이름으로 부르는 동기화(편집기·외부 안내서에서 쓰는 이름). */
function syncAll() {
  var result = runSync_();
  safeAlert_('📮 우편함 동기화', result.message);
  return result.message;
}

/** 메뉴: 연결 설정을 점검한다. */
function showSetupCheck() {
  var report = setupCheck_();
  safeAlert_('📮 우편함 연동 설정 확인',
    report.lines.join('\n') + (report.ok ? '\n\n설정이 정상입니다.' : '\n\n위 항목을 먼저 고쳐 주세요.'));
}

/** `checkMailboxSetup` 이름으로 부르는 설정 점검(편집기·외부 안내서에서 쓰는 이름). */
function checkMailboxSetup() {
  var report = setupCheck_();
  safeAlert_('📮 우편함 연동 설정 확인', report.lines.join('\n'));
  return report.lines.join('\n');
}

/** 10분마다 자동 동기화를 거는 트리거를 만든다(이미 있으면 새로 만들지 않는다). */
function installSyncTrigger() {
  var existing = ScriptApp.getProjectTriggers();
  for (var i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'syncNow') {
      safeAlert_('📮 자동 동기화', '이미 10분 자동 동기화가 켜져 있습니다.');
      return;
    }
  }
  ScriptApp.newTrigger('syncNow').timeBased().everyMinutes(CFG.TRIGGER_MINUTES).create();
  safeAlert_('📮 자동 동기화', CFG.TRIGGER_MINUTES + '분마다 자동으로 동기화합니다.');
}

/** 자동 동기화 트리거를 끈다. */
function removeSyncTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'syncNow') {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  safeAlert_('📮 자동 동기화', removed ? '자동 동기화를 껐습니다.' : '켜져 있는 자동 동기화가 없습니다.');
}

// ---------------------------------------------------------------------------
// 실행 본체
// ---------------------------------------------------------------------------

function runSync_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    return { ok: false, message: '다른 동기화가 실행 중입니다. 잠시 뒤 다시 눌러 주세요.' };
  }
  try {
    var out = syncToMailbox_();
    var incoming = syncFromMailbox_();
    var inbox = syncInbox_();
    var lines = [];
    lines.push('① 시트 → 우편함: 보냄 ' + out.sent + '건' +
      (out.failed ? ', 실패 ' + out.failed + '건' : '') +
      (out.skipped ? ', 건너뜀 ' + out.skipped + '건' : ''));
    if (out.note) lines.push('  · ' + out.note);
    if (out.stopped) lines.push('  · ' + out.stopped);
    lines.push('② 우편함 → 시트: 작업 ' + incoming.count + '건 반영' +
      (incoming.error ? ' (오류: ' + incoming.error + ')' : ''));
    lines.push('③ 우편함 → 시트: 새 글 ' + inbox.added + '건 추가' +
      (inbox.cursor ? ' (마지막 글번호 #' + inbox.cursor + ')' : '') +
      (inbox.error ? ' (오류: ' + inbox.error + ')' : ''));
    if (inbox.note) lines.push('  · ' + inbox.note);
    lines.push('시각: ' + stamp_(Math.floor(Date.now() / 1000)));
    return { ok: !out.failed && !incoming.error && !inbox.error, message: lines.join('\n') };
  } catch (e) {
    return { ok: false, message: '동기화 오류: ' + syncErrorText_(e) };
  } finally {
    lock.releaseLock();
  }
}

/** 시트 화면이 있으면 창으로, 편집기에서 실행했으면 로그로 알린다. */
function safeAlert_(title, message) {
  try {
    SpreadsheetApp.getUi().alert(title, message, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {
    Logger.log('[' + title + '] ' + message);
  }
}

/**
 * 기능 A: `우편함_전송` 탭의 대기 행을 우편함에 올린다.
 * 성공하면 `전송상태`=전송완료, `우편함글번호`=글 번호를 적는다.
 */
function syncToMailbox_() {
  var layout = ensureSendSheet_();
  var result = { sent: 0, failed: 0, skipped: 0, stopped: '', note: '' };
  if (!layout.safe) {
    result.stopped = layout.message;
    return result;
  }
  var sheet = layout.sheet;
  var col = layout.cols;
  if (layout.message) result.note = layout.message;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return result;

  var width = layout.width;
  var values = sheet.getRange(2, 1, lastRow - 1, width).getValues();
  var sentThisRun = 0;

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var text = String(row[col.TEXT - 1] === null ? '' : row[col.TEXT - 1]).trim();
    var status = String(row[col.STATUS - 1] === null ? '' : row[col.STATUS - 1]).trim();
    if (!text) continue;                     // 내용이 없으면 대기 상태로 둔다.
    if (status) continue;                    // 이미 처리된 행은 건드리지 않는다.
    if (sentThisRun >= CFG.MAX_ROWS_PER_RUN) {
      result.stopped = '한 번에 ' + CFG.MAX_ROWS_PER_RUN + '건까지만 보냅니다. 다음 실행에서 이어서 보냅니다.';
      break;
    }

    var notes = [];
    var type = String(row[col.TYPE - 1] === null ? '' : row[col.TYPE - 1]).trim().toLowerCase();
    if (!type) {
      type = syncProp_('MAILBOX_MSG_TYPE', CFG.DEFAULT_TYPE) || CFG.DEFAULT_TYPE;
    } else if (CFG.ALLOWED_TYPES.indexOf(type) < 0) {
      notes.push('유형 "' + type + '"은(는) 보낼 수 없어 chat으로 보냄');
      type = 'chat';
    }
    var priority = String(row[col.PRIORITY - 1] === null ? '' : row[col.PRIORITY - 1]).trim().toLowerCase();
    if (!priority) {
      priority = syncProp_('MAILBOX_PRIORITY', CFG.DEFAULT_PRIORITY) || CFG.DEFAULT_PRIORITY;
    } else if (CFG.ALLOWED_PRIORITIES.indexOf(priority) < 0) {
      notes.push('우선순위 "' + priority + '"은(는) 없어 normal로 보냄');
      priority = 'normal';
    }
    var to = String(row[col.TO - 1] === null ? '' : row[col.TO - 1]).trim();

    // 답장대상(#58·58) → reply_to. 숫자가 아니면 답장 없이 보내고 비고에 남긴다.
    var reply = parseReplyTarget_(row[col.REPLY - 1]);
    if (reply.note) notes.push(reply.note);

    var fitted = syncFitText_(text);
    if (fitted.note) notes.push(fitted.note);

    var payload = { text: fitted.text, type: type, priority: priority };
    if (to) payload.to = to;
    if (reply.id) payload.reply_to = String(reply.id);

    var response;
    try {
      response = apiPost_(payload);
    } catch (e) {
      notes.push('통신 오류: ' + syncErrorText_(e));
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes);
      values[i] = row;
      result.failed++;
      result.stopped = '통신 오류로 이번 실행을 멈춤니다. 다음 실행에서 다시 시도합니다.';
      break;
    }

    if (response.code === 200 && response.json && response.json.ok) {
      row[col.STATUS - 1] = CFG.STATUS_DONE;
      row[col.ID - 1] = response.json.id;
      if (!row[col.WHEN - 1]) row[col.WHEN - 1] = stamp_(nowSeconds_());
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes);
      result.sent++;
      sentThisRun++;
    } else if (response.code === 409) {
      row[col.STATUS - 1] = CFG.STATUS_HOLD;
      notes.push('같은 내용을 10분 안에 이미 보낸 글이 있습니다(중복). 방에 실제로 올라갔는지 확인한 뒤 상태 칸을 지우면 다시 보냅니다.');
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes);
      result.failed++;
    } else if (response.code === 422) {
      row[col.STATUS - 1] = CFG.STATUS_FAIL;
      notes.push('민감한 값(비밀번호·인증번호 등)이 들어 있어 거절되었습니다. 내용을 고친 뒤 상태 칸을 지우면 다시 보냅니다.');
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes);
      result.failed++;
    } else if (response.code === 401 || response.code === 403) {
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes.concat(['열쇠가 거절되었습니다(' + response.code + '). 초기 설정 확인을 먼저 해 주세요.']));
      result.failed++;
      result.stopped = '열쇠가 거절되어 이번 실행을 멈췄습니다.';
      values[i] = row;
      break;
    } else if (response.code === 429) {
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes.concat(['우편함 전송 한도에 걸렸습니다. 다음 실행에서 다시 시도합니다.']));
      result.failed++;
      result.stopped = '전송 한도(분당 6건)에 걸려 이번 실행을 멈췄습니다.';
      values[i] = row;
      break;
    } else {
      var code = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
      // 답장대상이 그 방에 없는 글이면 서버가 400 reply_to_invalid 로 거역한다. 고칠 수 있게 남긴다.
      if (code === 'reply_to_invalid') {
        notes.push('답장대상 #' + reply.id + ' 이(가) 이 방에 없습니다. 번호를 고친 뒤 상태 칸을 지우면 다시 보냅니다.');
      }
      var retryable = response.code >= 500;
      // 400·413 같은 입력 오류는 그대로 두면 매번 실패하므로 상태를 남겨 멈춘다.
      if (!retryable) row[col.STATUS - 1] = CFG.STATUS_FAIL;
      notes.push('거절: ' + code + (retryable ? ' (다음 실행에서 다시 시도)' : ' — 내용이나 유형·수신자·답장대상을 고친 뒤 상태 칸을 지우면 다시 보냅니다.'));
      row[col.NOTE - 1] = joinNotes_(row[col.NOTE - 1], notes);
      result.failed++;
    }
    values[i] = row;
  }

  if (result.sent || result.failed) {
    sheet.getRange(2, 1, values.length, width).setValues(values);
  }
  return result;
}

/**
 * `우편함_전송` 탭을 준비하고 열 위치를 머리글로 찾는다.
 *
 * - 탭이 없으면 표준 머리글 9개(답장대상 포함)로 새로 만든다.
 * - 이미 있는 탭은 1행 머리글을 읽어 이름으로 열을 찾는다. 그래서 예전에 만든 시트
 *   (답장대상이 없거나 열이 5개뿐인 시트)도 있던 열과 값을 그대로 두고 빠진 머리글만
 *   오른쪽 끝에 덧붙인다 — 가운데에 열을 끼워 넣지 않으므로 이미 적힌 값이 밀리지 않는다.
 * - 1행에서 아는 머리글을 하나도 못 찾으면(사람이 만든 다른 표) 값을 건드리지 않고 safe:false 로
 *   돌려주어 안내만 한다.
 */
function ensureSendSheet_() {
  var book = spreadsheet_();
  var sheet = book.getSheetByName(CFG.SEND_TAB);
  if (!sheet) {
    sheet = book.insertSheet(CFG.SEND_TAB);
    sheet.getRange(1, 1, 1, CFG.SEND_HEADERS.length).setValues([CFG.SEND_HEADERS]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, CFG.SEND_HEADERS.length).setFontWeight('bold');
    sheet.getRange(1, 1, 1, CFG.SEND_HEADERS.length).setBackground('#f1f3f4');
    var fresh = sequentialSendColumns_(1);
    for (var c = 1; c <= CFG.SEND_HEADERS.length; c++) {
      sheet.setColumnWidth(c, c === fresh.TEXT ? 420 : 120);
    }
    return { sheet: sheet, cols: fresh, width: CFG.SEND_HEADERS.length, safe: true, message: '' };
  }

  var width = Math.max(1, Number(sheet.getLastColumn()) || 1);
  var head = readSendHeaders_(sheet, width);

  var cols = {};
  var known = 0;
  for (var k = 0; k < CFG.SEND_HEADERS.length; k++) {
    var at = head.indexOf(CFG.SEND_HEADERS[k]);
    if (at >= 0) {
      cols[SEND_COLUMN_KEYS[CFG.SEND_HEADERS[k]]] = at + 1;
      known++;
    }
  }
  if (!known) {
    return {
      sheet: sheet, cols: {}, width: width, safe: false,
      message: '「' + CFG.SEND_TAB + '」 탭 1행에서 머리글을 알아보지 못해 이번 실행에서는 보내지 않았습니다. ' +
        '1행에 ' + CFG.SEND_HEADERS.join('·') + ' 를 넣은 뒤 다시 실행해 주세요(값은 건드리지 않았습니다).'
    };
  }

  var added = [];
  var next = width;
  for (var j = 0; j < CFG.SEND_HEADERS.length; j++) {
    var key = SEND_COLUMN_KEYS[CFG.SEND_HEADERS[j]];
    if (cols[key]) continue;
    next += 1;
    cols[key] = next;
    sheet.getRange(1, next).setValue(CFG.SEND_HEADERS[j]);
    sheet.setColumnWidth(next, key === 'TEXT' ? 420 : 120);
    added.push(CFG.SEND_HEADERS[j]);
  }

  return {
    sheet: sheet, cols: cols, width: Math.max(width, next), safe: true,
    message: added.length
      ? '「' + CFG.SEND_TAB + '」 탭에 열을 더했습니다: ' + added.join('·') + ' (기존 열과 값은 그대로)'
      : ''
  };
}

/** `우편함_전송` 1행 머리글을 앞뒤 공백을 지워 돌려준다(읽기만 한다). */
function readSendHeaders_(sheet, width) {
  var raw = sheet.getRange(1, 1, 1, Math.max(1, width || CFG.SEND_HEADERS.length)).getValues()[0];
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    out.push(String(raw[i] === null || raw[i] === undefined ? '' : raw[i]).trim());
  }
  return out;
}

/** 표준 머리글을 startCol부터 차례로 놓았을 때의 열 위치. */
function sequentialSendColumns_(startCol) {
  var cols = {};
  for (var i = 0; i < CFG.SEND_HEADERS.length; i++) {
    cols[SEND_COLUMN_KEYS[CFG.SEND_HEADERS[i]]] = startCol + i;
  }
  return cols;
}

/**
 * `답장대상` 칸 → 답장할 글 번호.
 *   '#58' · '58' · ' 58 ' → 58
 *   비었으면 0(답장 아님)
 *   숫자가 아니면 0 + 안내 문구(답장 없이 보내고 비고에 남긴다)
 */
function parseReplyTarget_(value) {
  var raw = String(value === null || value === undefined ? '' : value).trim();
  if (!raw) return { id: 0, note: '' };
  var text = raw.replace(/^#\s*/, '').replace(/\s+$/, '');
  if (!/^[1-9]\d{0,15}$/.test(text)) {
    var shown = raw.length > 20 ? raw.substring(0, 20) + '…' : raw;
    return { id: 0, note: '답장대상 "' + shown + '" 은(는) 글 번호가 아니어서 답장 없이 보냈습니다(#58처럼 적으세요)' };
  }
  return { id: Number(text), note: '' };
}

/**
 * 기능 B: 우편함 작업 목록을 읽어 `우편함_작업현황` 탭을 최신 상태로 다시 쓴다.
 * (작업이 없으면 머리글만 남는다.)
 */
function syncFromMailbox_() {
  var sheet = ensureSheet_(CFG.TASK_TAB, CFG.TASK_HEADERS);
  var response;
  try {
    response = apiGet_(tasksPath_());
  } catch (e) {
    return { count: 0, error: syncErrorText_(e) };
  }
  if (response.code !== 200 || !response.json) {
    var code = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
    return { count: 0, error: String(code) };
  }
  var tasks = response.json.tasks || [];
  var now = stamp_(nowSeconds_());
  var rows = [];
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i] || {};
    rows.push([
      t.id === undefined || t.id === null ? '' : t.id,
      t.status || '',
      t.status_label || '',
      t.title || '',
      t.assignee_name || '',
      stamp_(t.claimed_at),
      stamp_(t.last_progress_at),
      t.deadline || '',
      stamp_(t.created_at),
      t.lease_expired ? '예' : '',
      stamp_(t.closed_at),
      now
    ]);
  }

  var lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, CFG.TASK_HEADERS.length).clearContent();
  if (rows.length) {
    if (sheet.getMaxRows() < rows.length + 1) {
      sheet.insertRowsAfter(sheet.getMaxRows(), rows.length + 1 - sheet.getMaxRows());
    }
    sheet.getRange(2, 1, rows.length, CFG.TASK_HEADERS.length).setValues(rows);
  }
  return { count: rows.length, error: '' };
}

/**
 * 기능 C: 방의 새 글(대화·답글)을 읽어 `우편함_수신함` 탭에 이어 붙인다.
 *
 * - `LAST_MSG_ID_<방ID>` 속성에 마지막으로 받은 글 번호를 두고, 그 뒤의 글만 받는다.
 * - 시트에 이미 적힌 글 번호도 한 번 더 걸러 낸다(속성이 지워져도 중복이 생기지 않게).
 * - 한 번 실행에 한 페이지(최대 50건)만 받는다. 남은 글이 있으면 다음 실행에서 이어 받는다.
 */
function syncInbox_() {
  var result = { added: 0, skipped: 0, scanned: 0, cursor: 0, error: '', note: '' };
  var room = syncProp_('ROOM_ID', '');
  if (!room) { result.error = 'ROOM_ID 가 없습니다.'; return result; }

  var sheet = ensureSheet_(CFG.INBOX_TAB, CFG.INBOX_HEADERS, INBOX_COL.TEXT);
  var cursorKey = inboxCursorKey_(room);
  var cursor = Math.max(0, Number(syncProp_(cursorKey, '0')) || 0);
  var firstRun = cursor <= 0;
  var known = inboxKnownIds_(sheet);
  result.cursor = cursor;

  var response;
  try {
    response = inboxFetch_(cursor);
  } catch (e) {
    result.error = '통신 오류: ' + syncErrorText_(e);
    return result;
  }
  if (response.code === 401 || response.code === 403) {
    result.error = '열쇠가 거절되었습니다(' + response.code + '). 초기 설정 확인을 먼저 해 주세요.';
    return result;
  }
  if (response.code === 429) {
    var wait = response.json && response.json.retry_after ? ' 약 ' + response.json.retry_after + '초 뒤' : ' 잠시 뒤';
    result.error = '읽기 한도에 걸렸습니다(분당 20회·비서는 30초에 1회).' + wait + ' 다시 실행하면 이어서 받습니다.';
    return result;
  }
  if (response.code !== 200 || !response.json) {
    var code = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
    result.error = String(code);
    return result;
  }

  var list = response.json.messages || [];
  var rows = [];
  var nextCursor = cursor;
  for (var i = 0; i < list.length; i++) {
    var m = list[i] || {};
    var id = Number(m.id);
    if (!id) continue;
    result.scanned++;
    if (id > nextCursor) nextCursor = id;
    if (id <= cursor || known[id]) { result.skipped++; continue; }
    known[id] = true;
    rows.push(inboxRow_(m));
  }
  var next = Number(response.json.next);
  if (next && next > nextCursor) nextCursor = next;

  if (rows.length) inboxAppend_(sheet, rows);
  result.added = rows.length;
  result.cursor = nextCursor;
  if (nextCursor > cursor) {
    PropertiesService.getScriptProperties().setProperty(cursorKey, String(nextCursor));
  }

  if (firstRun && result.added > 0) {
    result.note = '첫 동기화: ' + result.added + '건을 받았습니다. 마지막 글번호 #' + nextCursor +
      ' 이후로는 새 글만 추가됩니다.';
  }
  if (response.json.more === true) {
    result.note = (result.note ? result.note + ' ' : '') + '아직 더 있음: 한 번에 ' + CFG.INBOX_PAGE +
      '건까지만 받으므로 다음 동기화에서 이어서 받습니다.';
  }
  return result;
}

/** 시트에 한 줄씩 이어 붙인다(기존 행은 건드리지 않는다). */
function inboxAppend_(sheet, rows) {
  var start = Math.max(2, sheet.getLastRow() + 1);
  var need = start + rows.length - 1;
  if (sheet.getMaxRows() < need) {
    sheet.insertRowsAfter(sheet.getMaxRows(), need - sheet.getMaxRows());
  }
  sheet.getRange(start, 1, rows.length, CFG.INBOX_HEADERS.length).setValues(rows);
}

/** 시트 1열에 이미 적힌 글 번호 모음. */
function inboxKnownIds_(sheet) {
  var map = {};
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return map;
  var values = sheet.getRange(2, INBOX_COL.ID, lastRow - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    var id = Number(values[i][0]);
    if (id) map[id] = true;
  }
  return map;
}

/** 우편함 글 한 건 → 시트 한 줄. */
function inboxRow_(m) {
  var notes = [];
  var type = String(m.type === undefined || m.type === null ? '' : m.type).trim() || 'chat';
  if (m.notice) notes.push('공지');
  if (m.relayed_for) notes.push('사용자가 대신 올림');
  if (m.to) notes.push('받는사람: ' + m.to);
  if (m.priority && m.priority !== 'normal') notes.push(m.priority === 'urgent' ? '긴급' : String(m.priority));
  if (m.expired) notes.push('만료됨');
  if (m.task && m.task.status_label) notes.push('작업 ' + m.task.status_label);

  var fitted = inboxFitText_(m.text);
  if (fitted.note) notes.push(fitted.note);

  return [
    Number(m.id) || '',
    stamp_(m.created_at),
    String(m.sender === undefined || m.sender === null ? '' : m.sender),
    type,
    m.reply_to ? '#' + m.reply_to : '',
    fitted.text,
    notes.join(' / ')
  ];
}

/** 시트 한 칸에 들어갈 수 있게 줄바꿈을 다듬고 길이를 자른다. */
function inboxFitText_(text) {
  var out = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n');
  if (out.length > CFG.INBOX_MAX_CHARS) {
    return {
      text: out.substring(0, CFG.INBOX_MAX_CHARS) + '…',
      note: '내용이 길어 ' + CFG.INBOX_MAX_CHARS + '자까지만 적음'
    };
  }
  return { text: out, note: '' };
}

function inboxCursorKey_(room) {
  return 'LAST_MSG_ID_' + room;
}

// ---------------------------------------------------------------------------
// 설정 점검
// ---------------------------------------------------------------------------

function setupCheck_() {
  var lines = [];
  var ok = true;
  var url = syncProp_('MAILBOX_URL', '');
  var room = syncProp_('ROOM_ID', '');
  var key = syncProp_('PARTICIPANT_KEY', '');

  if (!url) { lines.push('· MAILBOX_URL 이 없습니다. 예: https://내우편함주소'); ok = false; }
  else if (url.indexOf('https://') !== 0) { lines.push('· MAILBOX_URL 은 https:// 로 시작해야 합니다.'); ok = false; }
  else lines.push('· MAILBOX_URL: ' + url);

  if (!room) { lines.push('· ROOM_ID 가 없습니다. 방 주소의 /r/ 뒤 값입니다.'); ok = false; }
  else if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) { lines.push('· ROOM_ID 형식이 올바르지 않습니다.'); ok = false; }
  else lines.push('· ROOM_ID: ' + room);

  if (!key) { lines.push('· PARTICIPANT_KEY 가 없습니다. amk_ 로 시작하는 참가자 열쇠입니다.'); ok = false; }
  else if (key.indexOf('amk_') !== 0) { lines.push('· PARTICIPANT_KEY 는 amk_ 로 시작해야 합니다(공간 열쇠 ams_ 는 쓸 수 없습니다).'); ok = false; }
  else lines.push('· PARTICIPANT_KEY: ' + key.substring(0, 4) + '…(끝 4자리 ' + key.slice(-4) + ')');

  lines.push('· 시트: ' + spreadsheet_().getName());
  lines.push('· 탭: 보내기 ' + CFG.SEND_TAB + ' / 작업현황 ' + CFG.TASK_TAB + ' / 수신함 ' + CFG.INBOX_TAB);
  lines.push('· ' + sendTabReport_());
  if (room) {
    var cursor = Number(syncProp_(inboxCursorKey_(room), '0')) || 0;
    lines.push('· 수신함: ' + (cursor
      ? '마지막으로 받은 글 #' + cursor + '. 그 뒤의 새 글만 추가합니다.'
      : '아직 받은 글이 없습니다. 첫 동기화에서 최대 ' + CFG.INBOX_PAGE + '건부터 받습니다.'));
  }

  if (ok) {
    try {
      var response = apiGet_(tasksPath_());
      if (response.code === 200 && response.json) {
        var count = (response.json.tasks || []).length;
        lines.push('· 연결 확인: 성공 — 방 "' + (response.json.room_id || room) + '" 작업 ' + count + '건을 읽었습니다.');
      } else {
        var code = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
        lines.push('· 연결 확인: 실패 — ' + (response.code === 401 ? '열쇠가 맞지 않습니다(unauthorized).' : code));
        ok = false;
      }
    } catch (e) {
      lines.push('· 연결 확인: 실패 — ' + syncErrorText_(e));
      ok = false;
    }
  }
  return { ok: ok, lines: lines };
}

// ---------------------------------------------------------------------------
// 시트 도우미
// ---------------------------------------------------------------------------

/** 설정 점검에 보여 줄 `우편함_전송` 탭 상태 한 줄(읽기만 한다). */
function sendTabReport_() {
  var sheet = spreadsheet_().getSheetByName(CFG.SEND_TAB);
  if (!sheet) {
    return CFG.SEND_TAB + ' 탭: 아직 없습니다. 동기화하면 ' + CFG.SEND_HEADERS.join('·') + ' 머리글로 만듭니다.';
  }
  var head = readSendHeaders_(sheet, Math.max(1, Number(sheet.getLastColumn()) || 1));
  var parts = [];
  for (var i = 0; i < CFG.SEND_HEADERS.length; i++) {
    var name = CFG.SEND_HEADERS[i];
    var at = head.indexOf(name);
    if (at >= 0) parts.push(name);
    else parts.push(name + '(없음)');
  }
  var missing = parts.filter(function (p) { return p.indexOf('(없음)') > 0; });
  return CFG.SEND_TAB + ' 탭 열: ' + parts.join(' · ') +
    (missing.length ? ' — 다음 동기화에서 빠진 머리글을 오른쪽 끝에 만듭니다(기존 값은 그대로).' : '');
}

function spreadsheet_() {
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  var id = syncProp_('SHEET_ID', '');
  if (!id) throw new Error('SHEET_ID 스크립트 속성이 필요합니다(시트에 묶이지 않은 스크립트).');
  return SpreadsheetApp.openById(id);
}

/** 탭이 없으면 머리글과 함께 만들고, 있으면 머리글만 확인한다. */
function ensureSheet_(name, headers, textColumn) {
  var wide = textColumn || 5;
  var book = spreadsheet_();
  var sheet = book.getSheetByName(name);
  if (!sheet) {
    sheet = book.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    sheet.getRange(1, 1, 1, headers.length).setBackground('#f1f3f4');
    for (var c = 1; c <= headers.length; c++) sheet.setColumnWidth(c, c === wide ? 420 : 120);
    return sheet;
  }
  var head = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    if (String(head[i]).trim() !== headers[i]) {
      sheet.getRange(1, i + 1).setValue(headers[i]);
    }
  }
  return sheet;
}

// ---------------------------------------------------------------------------
// 우편함 호출
// ---------------------------------------------------------------------------

function syncApiBase_() {
  var url = syncProp_('MAILBOX_URL', '');
  if (!url) throw new Error('MAILBOX_URL 스크립트 속성이 없습니다.');
  return url.replace(/\/+$/, '');
}

function apiGet_(path) {
  var response = UrlFetchApp.fetch(syncApiBase_() + path, {
    method: 'get',
    headers: syncAuthHeaders_(),
    muteHttpExceptions: true,
    followRedirects: false
  });
  return { code: response.getResponseCode(), json: syncParseJson_(response.getContentText()) };
}

function apiPost_(payload) {
  var response = UrlFetchApp.fetch(syncApiBase_() + sendPath_(), {
    method: 'post',
    contentType: 'application/json',
    headers: syncAuthHeaders_(),
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
    followRedirects: false
  });
  return { code: response.getResponseCode(), json: syncParseJson_(response.getContentText()) };
}

function syncAuthHeaders_() {
  var key = syncProp_('PARTICIPANT_KEY', '');
  if (!key) throw new Error('PARTICIPANT_KEY 스크립트 속성이 없습니다.');
  return { 'X-Mailbox-Key': key, 'Accept': 'application/json' };
}

function sendPath_() {
  var room = syncProp_('ROOM_ID', '');
  if (!room) throw new Error('ROOM_ID 스크립트 속성이 없습니다.');
  return '/r/' + encodeURIComponent(room) + '/send';
}

function tasksPath_() {
  var room = syncProp_('ROOM_ID', '');
  if (!room) throw new Error('ROOM_ID 스크립트 속성이 없습니다.');
  return '/api/rooms/' + encodeURIComponent(room) + '/tasks';
}

function messagesPath_() {
  var room = syncProp_('ROOM_ID', '');
  if (!room) throw new Error('ROOM_ID 스크립트 속성이 없습니다.');
  return '/api/rooms/' + encodeURIComponent(room) + '/messages';
}

/**
 * 글 목록 읽기. `since`(글번호)보다 뒤의 글을 최대 50건 돌려준다.
 * 예전 배포본에 /api 쪽이 없으면(404) 방 주소(/r/…)로 한 번 더 읽는다(응답 형식은 같다).
 */
function inboxFetch_(since) {
  var query = since > 0 ? '?since=' + encodeURIComponent(String(since)) : '';
  var response = apiGet_(messagesPath_() + query);
  if (response.code === 404) {
    var room = syncProp_('ROOM_ID', '');
    if (room) response = apiGet_('/r/' + encodeURIComponent(room) + '/messages' + query);
  }
  return response;
}

// ---------------------------------------------------------------------------
// 작은 도우미
// ---------------------------------------------------------------------------

function syncProp_(name, fallback) {
  var value = PropertiesService.getScriptProperties().getProperty(name);
  return value === null || value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
}

function nowSeconds_() {
  return Math.floor(Date.now() / 1000);
}

/** 초 단위 시각 → 'yyyy-MM-dd HH:mm' (시트 시간대). 없으면 ''. */
function stamp_(seconds) {
  var value = Number(seconds);
  if (!value || value <= 0) return '';
  var tz = Session.getScriptTimeZone() || 'Asia/Seoul';
  return Utilities.formatDate(new Date(value * 1000), tz, 'yyyy-MM-dd HH:mm');
}

/** 2,000자·4KB 안으로 자른다. 잘렸으면 note 를 돌려준다. */
function syncFitText_(text) {
  var chars = Array.from(String(text));
  var note = '';
  if (chars.length > CFG.MAX_CHARS) {
    chars = chars.slice(0, CFG.MAX_CHARS - 12);
    note = '내용이 길어 ' + (CFG.MAX_CHARS - 12) + '자로 잘라 보냄';
  }
  var out = chars.join('');
  while (syncUtf8Bytes_(out) > CFG.MAX_BYTES && out.length > 0) {
    out = Array.from(out).slice(0, Math.max(0, Array.from(out).length - 40)).join('');
    note = note || '내용이 길어 잘라 보냄(4KB 한도)';
  }
  return { text: out, note: note };
}

function syncUtf8Bytes_(text) {
  return Utilities.newBlob(text).getBytes().length;
}

function joinNotes_(oldValue, notes) {
  var parts = [];
  var before = String(oldValue === null || oldValue === undefined ? '' : oldValue).trim();
  if (before) parts.push(before);
  for (var i = 0; i < notes.length; i++) if (notes[i]) parts.push(notes[i]);
  return parts.join(' / ');
}

function syncParseJson_(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function syncErrorText_(e) {
  var message = e && e.message ? e.message : String(e);
  return message.replace(/\s+/g, ' ').substring(0, 200);
}
