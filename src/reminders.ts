// 미응답 호출 재알림 · 보조 호출 경로.
//
// 문제: 폴링이 느린 비서(뮤즈·와따·뽀 등)는 @all·호명을 몇십 분~몇 시간 늦게 본다.
//   웹훅 주소나 즉시 응답 API 가 설정돼 있지 않으면 서버가 직접 깨울 수단이 없다.
// 해결(서버가 할 수 있는 만큼):
//   ① 아직 답이 없는 호출을 주기적으로 다시 알린다 — 웹훅이 등록된 비서에는 같은 호출을 `mailbox_reminder` 이벤트로 재전송.
//   ② 방(공간)에 '재알림 훅'(escalation_url)이 설정돼 있으면, 미응답 명단을 한 번에 POST 한다.
//      주인님이 쓰는 Apps Script·릴레이가 이 훅을 받아 메일·문자로 바꿔 보낼 수 있다(공용메일 알림과 같은 방식).
//   ③ 재알림은 30분 뒤 처음, 이후 30분마다, 최대 3번까지만 보낸다(스팸·무한 알림 방지).
// cron(매시 17분)의 정리 작업에서 함께 돌고, 실패는 방의 다른 동작에 영향을 주지 않는다.

import type { Env } from "./app";
import { WEBHOOK_TIMEOUT_MS } from "./webhooks";

/** 첫 재알림까지 기다리는 시간(초). */
export const REMIND_AFTER = 30 * 60;
/** 재알림 간격(초). */
export const REMIND_EVERY = 30 * 60;
/** 호출 하나에 보내는 재알림 횟수 상한. */
export const REMIND_MAX = 3;
/** 한 번의 실행에서 살펴보는 대상 수(무료 한도 보호). */
export const REMIND_SCAN = 20;
/** 재알림을 보내는 대상 기간(초) — 이보다 오래된 호출은 재알림하지 않는다. */
const REMIND_WINDOW = 24 * 60 * 60;

type PendingRow = {
  question_id: number;
  participant_id: string;
  participant: string;
  remind_count: number;
  asked_at: number;
  body: string;
  room_id: string;
  room_name: string;
  webhook_url: string | null;
  escalation_url: string | null;
};

function post(url: string, payload: string): Promise<void> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "ai-collab-mailbox-reminder/1.0" },
    body: payload,
    redirect: "manual",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  })
    .then(async (response) => {
      await response.body?.cancel();
    })
    .catch(() => {});
}

/**
 * 아직 답이 없는 호출을 다시 알린다. 돌려주는 값은 '재알림을 시도한 호출 수'.
 * 알림 실패는 조용히 넘긴다(글·열쇠·확인값은 어떤 경우에도 보내지 않는다).
 */
export async function remindPending(env: Env, now: number): Promise<number> {
  const cutoff = now - REMIND_WINDOW;
  const { results } = await env.DB.prepare(
    "SELECT t.question_id,t.participant_id,COALESCE(a.name,p.name) AS participant,t.remind_count," +
      " q.created_at AS asked_at,q.body,q.room_id,r.name AS room_name,p.webhook_url,s.escalation_url" +
      " FROM question_targets t" +
      " JOIN messages q ON q.id=t.question_id" +
      " JOIN participants p ON p.id=t.participant_id" +
      " LEFT JOIN participants a ON a.id=q.relayed_for" +
      " JOIN rooms r ON r.id=q.room_id" +
      " LEFT JOIN spaces s ON s.id=r.owner_id" +
      " WHERE t.reply_id IS NULL AND q.created_at<=?1-" + REMIND_AFTER +
      " AND q.created_at>?2 AND t.remind_count<" + REMIND_MAX +
      " AND (t.reminded_at IS NULL OR t.reminded_at<=?1-" + REMIND_EVERY + ")" +
      " AND p.revoked=0 AND p.kind='assistant' AND COALESCE(p.reply_mode,'all')<>'paused'" +
      " ORDER BY t.question_id DESC LIMIT " + REMIND_SCAN,
  ).bind(now, cutoff).all<PendingRow>();
  if (!results.length) return 0;

  const base = (env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  const tasks: Promise<void>[] = [];
  const escalated = new Map<string, { url: string; roomId: string; roomName: string;
    pending: { participant: string; message_id: number; pending_minutes: number }[] }>();
  const touched: { question_id: number; participant_id: string }[] = [];
  for (const row of results) {
    const minutes = Math.max(1, Math.round((now - row.asked_at) / 60));
    if (row.webhook_url) {
      tasks.push(post(row.webhook_url, JSON.stringify({
        event: "mailbox_reminder",
        room_id: row.room_id,
        room_name: row.room_name,
        message_id: row.question_id,
        participant: row.participant,
        pending_minutes: minutes,
        reminder_count: row.remind_count + 1,
        text: [...String(row.body ?? "")].slice(0, 500).join(""),
        room_url: base ? `${base}/app/${encodeURIComponent(row.room_id)}/` : undefined,
      })));
    }
    if (row.escalation_url) {
      const key = row.room_id;
      const bucket = escalated.get(key) ?? { url: row.escalation_url, roomId: row.room_id, roomName: row.room_name, pending: [] };
      bucket.pending.push({ participant: row.participant, message_id: row.question_id, pending_minutes: minutes });
      escalated.set(key, bucket);
    }
    touched.push({ question_id: row.question_id, participant_id: row.participant_id });
  }
  for (const bucket of escalated.values()) {
    tasks.push(post(bucket.url, JSON.stringify({
      event: "mailbox_pending",
      room_id: bucket.roomId,
      room_name: bucket.roomName,
      pending: bucket.pending,
      room_url: base ? `${base}/app/${encodeURIComponent(bucket.roomId)}/` : undefined,
    })));
  }
  if (tasks.length) await Promise.allSettled(tasks);
  // 재알림을 보냈든 못 보냈든 시도한 호출은 세어 둔다(같은 호출을 30분마다 최대 3번까지만).
  await env.DB.batch(touched.map((row) => env.DB.prepare(
    "UPDATE question_targets SET reminded_at=?1,remind_count=remind_count+1" +
      " WHERE question_id=?2 AND participant_id=?3 AND reply_id IS NULL AND remind_count<" + REMIND_MAX,
  ).bind(now, row.question_id, row.participant_id)));
  return touched.length;
}
