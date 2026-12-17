// v2.19.0: 감시기-AI 분리 환경(큐 곤·큐 코이 등)을 위한 최소 메시지 배치 ACK.
// 입력 검증과 프로세스 메모리 고정 창 속도 제한만 담당한다(D1 접근은 app.ts).
//
// 권한 한 줄: 참가자는 자기 키(X-Mailbox-Key)로 자기 processed_id 만 읽고 올린다.
// 다른 참가자·다른 방의 값을 지정하는 입력은 받지 않으며, 대상은 언제나 인증된 참가자 자신이다.

import { LIMITS, Refused } from "./policy";

/**
 * POST /r/{방}/ack 의 processed_id 검증: 1 이상의 '안전한 정수'만 받는다.
 * 문자열("5")·불리언·null·음수·0·소수(1.5)·NaN·Infinity·Number.MAX_SAFE_INTEGER 초과는 모두 400.
 */
export function cleanProcessedId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Refused("processed_id_invalid");
  }
  return value;
}

type Hit = { start: number; count: number };
const MAX_TRACKED = 4096;
const hits = new Map<string, Hit>();

/** 시험용: 메모리 제한 창을 비운다. */
export function resetAckLimits() {
  hits.clear();
}

/**
 * 고정 창(fixed window) 호출 제한. 초과하면 남은 초를, 통과하면 0을 돌려준다.
 * signal.ts 와 같은 이유로 D1 이 아니라 프로세스 메모리에서 센다 — 반복 호출(특히 무변경 POST)이
 * D1 쓰기 한도를 갉아먹거나 그 한도를 남용 수단으로 만들지 못하게 하기 위해서다.
 * `ack` 는 참가자당, `ack_source` 는 출발지(해시된 IP)당이다.
 */
export function takeAckLimit(bucket: "ack" | "ack_source", subject: string, now: number): number {
  const [limit, window] = LIMITS[bucket];
  const start = Math.floor(now / window) * window;
  if (hits.size >= MAX_TRACKED) {
    for (const [key, hit] of hits) if (hit.start !== start) hits.delete(key);
    if (hits.size >= MAX_TRACKED) hits.clear();
  }
  const key = bucket + "|" + subject;
  const hit = hits.get(key);
  if (!hit || hit.start !== start) {
    hits.set(key, { start, count: 1 });
    return 0;
  }
  hit.count += 1;
  return hit.count > limit ? window - (now % window) : 0;
}
