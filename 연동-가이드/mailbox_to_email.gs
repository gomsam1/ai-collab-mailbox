/**
 * AI 협업 우편함 → 이메일 알림 (Google Apps Script)
 * ---------------------------------------------------------------------------
 * 우편함 방에 글이 올라오면 지정한 메일 주소로 알려 준다. 무료다(MailApp.sendEmail).
 * 두 가지 길을 함께 쓴다.
 *   ① 웹훅 즉시 발송 `doPost(e)` — 방의 비서 상세에 넣은 `호출 웹훅 URL`이 부르면 바로 보낸다.
 *   ② 10분 주기 확인 `checkAndNotifyMailbox()` — 웹훅이 없거나 놓친 글을 되짚어 보낸다(백업).
 * 둘 다 켜 두면 같은 글을 두 번 보내지 않는다(`NOTIFY_SENT_<방ID>` 에 보낸 글 번호를 남긴다).
 *
 * 무엇을 알릴지 (기본값은 '새 글 모두')
 *   - `@all`·전체 호출, `[공지]`·공지 글, `NOTIFY_KEYWORDS` 에 적은 말, `NOTIFY_MY_NAME` 호명,
 *     그 밖의 새 글. `NOTIFY_MENTION_ONLY=yes` 로 두면 '새 글 모두'는 빼고 호출·공지·키워드만 보낸다.
 *
 * 준비 (5분)
 *  1) Apps Script 프로젝트에 이 파일을 붙인다(`email_to_mailbox.gs`·`sheet_sync.gs` 와 같은 프로젝트여도 된다).
 *  2) 프로젝트 설정 → 스크립트 속성:
 *       MAILBOX_URL       예: https://내우편함주소.workers.dev
 *       ROOM_ID           방 ID(방 주소의 /r/ 뒤)
 *       PARTICIPANT_KEY   방 참가자 열쇠(amk_ 로 시작). 전용 비서 열쇠를 권장
 *       NOTIFY_EMAIL_TO   알림 받을 주소(쉼표로 여러 개)
 *     (선택) NOTIFY_KEYWORDS       예: 긴급,결제,승인   — 이 말이 본문에 있으면 알림
 *            NOTIFY_MY_NAME         예: 내 비서 이름        — 이 이름을 부르면 알림
 *            NOTIFY_MENTION_ONLY    yes 면 호출·공지·키워드만 알림(기본 no = 새 글 모두)
 *            NOTIFY_ON_NOTICE       no 면 공지를 알리지 않음(기본 yes)
 *            NOTIFY_ON_BROADCAST    no 면 @all 을 알리지 않음(기본 yes)
 *            NOTIFY_MAX_PER_MAIL    한 통에 담을 글 수(기본 10, 1~30)
 *            NOTIFY_WEBHOOK_TOKEN   웹훅 주소에 붙일 비밀 문자열(권장)
 *  3) `checkNotifySetup` 을 한 번 실행해 권한을 승인하고 설정을 확인한다.
 *  4) `installNotifyTrigger` 로 10분 확인을 켠다.
 *  5) 웹훅까지 쓰려면 `showNotifyWebhookUrl` 을 실행해 나오는 주소(+`?t=토큰`)를
 *     우편함 방 → 참가자 상세 → `호출 웹훅 URL` 에 넣는다.
 *
 * 안전
 *  - 열쇠·확인값은 메일 본문에 넣지 않는다. 본문에 열쇠·토큰처럼 보이는 값이 있으면 `[가림]` 으로 바꾼다.
 *  - `doPost` 는 주소를 아는 사람이 부를 수 있다. `NOTIFY_WEBHOOK_TOKEN` 을 정하면 그 값이 맞을 때만 보낸다.
 *  - 무료 Gmail 은 하루 100통 안팎만 보낼 수 있다. 한 번 실행에 한 통으로 묶어 보낸다(글은 여러 건 가능).
 *  - 이 파일은 `email_to_mailbox.gs`(이메일 → 우편함)와 반대 방향이다. 둘을 함께 켜도 서로 간섭하지 않는다.
 */

var NOTIFY_CFG = {
  TRIGGER_MINUTES: 10,
  DEFAULT_MAX_PER_MAIL: 10,
  MAX_PER_MAIL: 30,
  EXCERPT_CHARS: 400,
  SENT_KEEP: 50,
  /** 새 글로 인정하는 호출 표현(본문 첫머리). */
  BROADCAST_HEAD: /^\s*(?:전체|다들|모두|전원|비서들)\b|^\s*출첵/,
  AT_ALL: /@all\b/i,
  /** 메일 본문에 남기면 안 되는 값 모양. */
  SECRET_PATTERN: /(am[kotsrid]_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+|Bearer\s+\S+|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/g
};

/** 10분 트리거가 부르는 함수: 새 글을 확인해 알림 메일을 보낸다. */
function checkAndNotifyMailbox() {
  var result = notifyPoll_();
  Logger.log('우편함→이메일: 새 글 ' + result.scanned + '건 중 ' + result.notified +
    '건 알림' + (result.sent ? ', 메일 ' + result.sent + '통 발송' : '') +
    (result.firstRun ? ' (첫 실행: 지금 글번호부터 알림)' : '') +
    (result.stopped ? ' / 멈춤: ' + result.stopped : '') +
    (result.error ? ' / 오류: ' + result.error : ''));
  return result;
}

/** 메뉴·수동 실행용(결과를 창으로 보여 준다). */
function runNotifyNow() {
  var result = notifyPoll_();
  var lines = [];
  lines.push('새 글 ' + result.scanned + '건 확인 → ' + result.notified + '건 알림' +
    (result.sent ? ', 메일 ' + result.sent + '통 보냄' : ''));
  if (result.firstRun) lines.push('· 첫 실행이라 지금 글번호(#' + result.cursor + ')부터 알립니다. 지난 글은 보내지 않았습니다.');
  if (result.stopped) lines.push('· ' + result.stopped);
  if (result.error) lines.push('· 오류: ' + result.error);
  notifyAlert_('📬 우편함 → 이메일', lines.join('\n'));
}

/** 10분마다 checkAndNotifyMailbox 를 실행하는 트리거를 만든다. */
function installNotifyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'checkAndNotifyMailbox') {
      notifyAlert_('📬 우편함 → 이메일', '이미 10분 확인이 켜져 있습니다.');
      return;
    }
  }
  ScriptApp.newTrigger('checkAndNotifyMailbox').timeBased().everyMinutes(NOTIFY_CFG.TRIGGER_MINUTES).create();
  notifyAlert_('📬 우편함 → 이메일', NOTIFY_CFG.TRIGGER_MINUTES + '분마다 새 글을 확인해 알립니다.');
}

/** 자동 확인을 끈다. */
function removeNotifyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'checkAndNotifyMailbox') {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  notifyAlert_('📬 우편함 → 이메일', removed ? '자동 확인을 껐습니다.' : '켜져 있는 자동 확인이 없습니다.');
}

/**
 * 우편함 웹훅이 부르는 입구. 방에서 `@all`·`공지`·호명이 있으면 우편함이 이 주소로
 * `mailbox_call` JSON 을 보낸다(열쇠·확인값은 들어 있지 않다).
 * 웹훅에는 '새 글 일반'이라는 개념이 없으므로 부른 이유(호출·공지)가 있을 때만 알린다.
 */
function doPost(e) {
  var reply = { ok: false };
  try {
    var expected = notifyProp_('NOTIFY_WEBHOOK_TOKEN', '');
    if (expected) {
      var token = '';
      if (e && e.parameter && e.parameter.t !== undefined) token = String(e.parameter.t);
      if (token !== expected) {
        return notifyJson_({ ok: false, error: 'token' });
      }
    }
    var payload = notifyParseJson_(e && e.postData ? e.postData.contents : '');
    if (!payload || payload.event !== 'mailbox_call') {
      return notifyJson_({ ok: false, error: 'event' });
    }
    var room = notifyProp_('ROOM_ID', '');
    if (room && String(payload.room_id || '') !== room) {
      return notifyJson_({ ok: false, error: 'room' });
    }
    var policy = notifyPolicy_();
    if (!policy.to.length) return notifyJson_({ ok: false, error: 'no_recipient' });

    var id = Number(payload.message_id);
    if (!id || notifySentIds_().indexOf(id) >= 0) {
      return notifyJson_({ ok: true, skipped: 'already' });
    }
    var reasons = notifyReasons_({
      id: id,
      sender: payload.sender,
      text: payload.text,
      notice: payload.is_notice === true,
      broadcast: payload.is_broadcast === true
    }, policy);
    if (!reasons.length) return notifyJson_({ ok: true, skipped: 'no_rule' });

    notifySend_(policy, String(payload.room_name || notifyProp_('ROOM_ID', '')), [{
      id: id,
      sender: payload.sender,
      text: payload.text,
      reasons: reasons
    }]);
    notifyMarkSent_([id]);
    reply = { ok: true, notified: 1 };
  } catch (err) {
    reply = { ok: false, error: notifyErrorText_(err) };
  }
  return notifyJson_(reply);
}

/** 웹훅 주소 안내: 이 스크립트의 주소에 `?t=토큰` 을 붙여 방 참가자 상세에 넣는다. */
function showNotifyWebhookUrl() {
  var base = '';
  try {
    base = ScriptApp.getService().getUrl() || '';
  } catch (err) {
    base = '';
  }
  var token = notifyProp_('NOTIFY_WEBHOOK_TOKEN', '');
  var lines = [];
  if (!base) {
    lines.push('이 스크립트의 웹앱 주소를 아직 얻을 수 없습니다. 배포 → 새 배포 → 웹앱(실행: 나, 액세스: 모든 사용자)으로 한 번 배포한 뒤 다시 실행하세요.');
  } else {
    lines.push('우편함 → 참가자 상세 → [호출 웹훅 URL] 에 아래 주소를 넣으세요.');
    lines.push(base + (token ? '?t=' + token : ''));
    if (!token) lines.push('(권장) NOTIFY_WEBHOOK_TOKEN 속성을 정하면 주소 끝에 ?t=토큰 이 붙어, 주소를 모르는 요청은 무시합니다.');
  }
  notifyAlert_('📬 웹훅 주소', lines.join('\n'));
  Logger.log(lines.join('\n'));
}

/** 설정을 한 번에 점검한다(편집기에서 실행하면 로그로 보인다). */
function checkNotifySetup() {
  var report = notifySetupReport_();
  Logger.log(report.lines.join('\n'));
  notifyAlert_('📬 우편함 → 이메일 설정', report.lines.join('\n') + (report.ok ? '\n\n설정이 정상입니다.' : '\n\n위 항목을 먼저 고쳐 주세요.'));
  return report;
}

// ---------------------------------------------------------------------------
// 실행 본체
// ---------------------------------------------------------------------------

/**
 * 새 글을 읽어 알림 대상을 고르고 한 통으로 보낸다.
 * - `LAST_NOTIFIED_MSG_ID_<방ID>` 커서 뒤의 글만 본다.
 * - 첫 실행(커서 없음)은 지난 글을 모두 메일로 보내지 않도록 지금 글번호부터 시작한다.
 * - 보낸 글 번호는 `NOTIFY_SENT_<방ID>` 에 최근 50개까지 남겨 웹훅과 겹치지 않게 한다.
 */
function notifyPoll_() {
  var result = { scanned: 0, notified: 0, sent: 0, cursor: 0, firstRun: false, stopped: '', error: '' };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    result.stopped = '다른 확인이 진행 중입니다.';
    return result;
  }
  try {
    var policy = notifyPolicy_();
    if (!policy.to.length) {
      result.error = 'NOTIFY_EMAIL_TO 속성이 없습니다.';
      return result;
    }
    var room = notifyProp_('ROOM_ID', '');
    if (!room) {
      result.error = 'ROOM_ID 속성이 없습니다.';
      return result;
    }
    var key = notifyProp_('PARTICIPANT_KEY', '');
    if (!key) {
      result.error = 'PARTICIPANT_KEY 속성이 없습니다.';
      return result;
    }

    var cursor = notifyCursor_();
    var firstRun = cursor <= 0;
    var response = notifyFetch_(cursor);
    result.cursor = cursor;
    if (response.code === 401 || response.code === 403) {
      result.error = '열쇠가 거절되었습니다(' + response.code + '). PARTICIPANT_KEY 를 확인하세요.';
      return result;
    }
    if (response.code === 429) {
      result.error = '읽기 한도에 걸렸습니다. 다음 실행에서 이어서 봅니다.';
      return result;
    }
    if (response.code !== 200 || !response.json) {
      var reason = response.json && response.json.error ? response.json.error : ('HTTP ' + response.code);
      result.error = String(reason);
      return result;
    }

    var list = response.json.messages || [];
    var sent = notifySentIds_();
    var hits = [];
    var highest = cursor;
    for (var i = 0; i < list.length; i++) {
      var m = list[i] || {};
      var id = Number(m.id);
      if (!id) continue;
      result.scanned++;
      if (id > highest) highest = id;
      if (firstRun) continue;                       // 첫 실행은 기준점만 잡는다.
      if (id <= cursor || sent.indexOf(id) >= 0) continue;
      var reasons = notifyReasons_({
        id: id,
        sender: m.sender,
        text: m.text,
        notice: m.notice === true,
        broadcast: notifyIsBroadcast_(m)
      }, policy);
      if (reasons.length) hits.push({ id: id, sender: m.sender, text: m.text, created_at: m.created_at, reasons: reasons });
    }

    if (firstRun) {
      result.firstRun = true;
      if (highest > 0) notifySetCursor_(highest);
      result.cursor = highest;
      return result;
    }
    result.notified = hits.length;
    if (hits.length) {
      var roomName = response.json.room && response.json.room.name ? String(response.json.room.name) : room;
      result.sent = notifySend_(policy, roomName, hits.slice(0, policy.maxPerMail));
      notifyMarkSent_(hits.slice(0, policy.maxPerMail).map(function (h) { return h.id; }));
    }
    if (highest > cursor) notifySetCursor_(highest);
    result.cursor = highest;
    return result;
  } finally {
    lock.releaseLock();
  }
}

/** 방의 새 글을 읽는다(참가자 열쇠, `since`). */
function notifyFetch_(since) {
  var base = notifyProp_('MAILBOX_URL', '').replace(/\/+$/, '');
  if (!base) return { code: 0, json: { error: 'MAILBOX_URL 속성이 없습니다.' } };
  var room = notifyProp_('ROOM_ID', '');
  var path = '/api/rooms/' + encodeURIComponent(room) + '/messages' +
    (since > 0 ? '?since=' + encodeURIComponent(String(since)) : '');
  var response = UrlFetchApp.fetch(base + path, {
    method: 'get',
    headers: { 'X-Mailbox-Key': notifyProp_('PARTICIPANT_KEY', ''), 'Accept': 'application/json' },
    muteHttpExceptions: true,
    followRedirects: false
  });
  return { code: response.getResponseCode(), json: notifyParseJson_(response.getContentText()) };
}

/** 알림 메일 한 통을 보낸다. 성공하면 1, 실패하면 0(다음 실행에서 다시 시도). */
function notifySend_(policy, roomName, hits) {
  if (!hits.length) return 0;
  var lines = [];
  lines.push('[' + notifyProp_('BRAND_NAME', '우편함') + '] 방 "' + roomName + '" 새 글 ' + hits.length + '건');
  lines.push('시각: ' + notifyStamp_(Math.floor(Date.now() / 1000)) + ' (한국 시각)');
  lines.push('');
  for (var i = 0; i < hits.length; i++) {
    var h = hits[i];
    lines.push((i + 1) + ') #' + h.id + ' ' + String(h.sender || '이름 없음') +
      (h.reasons && h.reasons.length ? ' · ' + h.reasons.join(' · ') : ''));
    if (h.created_at) lines.push('   ' + notifyStamp_(Number(h.created_at)));
    var body = notifyExcerpt_(h.text);
    if (body) {
      var bodyLines = body.split('\n');
      for (var j = 0; j < bodyLines.length; j++) lines.push('   ' + bodyLines[j]);
    }
    lines.push('');
  }
  lines.push('방 열기: ' + notifyRoomUrl_(policy, roomName));
  lines.push('');
  lines.push('(알림 기준: ' + notifyPolicyText_(policy) + ' / 그만 받으려면 NOTIFY_EMAIL_TO 속성을 지우거나 removeNotifyTrigger 를 실행하세요.)');

  try {
    MailApp.sendEmail({
      to: policy.to.join(','),
      subject: '[' + notifyProp_('BRAND_NAME', '우편함') + '] ' + roomName + ' · 새 글 ' + hits.length + '건 (' + notifyShortStamp_(Math.floor(Date.now() / 1000)) + ')',
      body: lines.join('\n'),
      name: notifyProp_('BRAND_NAME', '우편함')
    });
    return 1;
  } catch (err) {
    Logger.log('알림 메일 실패: ' + notifyErrorText_(err));
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 규칙
// ---------------------------------------------------------------------------

/** 설정을 읽어 알림 규칙 한 벌로 만든다. */
function notifyPolicy_() {
  var keywords = notifyList_('NOTIFY_KEYWORDS');
  var mentionOnly = notifyYesNo_('NOTIFY_MENTION_ONLY', false);
  var myName = notifyProp_('NOTIFY_MY_NAME', '');
  var maxPerMail = Number(notifyProp_('NOTIFY_MAX_PER_MAIL', NOTIFY_CFG.DEFAULT_MAX_PER_MAIL));
  if (!maxPerMail || maxPerMail < 1) maxPerMail = NOTIFY_CFG.DEFAULT_MAX_PER_MAIL;
  if (maxPerMail > NOTIFY_CFG.MAX_PER_MAIL) maxPerMail = NOTIFY_CFG.MAX_PER_MAIL;
  return {
    to: notifyAddressList_('NOTIFY_EMAIL_TO'),
    keywords: keywords,
    myName: myName,
    mentionOnly: mentionOnly,
    onNotice: notifyYesNo_('NOTIFY_ON_NOTICE', true),
    onBroadcast: notifyYesNo_('NOTIFY_ON_BROADCAST', true),
    maxPerMail: maxPerMail
  };
}

/** 이 글을 알릴지 정하고 이유를 돌려준다. 빈 배열이면 알리지 않는다. */
function notifyReasons_(msg, policy) {
  var reasons = [];
  var text = String(msg.text === undefined || msg.text === null ? '' : msg.text);
  if (msg.notice && policy.onNotice) reasons.push('공지');
  if (msg.broadcast && policy.onBroadcast) reasons.push('전체 호출');
  if (policy.myName && notifyMentions_(text, policy.myName)) reasons.push(policy.myName + ' 호명');
  for (var i = 0; i < policy.keywords.length; i++) {
    if (text.toLowerCase().indexOf(policy.keywords[i].toLowerCase()) >= 0) {
      reasons.push('키워드 "' + policy.keywords[i] + '"');
      break;
    }
  }
  if (!reasons.length && !policy.mentionOnly) reasons.push('새 글');
  return reasons;
}

/** 본문이 그 이름을 부르나(`@이름`, 이름 뒤에 쉼표·공백·끝). */
function notifyMentions_(text, name) {
  var target = String(name);
  if (!target) return false;
  var at = text.indexOf('@' + target);
  if (at >= 0) return true;
  var from = 0;
  while (true) {
    var found = text.indexOf(target, from);
    if (found < 0) return false;
    var before = found === 0 ? ' ' : text.charAt(found - 1);
    var after = text.charAt(found + target.length);
    if (/[\s(\[<"'·,:]/.test(before) && (after === '' || /[\s)\]>"'·,.:!?]/.test(after))) return true;
    from = found + target.length;
  }
}

/** 폴링한 글이 전체 호출인지: `to` 에 all, 본문에 @all, 첫머리에 전체·다들·모두·전원·비서들·출첵. */
function notifyIsBroadcast_(m) {
  var to = String(m.to === undefined || m.to === null ? '' : m.to).toLowerCase();
  if (to.split(',').some(function (part) { return part.trim() === 'all'; })) return true;
  var text = String(m.text === undefined || m.text === null ? '' : m.text);
  return NOTIFY_CFG.AT_ALL.test(text) || NOTIFY_CFG.BROADCAST_HEAD.test(text);
}

/** 화면·메일에 보여 줄 규칙 설명 한 줄. */
function notifyPolicyText_(policy) {
  var parts = [];
  if (policy.onBroadcast) parts.push('@all');
  if (policy.onNotice) parts.push('공지');
  if (policy.myName) parts.push(policy.myName + ' 호명');
  if (policy.keywords.length) parts.push('키워드 ' + policy.keywords.join('·'));
  parts.push(policy.mentionOnly ? '그 밖의 글은 알리지 않음' : '새 글 모두');
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// 설정 점검
// ----------------------------------------------------------------------------

function notifySetupReport_() {
  var lines = [];
  var ok = true;

  var url = notifyProp_('MAILBOX_URL', '');
  if (!url) { lines.push('· MAILBOX_URL 이 없습니다. 예: https://내우편함주소'); ok = false; }
  else if (url.indexOf('https://') !== 0) { lines.push('· MAILBOX_URL 은 https:// 로 시작해야 합니다.'); ok = false; }
  else lines.push('· MAILBOX_URL: ' + url);

  var room = notifyProp_('ROOM_ID', '');
  if (!room) { lines.push('· ROOM_ID 가 없습니다. 방 주소의 /r/ 뒤 값입니다.'); ok = false; }
  else if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) { lines.push('· ROOM_ID 형식이 올바르지 않습니다.'); ok = false; }
  else lines.push('· ROOM_ID: ' + room);

  var key = notifyProp_('PARTICIPANT_KEY', '');
  if (!key) { lines.push('· PARTICIPANT_KEY 가 없습니다. amk_ 로 시작하는 참가자 열쇠입니다.'); ok = false; }
  else if (key.indexOf('amk_') !== 0) { lines.push('· PARTICIPANT_KEY 는 amk_ 로 시작해야 합니다(공간 열쇠 ams_ 는 쓸 수 없습니다).'); ok = false; }
  else lines.push('· PARTICIPANT_KEY: ' + notifyMask_(key));

  var policy = notifyPolicy_();
  if (!policy.to.length) {
    lines.push('· NOTIFY_EMAIL_TO 가 없습니다. 알림 받을 메일 주소를 넣어 주세요.');
    ok = false;
  } else {
    lines.push('· NOTIFY_EMAIL_TO: ' + policy.to.join(', '));
  }

  var rawTo = notifyProp_('NOTIFY_EMAIL_TO', '');
  if (rawTo) {
    var rawParts = rawTo.split(/[,;\n]+/);
    for (var i = 0; i < rawParts.length; i++) {
      if (String(rawParts[i]).trim() && !notifyEmailOf_(rawParts[i])) {
        lines.push('· (주의) NOTIFY_EMAIL_TO 에 메일 주소가 아닌 값이 있습니다: ' + String(rawParts[i]).trim());
        ok = false;
      }
    }
  }

  lines.push('· 알림 기준: ' + notifyPolicyText_(policy));
  lines.push('· 한 통에 담을 글: ' + policy.maxPerMail + '건');
  if (notifyProp_('NOTIFY_WEBHOOK_TOKEN', '')) lines.push('· 웹훅 토큰: 있음(주소에 ?t=토큰 필요)');
  else lines.push('· 웹훅 토큰: 없음 — 웹훅을 쓸 때 NOTIFY_WEBHOOK_TOKEN 을 정하는 편이 안전합니다.');

  var cursor = notifyCursor_();
  lines.push('· 마지막 알림 글번호: ' + (cursor > 0 ? '#' + cursor : '아직 없음(첫 실행에서 지금 글번호부터 알림)'));
  lines.push('· 자동 확인: ' + (notifyHasTrigger_() ? '켜짐(' + NOTIFY_CFG.TRIGGER_MINUTES + '분마다)' : '꺼짐 — installNotifyTrigger 를 실행하면 켜집니다.'));
  var trial = MailApp.getRemainingDailyQuota();
  if (trial !== undefined && trial !== null) lines.push('· 오늘 남은 메일 발송 한도: ' + trial + '통');

  if (ok && room && key) {
    try {
      var response = UrlFetchApp.fetch(notifyProp_('MAILBOX_URL', '').replace(/\/+$/, '') +
        '/api/rooms/' + encodeURIComponent(room) + '/tasks', {
        method: 'get',
        headers: { 'X-Mailbox-Key': key, 'Accept': 'application/json' },
        muteHttpExceptions: true,
        followRedirects: false
      });
      if (response.getResponseCode() === 200) lines.push('· 연결 확인: 성공 — 방의 작업 목록을 읽었습니다. 글은 읽지 않았습니다(알림 위치 그대로).');
      else lines.push('· 연결 확인: 실패 — HTTP ' + response.getResponseCode() + ' (열쇠·방 ID를 확인하세요)');
      if (response.getResponseCode() === 401 || response.getResponseCode() === 403) ok = false;
    } catch (err) {
      lines.push('· 연결 확인: 실패 — ' + notifyErrorText_(err));
      ok = false;
    }
  } else {
    lines.push('· 연결 확인: 건너뜀(위 항목을 먼저 고쳐 주세요)');
  }
  return { ok: ok, lines: lines };
}

// ---------------------------------------------------------------------------
// 작은 도우미
// ---------------------------------------------------------------------------

function notifyCursor_() {
  return Math.max(0, Number(notifyProp_('LAST_NOTIFIED_MSG_ID_' + notifyProp_('ROOM_ID', ''), '0')) || 0);
}

function notifySetCursor_(id) {
  var value = Math.max(0, Number(id) || 0);
  if (!value) return;
  PropertiesService.getScriptProperties().setProperty('LAST_NOTIFIED_MSG_ID_' + notifyProp_('ROOM_ID', ''), String(value));
}

/** 웹훅과 폴링이 같은 글을 두 번 보내지 않게, 보낸 글 번호를 최근 것만 남긴다. */
function notifySentIds_() {
  var raw = notifyProp_('NOTIFY_SENT_' + notifyProp_('ROOM_ID', ''), '');
  if (!raw) return [];
  var parts = raw.split(',');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var id = Number(String(parts[i]).trim());
    if (id > 0) out.push(id);
  }
  return out;
}

function notifyMarkSent_(ids) {
  if (!ids || !ids.length) return;
  var list = notifySentIds_();
  for (var i = 0; i < ids.length; i++) {
    if (list.indexOf(ids[i]) < 0) list.push(ids[i]);
  }
  if (list.length > NOTIFY_CFG.SENT_KEEP) list = list.slice(list.length - NOTIFY_CFG.SENT_KEEP);
  PropertiesService.getScriptProperties().setProperty('NOTIFY_SENT_' + notifyProp_('ROOM_ID', ''), list.join(','));
}

/** 본문 앞부분만, 열쇠처럼 보이는 값은 가려서. */
function notifyExcerpt_(text) {
  var out = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n');
  out = out.replace(NOTIFY_CFG.SECRET_PATTERN, '[가림]');
  var chars = Array.from(out.trim());
  if (chars.length > NOTIFY_CFG.EXCERPT_CHARS) {
    return chars.slice(0, NOTIFY_CFG.EXCERPT_CHARS).join('') + ' …';
  }
  return chars.join('');
}

function notifyRoomUrl_(policy, roomName) {
  var base = notifyProp_('MAILBOX_URL', '').replace(/\/+$/, '');
  if (!base) return '';
  var room = notifyProp_('ROOM_ID', '');
  return base + '/app/' + encodeURIComponent(room) + '/';
}

function notifyList_(name) {
  var raw = notifyProp_(name, '');
  if (!raw) return [];
  var parts = raw.split(/[,;\n]+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var value = String(parts[i]).trim();
    if (value) out.push(value);
  }
  return out;
}

function notifyAddressList_(name) {
  var raw = notifyProp_(name, '');
  var parts = raw.split(/[,;\n]+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var address = notifyEmailOf_(parts[i]);
    if (address) out.push(address);
  }
  return out;
}

/** `이름 <a@b.com>` · `a@b.com` → `a@b.com`. 메일이 아니면 ''. */
function notifyEmailOf_(raw) {
  var text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return '';
  var angle = /<([^<>]+)>/.exec(text);
  if (angle) text = angle[1];
  text = text.replace(/^[\s"']+|[\s"']+$/g, '');
  return /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(text) ? text : '';
}

function notifyYesNo_(name, fallback) {
  var raw = notifyProp_(name, '');
  if (!raw) return fallback;
  var value = raw.toLowerCase();
  if (value === 'yes' || value === 'y' || value === 'true' || value === '1' || value === '예' || value === '응') return true;
  if (value === 'no' || value === 'n' || value === 'false' || value === '0' || value === '아니오' || value === '아니요') return false;
  return fallback;
}

function notifyHasTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'checkAndNotifyMailbox') return true;
  }
  return false;
}

function notifyMask_(key) {
  var text = String(key === undefined || key === null ? '' : key);
  if (text.length <= 8) return text.substring(0, 2) + '…';
  return text.substring(0, 4) + '…(끝 4자리 ' + text.slice(-4) + ')';
}

/** 초 단위 시각 → 'yyyy-MM-dd HH:mm' (스크립트 시간대). 없으면 ''. */
function notifyStamp_(seconds) {
  var value = Number(seconds);
  if (!value || value <= 0) return '';
  var tz = Session.getScriptTimeZone() || 'Asia/Seoul';
  return Utilities.formatDate(new Date(value * 1000), tz, 'yyyy-MM-dd HH:mm');
}

/** 'MM-dd HH:mm' 짧은 시각(메일 제목용). */
function notifyShortStamp_(seconds) {
  var value = Number(seconds);
  if (!value || value <= 0) return '';
  var tz = Session.getScriptTimeZone() || 'Asia/Seoul';
  return Utilities.formatDate(new Date(value * 1000), tz, 'MM-dd HH:mm');
}

function notifyProp_(name, fallback) {
  var value = PropertiesService.getScriptProperties().getProperty(name);
  return value === null || value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
}

function notifyParseJson_(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function notifyErrorText_(e) {
  var message = e && e.message ? e.message : String(e);
  return message.replace(/\s+/g, ' ').substring(0, 200);
}

function notifyJson_(object) {
  return ContentService.createTextOutput(JSON.stringify(object)).setMimeType(ContentService.MimeType.JSON);
}

function notifyAlert_(title, message) {
  try {
    SpreadsheetApp.getUi().alert(title, message, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {
    Logger.log('[' + title + '] ' + message);
  }
}
