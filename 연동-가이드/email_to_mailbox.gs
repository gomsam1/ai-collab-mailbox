/**
 * 이메일 → AI 협업 우편함 자동 등록 (Google Apps Script)
 * ---------------------------------------------------------------------------
 * 지정 라벨(기본 `우편함전송`)이 붙은 스레드, 제목에 `[우편함]` 이 든 최근 메일, 또는
 * 공용 주소(`SHARED_MAIL_TO`)로 온 메일을 읽어 발신자·제목·받은시각·본문 앞부분을 우편함 방에 글로 올리고,
 * 같은 스레드에 `우편함전송완료` 라벨을 붙여 다시 올리지 않는다.
 *
 * 준비
 *  1) Apps Script 프로젝트를 만들고(시트에 묶어도 되고 독립 프로젝트여도 된다) 이 파일을 붙인다.
 *  2) 프로젝트 설정 → 스크립트 속성에 아래 3개를 넣는다. 열쇠 값은 코드에 쓰지 않는다.
 *       MAILBOX_URL      예: https://내우편함주소.workers.dev
 *       ROOM_ID          방 ID
 *       PARTICIPANT_KEY  방 참가자 열쇠(amk_ 로 시작)
 *     (선택) SOURCE_LABEL   기본 우편함전송
 *            DONE_LABEL     기본 우편함전송완료
 *            SUBJECT_PREFIX 기본 [우편함] · `*` 또는 `ALL` 이면 제목 제한 없음(전용 공용메일함)
 *            SHARED_MAIL_TO 공용(허브) 수신 주소. 이 주소로 온 메일도 함께 올린다
 *            ALLOWED_SENDERS 쉼표로 구분한 허용 발신자. 비우면 모두 허용
 *            MAX_THREADS    한 번에 처리할 스레드 수(기본 5)
 *            MSG_TYPE       올릴 글 유형(기본 chat)
 * 3) `setupMailboxLabels` 를 한 번 실행해 라벨을 만들고 권한을 승인한다.
 * 4) `installMailTrigger` 를 실행해 10분마다 자동으로 돌게 한다.
 * 5) 설정이 의심스러우면 `checkMailSetup` 을 실행한다(속성·검색어·연결을 로그로 한 번에 본다).
 *
 * 공용메일(허브 메일)
 *  - `SHARED_MAIL_TO` 를 넣으면 그 주소로 온 메일이 라벨·제목과 상관없이 대상이 된다.
 *    단 Gmail 검색은 `to:` 를 느슨하게 볼 수 있어, 실제 메시지 To·Cc 헤더에 그 주소가 있는지 한 번 더 본다.
 *  - `ALLOWED_SENDERS` 를 넣으면 그 목록의 발신자 메일만 올린다. 걸린 메일에는 라벨을 붙이지 않고 로그만 남긴다.
 *  - 전용 공용메일함으로 쓸 때는 `SHARED_MAIL_TO=<공용주소>` + `SUBJECT_PREFIX=*` 로 두면 된다.
 *
 * 주의
 *  - 우편함은 User-Agent·Origin 을 까다롭게 보지 않지만, 열쇠는 반드시 X-Mailbox-Key 헤더로 보낸다.
 *  - 우편함은 한 건 2,000자·4KB까지 받는다. 넘으면 자른다.
 *  - 본문에 비밀번호·인증번호처럼 보이는 값이 있으면 우편함이 거절(422)한다.
 *    그래서 보내기 전에 그런 줄을 지우고 `[민감정보 삭제]`로 바꾼다.
 */

var MAIL_CFG = {
  MAX_CHARS: 2000,
  MAX_BYTES: 4096,
  BODY_CHARS: 1200,
  DEFAULT_SOURCE_LABEL: '우편함전송',
  DEFAULT_DONE_LABEL: '우편함전송완료',
  FAIL_LABEL: '우편함전송실패',
  DEFAULT_SUBJECT_PREFIX: '[우편함]',
  NO_SUBJECT_PREFIX: ['*', 'ALL'],
  DEFAULT_MAX_THREADS: 5,
  DEFAULT_MSG_TYPE: 'chat',
  TRIGGER_MINUTES: 10,
  // 공용 주소·발신자 필터로 건너뛴 메일은 라벨이 없어 검색에 계속 남는다.
  // 그런 메일이 앞자리를 막아도 뒤의 메일을 볼 수 있게 검색 범위를 이 배수만큼 넓게 읽는다.
  FILTER_SCAN_FACTOR: 4
};

/** 10분 트리거가 부르는 함수. 새 메일을 우편함에 올린다. */
function processMailboxEmails() {
  var result = processMailboxEmails_();
  Logger.log('이메일→우편함: 보냄 ' + result.sent + ', 중복 ' + result.duplicate +
    ', 실패 ' + result.failed + ', 건너뜀 ' + result.filtered + ', 남음 ' + result.remaining);
  return result;
}

/** 메뉴·수동 실행용: 결과를 알림창으로 보여 준다(스프레드시트에 묶인 경우만). */
function runMailboxEmailNow() {
  var result = processMailboxEmails_();
  var message = '보냄 ' + result.sent + '건' +
    (result.duplicate ? ', 이미 있음 ' + result.duplicate + '건' : '') +
    (result.failed ? ', 실패 ' + result.failed + '건' : '') +
    (result.filtered ? ', 필터로 건너뜀 ' + result.filtered + '건' : '') +
    (result.remaining ? ', 다음 실행에 남음 ' + result.remaining + '건' : '') +
    (result.stopped ? '\n· ' + result.stopped : '');
  try {
    SpreadsheetApp.getUi().alert('📮 이메일 → 우편함', message, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {
    Logger.log(message);
  }
}

/** 라벨을 만들고(없으면) 권한을 확인한다. 처음 한 번 수동 실행한다. */
function setupMailboxLabels() {
  ensureLabel_(sourceLabel_());
  ensureLabel_(doneLabel_());
  Logger.log('라벨 준비 완료: ' + sourceLabel_() + ' / ' + doneLabel_());
}

/** 10분마다 processMailboxEmails 를 실행하는 트리거를 만든다. */
function installMailTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'processMailboxEmails') {
      Logger.log('이미 자동 실행이 켜져 있습니다.');
      return;
    }
  }
  ScriptApp.newTrigger('processMailboxEmails').timeBased().everyMinutes(MAIL_CFG.TRIGGER_MINUTES).create();
  Logger.log(MAIL_CFG.TRIGGER_MINUTES + '분 자동 실행을 켰습니다.');
}

/** 이메일 → 우편함 자동 실행을 끈다. */
function removeMailTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'processMailboxEmails') {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  Logger.log(removed ? '자동 실행을 껐습니다.' : '켜져 있는 자동 실행이 없습니다.');
}

// ---------------------------------------------------------------------------
// 실행 본체
// ---------------------------------------------------------------------------

function processMailboxEmails_() {
  var lock = LockService.getScriptLock();
  var result = { sent: 0, duplicate: 0, failed: 0, filtered: 0, remaining: 0, stopped: '' };
  if (!lock.tryLock(30000)) {
    result.stopped = '다른 실행이 진행 중입니다.';
    return result;
  }
  try {
    checkSettings_();
    var source = ensureLabelSafe_(sourceLabel_());
    var done = ensureLabelSafe_(doneLabel_());
    var fail = ensureLabelSafe_(MAIL_CFG.FAIL_LABEL);
    var limit = Number(mailProp_('MAX_THREADS', MAIL_CFG.DEFAULT_MAX_THREADS)) || MAIL_CFG.DEFAULT_MAX_THREADS;
    // 공용 주소·발신자 필터로 건너뛴 메일은 라벨을 붙이지 않아 검색에 계속 남는다.
    // 그런 메일이 앞자리를 막아도 뒤의 메일을 볼 수 있게 넉넉히 읽고, 올리는 건수는 limit 로 센다.
    var scanCap = Math.max(limit + 1, limit * MAIL_CFG.FILTER_SCAN_FACTOR);
    var found = GmailApp.search(searchQuery_(), 0, scanCap);
    var handed = 0;   // 우편함에 올리려고 시도한 건수(중복·실패 포함)
    var index = 0;

    for (; index < found.length; index++) {
      if (handed >= limit) break;
      var thread = found[index];
      if (hasLabel_(thread, done.getName()) || hasLabel_(thread, fail.getName())) continue;
      var messages = thread.getMessages();
      if (!messages.length) continue;
      var message = messages[messages.length - 1];

      // 공용 주소·발신자 필터. 걸리면 라벨을 붙이지 않고 로그만 남긴다(조건이 바뀌면 다음 실행에서 다시 본다).
      var gate = mailGate_(thread, message, source.getName());
      if (!gate.ok) {
        result.filtered++;
        Logger.log('건너뜀 — ' + gate.reason + ' / 제목: ' + String(message.getSubject() || ''));
        continue;
      }
      handed++;

      var payload = buildPayload_(message, thread);
      var response;
      try {
        response = postToMailbox_(payload);
      } catch (e) {
        result.failed++;
        result.stopped = '통신 오류: ' + mailErrorText_(e) + ' — 라벨을 붙이지 않았으니 다음 실행에서 다시 시도합니다.';
        break;
      }

      if (response.code === 200 && response.json && response.json.ok) {
        thread.addLabel(done);
        result.sent++;
      } else if (response.code === 409) {
        // 같은 내용이 이미 방에 있다(10분 안 중복). 다시 올리지 않도록 완료로 표시한다.
        thread.addLabel(done);
        result.duplicate++;
      } else if (response.code === 401 || response.code === 403) {
        result.failed++;
        result.stopped = '열쇠가 거절되었습니다(' + response.code + '). PARTICIPANT_KEY 를 확인하세요.';
        break;
      } else if (response.code === 429) {
        result.failed++;
        result.stopped = '우편함 전송 한도에 걸렸습니다. 다음 실행에서 다시 시도합니다.';
        break;
      } else if (response.code === 422) {
        thread.addLabel(fail);
        result.failed++;
      } else {
        var reason = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
        thread.addLabel(fail);
        result.failed++;
        Logger.log('이메일 등록 실패(' + reason + '): ' + message.getSubject());
      }
    }
    result.remaining = Math.max(0, found.length - index);
    return result;
  } finally {
    lock.releaseLock();
  }
}

/** 메일 한 통 → 우편함에 올릴 글(제목·발신자·시각·본문 앞부분). */
function buildPayload_(message, thread) {
  var subject = String(message.getSubject() || '(제목 없음)').trim();
  var from = String(message.getFrom() || '').trim();
  var received = Utilities.formatDate(message.getDate(), Session.getScriptTimeZone() || 'Asia/Seoul', 'yyyy-MM-dd HH:mm');

  var body = '';
  try {
    body = message.getPlainBody() || '';
  } catch (e) {
    body = '';
  }
  body = sanitizeBody_(body);
  var chars = Array.from(body);
  if (chars.length > MAIL_CFG.BODY_CHARS) body = chars.slice(0, MAIL_CFG.BODY_CHARS).join('') + '\n…(본문 일부만)';

  var text = '[메일] ' + subject + '\n보낸사람: ' + from + '\n받은시각: ' + received + '\n\n' + body;
  var fitted = mailFitText_(text);

  var payload = { text: fitted.text, type: mailProp_('MSG_TYPE', MAIL_CFG.DEFAULT_MSG_TYPE) };
  var priority = mailProp_('MAILBOX_PRIORITY', '');
  if (priority) payload.priority = priority;
  var to = mailProp_('MAILBOX_TO', '');
  if (to) payload.to = to;
  return payload;
}

/**
 * 우편함이 거절하는 민감한 값(비밀번호·인증번호·카드/계좌·키)이 든 줄을 지운다.
 * 메일 본문 전체를 그대로 방에 남기면 안 되는 경우가 많아 기본으로 가린다.
 */
function sanitizeBody_(text) {
  var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  var out = [];
  var secretLine = /(비밀번호|비번|암호|password|passwd|인증\s*(번호|코드)|보안\s*코드|verification\s*code|otp|api[\s_-]*key|secret|token|계좌\s*번호|주민등록번호)/i;
  var secretValue = /(sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+|Bearer\s+\S+|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|am[kotsrid]_[A-Za-z0-9_-]{20,}|\b[0-9]{6}[- ]?[1-4][0-9]{6}\b)/;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (secretLine.test(line) || secretValue.test(line)) {
      out.push('[민감정보 삭제]');
    } else {
      out.push(line);
    }
  }
  // 빈 줄이 세 번 이상 이어지면 두 줄로 줄인다.
  var compact = [];
  var blank = 0;
  for (var j = 0; j < out.length; j++) {
    if (out[j].trim() === '') {
      blank++;
      if (blank > 2) continue;
    } else {
      blank = 0;
    }
    compact.push(out[j]);
  }
  return compact.join('\n').trim();
}

function mailFitText_(text) {
  var chars = Array.from(String(text));
  if (chars.length > MAIL_CFG.MAX_CHARS) chars = chars.slice(0, MAIL_CFG.MAX_CHARS - 12);
  var out = chars.join('');
  while (mailUtf8Bytes_(out) > MAIL_CFG.MAX_BYTES && out.length > 0) {
    out = Array.from(out).slice(0, Math.max(0, Array.from(out).length - 40)).join('');
  }
  return { text: out };
}

// ---------------------------------------------------------------------------
// Gmail / 우편함 호출 도우미
// ---------------------------------------------------------------------------

function searchQuery_() {
  var source = sourceLabel_();
  var done = doneLabel_();
  var prefix = subjectPrefix_();
  var shared = sharedMailTo_();
  var clauses = [];
  clauses.push('label:"' + source + '"');
  if (prefix) clauses.push('subject:"' + prefix + '"');
  // 공용(허브) 주소로 온 메일도 대상이다. 라벨·제목 조건은 그대로 둔다.
  if (shared) clauses.push('to:"' + shared + '"');
  return '(' + clauses.join(' OR ') + ') -label:"' + done + '" -label:"' + MAIL_CFG.FAIL_LABEL + '"';
}

/** 제목 접두사. `*` 또는 `ALL` 이면 빈 문자열(제한 없음)을 돌려준다. */
function subjectPrefix_() {
  var prefix = String(mailProp_('SUBJECT_PREFIX', MAIL_CFG.DEFAULT_SUBJECT_PREFIX) || '').trim();
  if (!prefix) return '';
  for (var i = 0; i < MAIL_CFG.NO_SUBJECT_PREFIX.length; i++) {
    if (prefix.toUpperCase() === MAIL_CFG.NO_SUBJECT_PREFIX[i]) return '';
  }
  return prefix;
}

/** 공용(허브) 수신 주소. 없으면 빈 문자열. 비교는 소문자로 한다. */
function sharedMailTo_() {
  return mailAddressOf_(mailProp_('SHARED_MAIL_TO', ''));
}

/** 참일 때만 제목 조건으로 인정한다(접두사가 없으면 이 길로는 통과하지 않는다). */
function subjectMatches_(subject, prefix) {
  if (!prefix) return false;
  return String(subject === undefined || subject === null ? '' : subject).toLowerCase()
    .indexOf(String(prefix).toLowerCase()) >= 0;
}

/** ALLOWED_SENDERS 를 소문자 이메일 배열로. 비어 있으면 빈 배열(모두 허용). */
function allowedSenders_() {
  var raw = mailProp_('ALLOWED_SENDERS', '');
  var parts = raw.split(/[,;\n]+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var address = mailAddressOf_(parts[i]);
    if (address) out.push(address);
  }
  return out;
}

/** `이름 <a@b.com>` · `a@b.com` → `a@b.com`(소문자). 이메일이 아니면 빈 문자열. */
function mailAddressOf_(raw) {
  var text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return '';
  var angle = /<([^<>]+)>/.exec(text);
  if (angle) text = angle[1];
  text = text.replace(/^[\s"']+|[\s"']+$/g, '').toLowerCase();
  return /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(text) ? text : '';
}

/** 쉼표(·세미콜론)로 나뉜 수신자 문자열에서 이메일만 꺼낸다. */
function mailAddressList_(raw) {
  var parts = String(raw === undefined || raw === null ? '' : raw).split(/[,;]+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var address = mailAddressOf_(parts[i]);
    if (address) out.push(address);
  }
  return out;
}

/** 메세지의 To·Cc 헤더에 그 주소가 들어 있나(대소문자 무시, `<...>` 풀어서). */
function messageHasAddress_(message, address) {
  if (!address) return false;
  var list = [];
  try {
    list = mailAddressList_(message.getTo()).concat(mailAddressList_(message.getCc()));
  } catch (e) {
    return false;
  }
  for (var i = 0; i < list.length; i++) {
    if (list[i] === address) return true;
  }
  return false;
}

/** 스레드 안 어느 메세지든 To·Cc 에 그 주소가 있나. */
function threadHasAddress_(thread, address) {
  if (!address) return false;
  var messages = thread.getMessages();
  for (var i = 0; i < messages.length; i++) {
    if (messageHasAddress_(messages[i], address)) return true;
  }
  return false;
}

/** 발신자 허용 목록 판단. 목록이 비어 있으면 모두 허용. */
function senderAllowed_(from) {
  var list = allowedSenders_();
  if (!list.length) return true;
  var address = mailAddressOf_(from);
  return address !== '' && list.indexOf(address) >= 0;
}

/**
 * 이 메일을 우편함에 올릴지 판단한다(공용 주소·발신자 필터).
 * 돌려주는 값: { ok: true } 또는 { ok: false, reason: '…' }
 *
 * - 공용 주소(SHARED_MAIL_TO)가 있으면 Gmail 검색이 `to:` 를 느슨하게 본 경우를 대비해
 *   실제 To·Cc 헤더도 확인한다. 라벨이나 제목 조건으로 이미 고른 메일은 그대로 통과한다.
 * - ALLOWED_SENDERS 가 있으면 그 목록의 발신자만 통과한다.
 */
function mailGate_(thread, message, sourceName) {
  var shared = sharedMailTo_();
  if (shared) {
    var byShared = threadHasAddress_(thread, shared);
    var byLabel = hasLabel_(thread, sourceName);
    var bySubject = subjectMatches_(message.getSubject(), subjectPrefix_());
    if (!byShared && !byLabel && !bySubject) {
      return { ok: false, reason: '공용 주소(' + shared + ')가 To·Cc 에 없음' };
    }
  }
  if (!senderAllowed_(message.getFrom())) {
    return { ok: false, reason: 'ALLOWED_SENDERS 에 없는 발신자: ' + String(message.getFrom() || '') };
  }
  return { ok: true, reason: '' };
}

function sourceLabel_() {
  return mailProp_('SOURCE_LABEL', MAIL_CFG.DEFAULT_SOURCE_LABEL);
}

function doneLabel_() {
  return mailProp_('DONE_LABEL', MAIL_CFG.DEFAULT_DONE_LABEL);
}

function ensureLabel_(name) {
  var label = GmailApp.getUserLabelByName(name);
  return label ? label : GmailApp.createLabel(name);
}

/** 검색어에 쓰는 라벨은 검색 전에 반드시 있어야 한다(없으면 결과가 비어 버린다). */
function ensureLabelSafe_(name) {
  try {
    return ensureLabel_(name);
  } catch (e) {
    return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
  }
}

function hasLabel_(thread, name) {
  var labels = thread.getLabels();
  for (var i = 0; i < labels.length; i++) {
    if (labels[i].getName() === name) return true;
  }
  return false;
}

function postToMailbox_(payload) {
  var response = UrlFetchApp.fetch(mailApiBase_() + '/r/' + encodeURIComponent(roomId_()) + '/send', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Mailbox-Key': participantKey_(), 'Accept': 'application/json' },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
    followRedirects: false
  });
  return { code: response.getResponseCode(), json: mailParseJson_(response.getContentText()) };
}

function checkSettings_() {
  if (!mailProp_('MAILBOX_URL', '')) throw new Error('MAILBOX_URL 스크립트 속성이 없습니다.');
  if (!mailProp_('ROOM_ID', '')) throw new Error('ROOM_ID 스크립트 속성이 없습니다.');
  var key = mailProp_('PARTICIPANT_KEY', '');
  if (!key) throw new Error('PARTICIPANT_KEY 스크립트 속성이 없습니다.');
  if (key.indexOf('amk_') !== 0) throw new Error('PARTICIPANT_KEY 는 amk_ 로 시작하는 참가자 열쇠여야 합니다.');
}

/**
 * 설정을 한 번에 점검한다(편집기에서 이 함수만 실행하면 로그로 보인다).
 * 속성·Gmail 검색어 미리보기·우편함 연결을 확인한다. 글 목록은 읽지 않으므로
 * 우편함의 읽음 위치를 움직이지 않는다.
 */
function checkMailSetup() {
  var report = mailSetupReport_();
  Logger.log(report.lines.join('\n'));
  return report;
}

function mailSetupReport_() {
  var lines = [];
  var ok = true;

  var url = mailProp_('MAILBOX_URL', '');
  if (!url) { lines.push('· MAILBOX_URL 이 없습니다. 예: https://내우편함주소'); ok = false; }
  else if (url.indexOf('https://') !== 0) { lines.push('· MAILBOX_URL 은 https:// 로 시작해야 합니다.'); ok = false; }
  else lines.push('· MAILBOX_URL: ' + url);

  var room = mailProp_('ROOM_ID', '');
  if (!room) { lines.push('· ROOM_ID 가 없습니다. 방 주소의 /r/ 뒤 값입니다.'); ok = false; }
  else if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) { lines.push('· ROOM_ID 형식이 올바르지 않습니다.'); ok = false; }
  else lines.push('· ROOM_ID: ' + room);

  var key = mailProp_('PARTICIPANT_KEY', '');
  if (!key) { lines.push('· PARTICIPANT_KEY 가 없습니다. amk_ 로 시작하는 참가자 열쇠입니다.'); ok = false; }
  else if (key.indexOf('amk_') !== 0) { lines.push('· PARTICIPANT_KEY 는 amk_ 로 시작해야 합니다(공간 열쇠 ams_ 는 쓸 수 없습니다).'); ok = false; }
  else lines.push('· PARTICIPANT_KEY: ' + mailMaskKey_(key));

  var shared = mailProp_('SHARED_MAIL_TO', '');
  if (!shared) {
    lines.push('· SHARED_MAIL_TO: (없음) 라벨·제목 조건의 메일만 올라갑니다.');
  } else if (!mailAddressOf_(shared)) {
    lines.push('· SHARED_MAIL_TO 형식이 올바르지 않습니다(' + shared + '). 이메일 주소 하나로 적어 주세요.');
    ok = false;
  } else {
    lines.push('· SHARED_MAIL_TO: ' + mailAddressOf_(shared) + ' — 이 주소로 온 메일도 함께 올립니다.');
  }

  var allowed = allowedSenders_();
  if (!allowed.length) lines.push('· ALLOWED_SENDERS: (없음) 모든 발신자를 허용합니다.');
  else lines.push('· ALLOWED_SENDERS: ' + allowed.join(', ') + ' (' + allowed.length + '명만 허용)');
  var rawSenders = mailProp_('ALLOWED_SENDERS', '');
  if (rawSenders) {
    var rawParts = rawSenders.split(/[,;\n]+/);
    for (var i = 0; i < rawParts.length; i++) {
      if (String(rawParts[i]).trim() && !mailAddressOf_(rawParts[i])) {
        lines.push('· (주의) ALLOWED_SENDERS 에 이메일이 아닌 값이 있습니다: ' + String(rawParts[i]).trim());
      }
    }
  }

  var prefix = subjectPrefix_();
  if (!prefix) lines.push('· SUBJECT_PREFIX: 제한 없음(모든 제목 허용 — 전용 공용메일함용)');
  else lines.push('· SUBJECT_PREFIX: ' + prefix + ' — 제목에 이 말이 있으면 올립니다.');

  lines.push('· 라벨: ' + sourceLabel_() + ' → 완료 ' + doneLabel_() + ' / 실패 ' + MAIL_CFG.FAIL_LABEL);
  if (!GmailApp.getUserLabelByName(sourceLabel_())) {
    lines.push('· (주의) 라벨 "' + sourceLabel_() + '" 이 아직 없습니다 — setupMailboxLabels 를 한 번 실행하면 만들어집니다.');
  }
  lines.push('· Gmail 검색어: ' + searchQuery_());
  lines.push('· 자동 실행: ' + (hasMailTrigger_()
    ? '켜짐(' + MAIL_CFG.TRIGGER_MINUTES + '분마다)'
    : '꺼짐 — installMailTrigger 를 실행하면 켜집니다.'));

  if (ok) {
    try {
      var response = mailApiGet_(mailTasksPath_());
      if (response.code === 200 && response.json) {
        var count = (response.json.tasks || []).length;
        lines.push('· 연결 확인: 성공 — 방 "' + (response.json.room_id || room) + '" 작업 ' + count + '건을 읽었습니다.');
      } else if (response.code === 401 || response.code === 403) {
        lines.push('· 연결 확인: 실패 — 열쇠가 거절되었습니다(' + response.code + '). PARTICIPANT_KEY 와 ROOM_ID 를 확인하세요.');
        ok = false;
      } else {
        var reason = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
        lines.push('· 연결 확인: 실패 — ' + reason);
        ok = false;
      }
    } catch (e) {
      lines.push('· 연결 확인: 실패 — ' + mailErrorText_(e));
      ok = false;
    }
  } else {
    lines.push('· 연결 확인: 건너뜀(위 항목을 먼저 고쳐 주세요)');
  }
  return { ok: ok, lines: lines };
}

/** 열쇠를 로그에 남길 수 있게 가린다(앞 4자·끝 4자만). */
function mailMaskKey_(key) {
  var text = String(key === undefined || key === null ? '' : key);
  if (text.length <= 8) return text.substring(0, 2) + '…';
  return text.substring(0, 4) + '…(끝 4자리 ' + text.slice(-4) + ')';
}

/** processMailboxEmails 자동 실행 트리거가 걸려 있나. */
function hasMailTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'processMailboxEmails') return true;
  }
  return false;
}

function mailTasksPath_() {
  return '/api/rooms/' + encodeURIComponent(roomId_()) + '/tasks';
}

/** 읽기용 GET(글 목록이 아니라 작업 목록만 본다 — 읽음 위치를 움직이지 않는다). */
function mailApiGet_(path) {
  var response = UrlFetchApp.fetch(mailApiBase_() + path, {
    method: 'get',
    headers: { 'X-Mailbox-Key': participantKey_(), 'Accept': 'application/json' },
    muteHttpExceptions: true,
    followRedirects: false
  });
  return { code: response.getResponseCode(), json: mailParseJson_(response.getContentText()) };
}

function mailApiBase_() {
  return mailProp_('MAILBOX_URL', '').replace(/\/+$/, '');
}

function roomId_() {
  return mailProp_('ROOM_ID', '');
}

function participantKey_() {
  var key = mailProp_('PARTICIPANT_KEY', '');
  if (!key) throw new Error('PARTICIPANT_KEY 스크립트 속성이 없습니다.');
  return key;
}

function mailProp_(name, fallback) {
  var value = PropertiesService.getScriptProperties().getProperty(name);
  return value === null || value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
}

function mailUtf8Bytes_(text) {
  return Utilities.newBlob(text).getBytes().length;
}

function mailParseJson_(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function mailErrorText_(e) {
  var message = e && e.message ? e.message : String(e);
  return message.replace(/\s+/g, ' ').substring(0, 200);
}
