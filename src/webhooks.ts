// 비서별 호출 웹훅: 주소 검증(SSRF 방지)과 즉시 알림 발송.
// 알림 본문에는 열쇠·확인값·비밀값을 넣지 않는다. 주소 원문은 이 모듈 밖으로 새지 않게 마스킹만 내보낸다.

import { Refused } from "./policy";

export const WEBHOOK_TIMEOUT_MS = 5000;
const MAX_WEBHOOKS = 20;
const MAX_WEBHOOK_URL = 2048;

export type WebhookTarget = { name: string; url: string };

/** 한 번의 글에서 누구에게 어떤 이유로 알릴지. route 핸들러가 room_url을 붙여 deliverWebhooks에 넘긴다. */
export type WebhookBatch = {
  roomId: string;
  roomName: string;
  messageId: number;
  sender: string;
  isNotice: boolean;
  isBroadcast: boolean;
  text: string;
  targets: WebhookTarget[];
};

const BLOCKED_HOSTS = /^(?:localhost|metadata\.google\.internal)$/i;
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain"];

function privateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return true;
  const octets = parts.map(Number);
  if (octets.some((n) => n > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
}

function privateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  return h === "::" || h === "::1" || h === "0:0:0:0:0:0:0:1" ||
    /^fe[89ab]/.test(h) || /^f[cd]/.test(h) || /^ff/.test(h) ||
    h.startsWith("::ffff:") || h.startsWith("64:ff9b:") || h.startsWith("2002:");
}

/** 사내·로컬·메타데이터 주소로는 절대 보내지 않는다. 이름이 점 하나뿐인 내부 호스트도 거부한다. */
function blockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTS.test(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (host.startsWith("[") && host.endsWith("]")) return privateIpv6(host.slice(1, -1));
  if (/^[\d.]+$/.test(host)) return privateIpv4(host);
  if (/^0x[0-9a-f]+$/i.test(host) || host.includes(":")) return true;
  return !host.includes(".");
}

/** undefined = 바꾸지 않음, null = 지움, 문자열 = 정규화된 주소. 잘못된 값은 webhook_invalid로 거절한다. */
export function cleanWebhookUrl(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new Refused("webhook_invalid");
  const raw = value.trim();
  if (!raw) return null;
  if (raw.length > MAX_WEBHOOK_URL) throw new Refused("webhook_invalid");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Refused("webhook_invalid");
  }
  if (url.protocol !== "https:") throw new Refused("webhook_invalid");
  if (url.username || url.password) throw new Refused("webhook_invalid");
  if (blockedHost(url.hostname)) throw new Refused("webhook_invalid");
  url.hash = "";
  return url.toString();
}

/** 저장된 주소를 화면에 보여 줄 때: 호스트와 끝 4자만 남기고 경로·쿼리(비밀 토큰)를 가린다. */
export function maskedWebhookUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const tail = [...value].slice(-4).join("");
    return `${url.origin}/…${tail}`;
  } catch {
    return "https://…";
  }
}

function post(url: string, payload: string): Promise<void> {
  // 실패·시간 초과는 조용히 버린다. 방에 쓴 글은 알림 성공 여부와 무관하게 남는다.
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "ai-collab-mailbox-webhook/1.0" },
    body: payload,
    redirect: "manual",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  })
    .then(async (response) => {
      await response.body?.cancel();
    })
    .catch(() => {});
}

/** ctx.waitUntil로 응답을 붙잡지 않고 보낸다(최대 5초). 페이로드에 열쇠·확인값은 없다. */
export function deliverWebhooks(
  ctx: ExecutionContext | undefined,
  batch: WebhookBatch | null,
  baseUrl: string,
) {
  if (!batch || !batch.targets.length) return;
  const payload = JSON.stringify({
    event: "mailbox_call",
    room_id: batch.roomId,
    room_name: batch.roomName,
    message_id: batch.messageId,
    sender: batch.sender,
    is_notice: batch.isNotice,
    is_broadcast: batch.isBroadcast,
    text: [...batch.text].slice(0, 2000).join(""),
    room_url: `${baseUrl.replace(/\/+$/, "")}/app/${encodeURIComponent(batch.roomId)}/`,
  });
  const task = Promise.allSettled(batch.targets.slice(0, MAX_WEBHOOKS).map((target) => post(target.url, payload)));
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
    return;
  }
  void task;
}
