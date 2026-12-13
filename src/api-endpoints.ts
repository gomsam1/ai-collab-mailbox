// 커스텀 OpenAI 호환 엔드포인트(Base URL) 검증·정규화.
// 공개 https 주소만 받고, 사설·로컬·링크로컬 주소는 서버에서 거절한다(SSRF 방지).
// 저장은 정규화된 기본 주소(끝 슬래시 없음, `/chat/completions` 제외)로 하고,
// 호출할 때 `chatCompletionsUrl()` 로 `/chat/completions` 를 붙인다.

export const API_BASE_MAX = 400;

/** 잘못된 커스텀 주소. 저장 API 는 이 오류를 400 invalid 로 바꾼다. */
export class ApiBaseUrlError extends Error {
  constructor(message = "invalid api base url") {
    super(message);
    this.name = "ApiBaseUrlError";
  }
}

// 사설·예약 대역(IPv4). 공개 인터넷에서 닿지 않거나 내부망을 가리키는 주소는 모두 막는다.
const BLOCKED_V4: Array<readonly [readonly number[], number]> = [
  [[0, 0, 0, 0], 8], // 0.0.0.0/8
  [[10, 0, 0, 0], 8], // 사설
  [[100, 64, 0, 0], 10], // 100.64.0.0/10 CGNAT
  [[127, 0, 0, 0], 8], // 루프백
  [[169, 254, 0, 0], 16], // 링크로컬(클라우드 메타데이터 포함)
  [[172, 16, 0, 0], 12], // 사설(172.16~172.31)
  [[192, 0, 0, 0], 24], // 192.0.0.0/24
  [[192, 168, 0, 0], 16], // 사설
  [[198, 18, 0, 0], 15], // 198.18.0.0/15 벤치마크
  [[224, 0, 0, 0], 4], // 멀티캐스트
  [[240, 0, 0, 0], 4], // 예약
];

// 내부 전용으로 쓰이는 이름·최상위 접미사.
const BLOCKED_SUFFIX = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "lan",
  "corp",
  "home.arpa",
  "arpa",
  "test",
  "example",
  "invalid",
  "onion",
  "alt",
];

function ipv4Parts(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function ipv4Value(parts: number[]): number {
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function isBlockedV4(parts: number[]): boolean {
  const value = ipv4Value(parts);
  return BLOCKED_V4.some(([base, bits]) => {
    const start = ipv4Value(base as number[]);
    const size = 2 ** (32 - bits);
    return value >= start && value < start + size;
  });
}

/** IPv6 리터럴(`[::1]` 형태)이면 내부 대역 여부를 돌려준다. 아니면 null. */
function blockedV6(host: string): boolean | null {
  if (!host.includes(":")) return null;
  const text = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (text === "::1" || text === "::" || text === "0:0:0:0:0:0:0:1") return true;
  // ::ffff:192.168.0.1 처럼 IPv4 를 감싼 주소는 IPv4 규칙으로 다시 본다.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) {
    const parts = ipv4Parts(mapped[1]);
    if (parts && isBlockedV4(parts)) return true;
  }
  const head = text.split(":")[0];
  if (/^f[cd][0-9a-f]{0,2}$/.test(head)) return true; // fc00::/7 고유 로컬
  if (/^fe[89ab][0-9a-f]?$/.test(head)) return true; // fe80::/10 링크로컬
  if (text.startsWith("64:ff9b:")) return true; // NAT64
  return false;
}

function checkHost(rawHost: string): void {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) throw new ApiBaseUrlError();
  if (host.length > 253) throw new ApiBaseUrlError();
  if (/^\[.*\]$/.test(host) || host.includes(":")) {
    if (blockedV6(host) !== false) throw new ApiBaseUrlError();
    return;
  }
  // 숫자·16진수만으로 된 호스트(2130706433, 0x7f000001)는 IP 위장이므로 거절한다.
  if (/^[0-9]+$/.test(host) || /^0x/i.test(host)) throw new ApiBaseUrlError();
  const v4 = ipv4Parts(host);
  if (v4) {
    if (isBlockedV4(v4)) throw new ApiBaseUrlError();
    return;
  }
  if (!host.includes(".")) throw new ApiBaseUrlError(); // 단일 이름(localhost, 내부 호스트명) 거절
  if (BLOCKED_SUFFIX.some((suffix) => host === suffix || host.endsWith("." + suffix))) {
    throw new ApiBaseUrlError();
  }
}

/**
 * 사용자가 적은 Base URL 을 저장·호출에 쓸 기본 주소로 정규화한다.
 * - `https://` 만 허용(그 밖의 스킴·자격 증명·쿼리·프래그먼트 거절)
 * - 끝 슬래시 제거, `/chat/completions` 까지 적었으면 그 부분만 떼어 낸다
 * - 경로가 없으면 OpenAI 표준 `/v1` 을 붙인다
 */
export function parseApiBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw new ApiBaseUrlError();
  const raw = value.trim();
  if (!raw || raw.length > API_BASE_MAX) throw new ApiBaseUrlError();
  if (!/^https:\/\//i.test(raw)) throw new ApiBaseUrlError();
  if (/\s/.test(raw)) throw new ApiBaseUrlError();
  if (raw.includes("?") || raw.includes("#")) throw new ApiBaseUrlError();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiBaseUrlError();
  }
  if (url.protocol !== "https:") throw new ApiBaseUrlError();
  if (url.username || url.password) throw new ApiBaseUrlError();
  checkHost(url.hostname);
  let path = url.pathname.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(path)) path = path.replace(/\/chat\/completions$/i, "");
  path = path.replace(/\/+$/, "");
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new ApiBaseUrlError();
  }
  if (decoded.split("/").includes("..")) throw new ApiBaseUrlError();
  if (!path) path = "/v1";
  const base = `https://${url.host}${path}`;
  if (base.length > API_BASE_MAX) throw new ApiBaseUrlError();
  return base;
}

/** 정규화된 기본 주소에 OpenAI 표준 경로를 붙인다. */
export function chatCompletionsUrl(base: string): string {
  return base.replace(/\/+$/, "") + "/chat/completions";
}

/** 저장된 값이 이미 정규화돼 있는지와 무관하게, 호출 직전에도 같은 규칙으로 다시 본다. */
export function safeChatCompletionsUrl(value: unknown): string | null {
  try {
    return chatCompletionsUrl(parseApiBaseUrl(value));
  } catch {
    return null;
  }
}
