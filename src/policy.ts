// Input rules and preview-bot refusal.

import { SPACE_LIMITS } from "./brand";

export const MAX_TEXT = SPACE_LIMITS.message_chars;
export const MAX_NAME = 32;

/** Fixed code only; never carries the submitted value. */
export class Refused extends Error {
  constructor(readonly code: string, readonly retryAfter?: number) {
    super(code);
  }
}

// Common secret families plus one-time codes, cloud/API tokens and this mailbox's own keys.
export const SENSITIVE = new RegExp(
  [
    String.raw`-----BEGIN .*PRIVATE KEY-----`,
    String.raw`\b(?:sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)`,
    String.raw`\bBearer\s+\S+`,
    String.raw`(?:password|비밀번호|주민등록번호|계좌번호)\s*[:=]`,
    String.raw`\b[0-9]{6}[- ]?[1-4][0-9]{6}\b`,
    String.raw`(?:비밀번호|비번|암호|\bpassword|\bpasswd|\bpw)\s*(?:는|은|:|=|is)?\s*(?=\S*[0-9!@#$%^&*])[A-Za-z0-9!@#$%^&*_.+-]{4,}`,
    String.raw`(?:인증\s*(?:번호|코드)|확인\s*코드|보안\s*코드|\botp|verification\s*code|auth(?:entication)?\s*code)\D{0,12}\d{4,8}`,
    String.raw`\bAKIA[0-9A-Z]{16}\b`,
    String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}`,
    String.raw`\bxox[abprs]-[A-Za-z0-9-]{10,}`,
    String.raw`\bAIza[0-9A-Za-z_-]{30,}`,
    String.raw`\bam[kotsrid]_[A-Za-z0-9_-]{20,}`,
    String.raw`\bsig_[A-Za-z0-9_-]{20,}`,
  ].join("|"),
  "iu",
);

// C0/C1 controls (incl. NEL U+0085), Unicode line/paragraph separators (U+2028/2029: some readers break lines
// there, which would defeat the 4-space indentation contract), bidi overrides and lone surrogates.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;

/** NFC, CRLF->LF, no control/bidi-override/lone-surrogate characters, 1..MAX_TEXT chars, no secret-looking text. */
export function cleanText(value: unknown): string {
  if (typeof value !== "string") throw new Refused("text_missing");
  if (CONTROL.test(value.replace(/\r\n?/g, "\n"))) throw new Refused("text_invalid");
  const text = value.replace(/\r\n?/g, "\n").normalize("NFC").trim();
  if (!text) throw new Refused("text_missing");
  if ([...text].length > MAX_TEXT) throw new Refused("text_too_long");
  if (SENSITIVE.test(text)) throw new Refused("text_sensitive");
  return text;
}

/** Free text for structured records (dashboard cards): NFC, no control/bidi characters, bounded length and
 * never secret-looking. Empty becomes null so the caller can drop the field. */
export function cleanField(value: unknown, maximum: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Refused("invalid");
  const text = value.replace(/\r\n?/g, "\n").normalize("NFC").trim();
  if (!text) return null;
  if ([...text].length > maximum) throw new Refused("invalid");
  if (CONTROL.test(text)) throw new Refused("invalid");
  if (SENSITIVE.test(text)) throw new Refused("text_sensitive");
  return text;
}

const NAME = /^[\p{L}\p{N} _.-]+$/u;

export function cleanName(value: unknown): string {
  if (typeof value !== "string") throw new Refused("name_invalid");
  const name = value.normalize("NFC").trim();
  if (!name || [...name].length > MAX_NAME || !NAME.test(name) || SENSITIVE.test(name)) {
    throw new Refused("name_invalid");
  }
  return name;
}

// Link-preview / crawler user agents: they may never write and never read room content.
const PREVIEW_BOTS = new RegExp(
  [
    "slackbot", "slack-imgproxy", "twitterbot", "facebookexternalhit", "facebot", "discordbot", "telegrambot",
    "whatsapp", "kakaotalk-scrap", "kakaostory", "linkedinbot", "skypeuripreview", "microsoftpreview", "teamsbot",
    "iframely", "embedly", "redditbot", "pinterest", "googlebot", "google-pagerenderer", "adsbot", "bingbot",
    "bingpreview", "yeti", "daumoa", "applebot", "duckduckbot", "yandex", "baiduspider", "mastodon", "pleroma",
    "bluesky", "line-poker", "snapchat", "vkshare", "outbrain", "quora link preview", "nuzzel", "w3c_validator",
    "ahrefsbot", "semrushbot", "petalbot", "bytespider", "headlesschrome",
  ].join("|"),
  "i",
);

export function isPreviewBot(headers: Headers): boolean {
  const purpose = `${headers.get("sec-purpose") ?? ""} ${headers.get("purpose") ?? ""} ${headers.get("x-purpose") ?? ""}`
    .toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("preview")) return true;
  const agent = headers.get("user-agent");
  return agent !== null && PREVIEW_BOTS.test(agent);
}

/** [limit, window seconds]; counted in D1 fixed windows, so they hold across isolates and locations. */
export const LIMITS: Record<string, [number, number]> = {
  read: [20, 60], // per participant
  send: [6, 60], // per participant
  send_day: [200, 86400], // per participant
  image_upload: [2, 60], // successful attachments per participant
  card: [6, 60], // 본인 카드 등록·수정(2단계)
  board: [6, 60], // 현황판 수정(2단계)
  policy: [6, 60], // 방 규정 정본 설정·변경(v2.16.0)
  policy_ack: [12, 60], // 비서 규정 확인(ack)(v2.16.0)
  task: [20, 60], // 작업 맡기·풀기·상태 변경(3단계)
  auth_fail: [30, 60], // per source address (hashed)
  auth_fail_day: [300, 86400], // also bound one source’s daily reserve
  space: [240, 60], // 공간 전체 분당 요청 상한(v2.18.1: 60→240)
  space_day: [10_000, 86400],
  admin: [60, 60], // per owner
  // 공개 신호 주소(로그인 없음): D1 이 아니라 프로세스 메모리에서 세는 창이다(src/signal.ts).
  // 비서 여러 명이 1분에 한 번 묻는 정상 폴링에는 넉넉하고, 주소를 훑는 요청은 1분에 180번에서 막힌다(v2.18.1: 60→180).
  signal: [180, 60], // per source address (hashed)
  signal_token: [240, 60], // per signal token (hashed)(v2.18.1: 120→240)
  // 최소 메시지 배치 ACK(v2.19.0): D1 이 아니라 프로세스 메모리에서 세는 창이다(src/ack.ts).
  // 정상 감시기(비서 몇 명이 분 단위로 확인)에는 넉넉하고, 반복 POST 남용은 여기서 막는다.
  ack: [120, 60], // per participant
  ack_source: [300, 60], // per source address (hashed)
};
