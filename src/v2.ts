import { recordKeyIssuance } from "./key-issuance";
import { ASSISTANT_DEFAULTS, assistantDefault, DEFAULT_INTERVAL_MINUTES } from "../public/js/assistant-defaults.js";
import {
  allow,
  authenticate,
  currentEpoch,
  EPOCH_NOT_LOWERED,
  exhausted,
  imageMessageId,
  issued,
  json,
  newId,
  newKey,
  nowSeconds,
  pinnedNotice,
  readBody,
  readWithTicket,
  SECURITY_HEADERS,
  sendMessage,
  sha256hex,
  sinceOf,
  sourceOf,
  TRUST_NOTICE,
  uploadImage,
  afterSend,
  boardHistory,
  boardResponse,
  cardsFor,
  saveBoard,
  type Env,
  type Participant,
} from "./app";
import { MAX_DAILY_POST_LIMIT, MAX_ROOM_PARTICIPANTS, MAX_ROOMS, SPACE_LIMITS } from "./brand";
import {
  capStage, DailyCapacity, dayCount, dayStart, estimateBindings, estimatedWrites, roomDeletionCost,
  spaceDailyWriteLimit, spaceRevocationCost, STOP_MUTATIONS, STOP_TRAFFIC, type WriteCost,
} from "./budget";
import { enroll, newRecoveryCodes } from "./enrollment";
import { EXPORT_READ_COST, exportPage } from "./export";
import { cleanName, cleanText, cleanField, isPreviewBot, LIMITS, Refused } from "./policy";
import { CLOSED_ROOM_OWNER, historyStart, retentionCutoff, retentionGuard } from "./retention";
import { rejectRecentlyDenied, rememberDenied } from "./auth-window";
import { avatarFields, readAvatars } from "./avatars";
import { policyAssert, requireSql, refusal } from "./transaction";
import { spaceLimit, spaceRateError, spaceReadHeadroom, takeParticipantRead, takeSpaceLimit, type SpaceReadUsage } from "./traffic";
import { imageUsageArgs, imageUsageLimits, imageUsageSql, imageUploadsOn, loadImage } from "./images";
import { DASHBOARD_MAX_BYTES, dashboardRoute } from "./dashboard";
import { issueInvite, listInvites, mayIssueInvites } from "./invites";
import { cleanWebhookUrl, maskedWebhookUrl } from "./webhooks";
import { isApiProviderChoice, storedProvider, CUSTOM_API_CHOICE, type ApiProviderChoice } from "./agents";
import { parseApiBaseUrl } from "./api-endpoints";
import { baseHierarchy, HIERARCHY_RULES_MAX, HIERARCHY_TITLE_MAX, loadHierarchy, type RoomHierarchy } from "./hierarchy";
import { boardFromRoom, canManageRoom, BOARD_HISTORY_PAGE } from "./board";
import { sealSecret } from "./secrets";
import { hashSignalToken, newSignalToken } from "./signal";
import { isExpired, statusOf } from "./message-meta";
import { cleanLeaseHours, leaseHoursOf, messageTask, taskActionOf, TaskConflict } from "./tasks";
import { listTasks, taskCommand, taskConflictResponse, ackPolicy, policyHistory, policyView, savePolicy } from "./app";
import {
  canSetPolicy, policyOf, policyStatus, policyWarning, PolicyMismatch, POLICY_HISTORY_PAGE,
} from "./room-policy";

export async function serveAsset(request: Request, env: Env, url: URL) {
  // Credentials belong only on the API. Never forward headers, search or fragments to asset storage.
  if (request.headers.has("authorization") || request.headers.has("x-mailbox-key") || url.searchParams.has("k"))
    return json({ error: "not_found" }, 404);
  const shell = ["/", "/app", "/app/"].includes(url.pathname) || /^\/(?:app|r)\/[\w-]+\/?$/.test(url.pathname);
  const path = shell ? "/index.html" : url.pathname;
  const asset = await env.ASSETS!.fetch(new Request(url.origin + path, { method: request.method }));
  const headers = new Headers(asset.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  headers.set(
    "content-security-policy",
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  );
  const response = new Response(asset.body, { status: asset.status, headers });
  if (path === "/index.html" && request.method === "GET" && asset.ok && env.TURNSTILE_SITEKEY) {
    const sitekey = env.TURNSTILE_SITEKEY;
    return new HTMLRewriter()
      .on('meta[name="turnstile-sitekey"]', { element: (meta) => { meta.setAttribute("content", sitekey); } })
      .transform(response);
  }
  return response;
}

export function apiError(e: unknown) {
  if (e instanceof TaskConflict) return taskConflictResponse(e, false);
  if (e instanceof PolicyMismatch) {
    return json({ error: "policy_version_mismatch", current_version: e.currentVersion }, 409);
  }
  const reason = refusal(e);
  const code = reason?.code;
  const status: Record<string, number> = {
    unauthorized: 401,
    forbidden: 403,
    rate_limited: 429,
    quota: 429,
    not_found: 404,
    signup_closed: 503,
    key_epoch_invalid: 503,
    invalid: 400,
    bad_request: 400,
    type_invalid: 400,
    priority_invalid: 400,
    to_invalid: 400,
    deadline_invalid: 400,
    expires_invalid: 400,
    card_invalid: 400,
    board_invalid: 400,
    board_too_long: 413,
    task_invalid: 400,
    task_not_found: 404,
    task_taken: 409,
    task_closed: 409,
    task_lease_invalid: 400,
    policy_invalid: 400,
    policy_not_set: 400,
    policy_version_mismatch: 409,
    question_ambiguous: 400,
    webhook_invalid: 400,
    image_invalid: 400,
    image_unsupported: 415,
    body_too_large: 413,
    text_sensitive: 422,
    image_too_large: 413,
    image_dimensions: 413,
    image_disabled: 503,
    duplicate: 409,
    policy_changed: 409,
    name_taken: 409,
  };
  const error =
    code === "key_missing"
      ? "unauthorized"
      : code === "preview_refused"
        ? "forbidden"
        : code && Object.hasOwn(status, code)
          ? code
          : "invalid";
  // v2.20.0: 429 응답은 Retry-After 헤더와 JSON retry_after(초)를 항상 함께 준다(값이 없으면 기본 60초).
  const statusCode = reason ? status[error] : 500;
  const wait = statusCode === 429 ? Math.max(1, Math.trunc(Number(reason?.retryAfter) || 0) || 60) : reason?.retryAfter;
  const response = json(
    wait ? { error, retry_after: wait } : { error },
    statusCode,
  );
  if (wait) response.headers.set("retry-after", String(wait));
  return response;
}

async function spaceCredential(request: Request, env: Env, revoke: boolean, deferLimits = false, readCost = 2) {
  const auth = request.headers.get("authorization");
  if (!auth) throw new Refused("unauthorized");
  const source = await sourceOf(request, env);
  const now = nowSeconds();
  const key = /^Bearer (ams_[\w-]{32})$/i.exec(auth)?.[1];
  const hash = key ? await sha256hex(key) : "";
  const credential = key ? "space:" + hash : "";
  rejectRecentlyDenied(env.DB, source, credential, now);
  if (await exhausted(env, "auth_fail", source)) throw new Refused("rate_limited");
  // Only these two revocation routes may match the currently stored key during an explicit maintenance closure.
  const requiredEpoch = revoke && env.KEY_EPOCH === "closed" ? null : await currentEpoch(env);
  const space = await env.DB.prepare(
    "SELECT id,key_epoch,retention_days,retention_rev,request_day,request_count,request_write_estimate,request_minute,request_minute_count" +
    " FROM spaces WHERE key_hash=? AND status='active' AND (? IS NULL OR key_epoch=?)",
  )
    .bind(hash, requiredEpoch, requiredEpoch)
    .first<{ id: string; key_epoch: number; retention_days: number | null; retention_rev: number } & SpaceReadUsage>();
  if (!space) {
    if (!(await allow(env, "auth_fail", source))) {
      rememberDenied(env.DB, source, credential, nowSeconds());
      throw new Refused("rate_limited");
    }
    throw new Refused("forbidden");
  }
  const epoch = space.key_epoch;
  const allocation = spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT);
  if (!deferLimits) {
    const read = request.method === "GET" || request.method === "HEAD";
    await takeSpaceLimit(env.DB, space.id, nowSeconds(), true, read ? readCost : 64,
      read || revoke ? STOP_TRAFFIC : STOP_MUTATIONS, allocation, revoke ? "revoke" : undefined);
  }
  const guard = requireSql(
    env.DB,
    "forbidden",
    "EXISTS(SELECT 1 FROM spaces WHERE id=? AND key_hash=? AND key_epoch=? AND status='active') AND " +
      EPOCH_NOT_LOWERED,
    space.id,
    hash,
    epoch,
    epoch,
  );
  const { id, key_epoch, retention_days, retention_rev, ...usage } = space;
  return { id, guard, epoch, allocation, retentionDays: retention_days, retentionRev: retention_rev, usage };
}

type Space = Awaited<ReturnType<typeof spaceCredential>>;
type Body = Record<string, unknown>;

function guestRoomGuard(db: D1Database, who: Participant) {
  return requireSql(db, "forbidden",
    "EXISTS(SELECT 1 FROM participants p JOIN rooms r ON r.id=p.room_id JOIN spaces s ON s.id=r.owner_id" +
      " WHERE p.id=? AND p.room_id=? AND p.key_hash=? AND p.key_epoch=? AND p.revoked=0 AND s.status='active')" +
      " AND " + EPOCH_NOT_LOWERED,
    who.id, who.room_id, who.key_hash, who.key_epoch, who.key_epoch);
}

function roomExport(
  db: D1Database, guards: D1PreparedStatement[], room: string, url: URL, spaceId: string, days: number | null, rev: number,
) {
  const now = nowSeconds();
  return exportPage(db, [...guards, retentionGuard(db, spaceId, days, rev)], room, url,
    retentionCutoff(days, now), sinceOf(url) ?? 0, `${days ?? "permanent"}:${rev}`, now);
}

async function messageActor(request: Request, env: Env, room: string, space?: Space) {
  let who: Participant;
  if (space) {
    const owner = await env.DB.prepare(
      "SELECT p.*,r.name AS room_name,r.owner_id AS space_id,r.owner_id AS room_owner,r.image_revision,r.pinned_notice_id,r.guide_text,r.guide_updated_at," +
        " r.chief_participant_id,r.hierarchy_enabled,r.hierarchy_rules,r.board_text,r.board_updated_at,r.board_updated_by," +
        " r.policy_version,r.policy_effective_date,r.policy_url,r.policy_note,r.policy_updated_at," +
        " r.active_within_min,r.idle_within_min,r.task_lease_hours," +
        " COALESCE((SELECT c.name FROM participants c WHERE c.id=r.chief_participant_id)," +
        " (SELECT o.name FROM participants o WHERE o.room_id=r.id AND o.is_owner=1)) AS chief_name" +
        " FROM participants p JOIN rooms r ON r.id=p.room_id" +
        " WHERE r.id=? AND r.owner_id=? AND p.is_owner=1 AND p.revoked=0",
    )
      .bind(room, space.id)
      .first<Participant>();
    if (!owner) throw new Refused("not_found");
    who = { ...owner, ...space.usage, space_guard: space.guard, retention_days: space.retentionDays, retention_rev: space.retentionRev };
  } else {
    who = await authenticate(
      env,
      request,
      room,
      request.headers.get("x-mailbox-key"),
      request.method === "GET" ? "read" : "send",
      true,
    );
    if (!who.space_id) throw new Refused("not_found");
  }
  return who;
}

async function messages(request: Request, env: Env, url: URL, room: string, body: Body, space?: Space, ctx?: ExecutionContext) {
  const who = await messageActor(request, env, room, space);
  if (request.method === "GET") {
    const latest = url.searchParams.get("latest");
    const before = url.searchParams.get("before");
    if ((latest !== null && latest !== "1") || (before !== null && !/^[1-9]\d{0,14}$/.test(before)) ||
        ((latest !== null || before !== null) && (who.kind !== "human" || url.searchParams.has("since"))) ||
        (latest !== null && before !== null)) throw new Refused("since_invalid");
    const boundary = latest === "1" ? Number.MAX_SAFE_INTEGER : before === null ? undefined : Number(before);
    const [page, more, , questions, turns, next, previous, readMeta] = await readWithTicket(env, who, sinceOf(url), false, boundary);
    const pinned = who.pinned_notice_id
      ? await pinnedNotice(env.DB, room, retentionCutoff(who.retention_days, nowSeconds()))
      : null;
    const hierarchy = await loadHierarchy(env.DB, who, room);
    const leaseHours = leaseHoursOf(who.task_lease_hours);
    const now = nowSeconds();
    const policy = policyOf(who);
    const ackState = policyStatus(policy, who);
    return json({
      room: {
        id: room, name: who.room_name, image_revision: who.image_revision,
        pinned_notice_id: who.pinned_notice_id ?? null,
        guide_text: who.guide_text ?? null,
        guide_updated_at: who.guide_updated_at ?? null,
        hierarchy,
        board: boardFromRoom(who),
        // v2.16.0: 방 규정 정본(비서가 읽기 응답만으로 최신 규정 버전을 안다).
        policy,
        tasks: readMeta.tasks, task_total: readMeta.taskTotal, task_lease_hours: leaseHours,
      },
      retention_days: who.retention_days,
      retention_revision: who.retention_rev,
      me: {
        id: who.id, name: who.name, kind: who.kind,
        is_designated_assistant: Number(who.is_designated_assistant ?? 0) === 1,
        can_view_cards: canManageRoom(who), can_edit_board: canManageRoom(who),
        can_edit_policy: canSetPolicy(who),
        policy_ack: ackState,
      },
      // 미확인·새 규정이면 같은 문장을 JSON으로도 내려 화면·비서가 바로 쓴다.
      policy_warning: policy && ackState.needs_acknowledgement ? policyWarning(policy, who) : null,
      notice: TRUST_NOTICE.join(" "),
      image_uploads: imageUploadsOn(env.IMAGE_UPLOADS),
      image_max_bytes: imageUsageLimits(env).image_max_bytes,
      image_max_edge: imageUsageLimits(env).image_max_edge,
      more,
      next,
      new_count: page.length,
      next_check: readMeta.check,
      ...(boundary !== undefined ? { previous } : {}),
      questions,
      relay_turns: turns,
      pinned_notice: pinned,
      messages: page.map(({ body, notice, directed_me: _directed, ...m }) => ({
        ...m,
        text: body,
        notice: notice === 1,
        type: m.msg_type ?? "chat",
        to: m.msg_to ?? null,
        priority: m.priority ?? "normal",
        deadline: m.deadline ?? null,
        expires_at: m.expires_at ?? null,
        expired: isExpired(m, nowSeconds()),
        status: statusOf(body),
        task: messageTask(m, now, leaseHours, { id: who.id }),
        relay_label: m.relayed_for ? "사용자가 대신 올림" : null,
      })),
    });
  }
  // type=board: 글 대신 방 현황판을 교체한다(주인·방장·지정 비서만. 그 밖은 saveBoard가 403).
  if (typeof body.type === "string" && body.type.trim().toLowerCase() === "board") {
    const saved = await saveBoard(env, who, body.text);
    return json({ ok: true, board: true, changed: saved.changed, board_state: saved.board });
  }
  // type=claim·release·progress·waiting_input·complete·fail·cancel: 작업 상태를 바꾼다(글은 남기지 않는다).
  const taskAction = taskActionOf(body.type);
  if (taskAction) {
    const result = await taskCommand(env, who, taskAction, body.task);
    return json({ ok: true, ...result });
  }
  // v2.20.0: `dry_run: true`면 실제 발송·알림·API 호출 없이 깔운 대상만 돌려준다(발송 전 수신자 미리보기).
  const dryRun = body.dry_run === true || body.dry_run === "true" || body.dry_run === 1 || body.dry_run === "1";
  const sent = await sendMessage(
    env,
    who,
    body.text,
    body.reply_to,
    null,
    false,
    body.relayed_for,
    undefined,
    body.notice,
    { type: body.type, to: body.to, priority: body.priority, deadline: body.deadline, expires: body.expires, task: body.task },
    dryRun,
  );
  if (sent.dry_run) return json({ ok: true, ...sent.preview });
  afterSend(env, ctx, sent, env.PUBLIC_BASE_URL || url.origin);
  return json({ ok: true, id: sent.id, type: sent.type, handoff_stopped: sent.handoffStopped,
    ...(sent.priorityDowngraded ? { priority_downgraded: true } : {}) });
}

async function mySpace(env: Env, space: Space, action: string, method: string, body: Body) {
  const db = env.DB;
  const { id, guard } = space;
  if (action === "me" && method === "GET") {
    const [, info, usage] = await db.batch<Record<string, unknown>>([
      guard,
      db.prepare("SELECT id AS space_id,plan,status,created_at,last_seen_at,room_limit,participant_limit,retention_days," +
        "daily_post_limit,retention_rev AS retention_revision,assistant_defaults,escalation_url FROM spaces WHERE id=?").bind(id),
      db
        .prepare("SELECT (SELECT COUNT(*) FROM rooms WHERE owner_id=?) AS rooms," + dayCount + " AS messages_today," +
          estimatedWrites + " AS service_write_estimate," + imageUsageSql)
        .bind(id, "space_posts", id, dayStart(), ...estimateBindings(dayStart()), ...imageUsageArgs(id)),
      db.prepare("UPDATE spaces SET last_seen_at=unixepoch() WHERE id=? AND last_seen_at<unixepoch()-60").bind(id),
    ]);
    const { assistant_defaults, escalation_url, ...row } = info.results[0];
    const { service_write_estimate, ...spaceUsage } = usage.results[0];
    const estimate = Number(service_write_estimate);
    return json({ ...row, escalation_masked: maskedWebhookUrl(escalation_url as string | null),
      can_issue_invites: await mayIssueInvites(env, id), assistant_defaults: JSON.parse(assistant_defaults as string), limits: {
      ...SPACE_LIMITS, ...imageUsageLimits(env), rooms: row.room_limit, participants: row.participant_limit, retention_days: row.retention_days,
      messages_per_day: row.daily_post_limit, max_messages_per_day: MAX_DAILY_POST_LIMIT,
      max_rooms: MAX_ROOMS, max_participants: MAX_ROOM_PARTICIPANTS,
      space_daily_write_limit: space.allocation, space_requests_per_day: LIMITS.space_day[0],
    }, image_uploads: imageUploadsOn(env.IMAGE_UPLOADS), usage: { ...spaceUsage, service_capacity: {
      stage: capStage(estimate), percent: Math.floor(estimate * 100 / SPACE_LIMITS.d1_writes_per_day),
    } } });
  }
  if (action === "me" && method === "PATCH") {
    const limit = (value: unknown, max: number) => {
      if (value === undefined) return null;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new Refused("invalid");
      return value;
    };
    const rooms = limit(body.room_limit, MAX_ROOMS);
    const people = limit(body.participant_limit, MAX_ROOM_PARTICIPANTS);
    const posts = limit(body.daily_post_limit, MAX_DAILY_POST_LIMIT);
    const days = body.retention_days;
    if (days !== undefined && days !== null && days !== 7 && days !== 30 && days !== 90) throw new Refused("invalid");
    // 미응답 재알림·보조 호출 훅(선택): https 주소만, null 로 지울 수 있다.
    const escalation = cleanWebhookUrl(body.escalation_url);
    if (rooms === null && people === null && posts === null && days === undefined && escalation === undefined) {
      throw new Refused("invalid");
    }
    const [, updated] = await db.batch([
      guard,
      db.prepare("UPDATE spaces SET room_limit=COALESCE(?1,room_limit),participant_limit=COALESCE(?2,participant_limit)," +
        " daily_post_limit=COALESCE(?7,daily_post_limit)," +
        " escalation_url=CASE WHEN ?8=1 THEN ?9 ELSE escalation_url END," +
        " retention_rev=CASE WHEN ?3=1 AND retention_days IS NOT ?4 THEN retention_rev+1 ELSE retention_rev END," +
        " retention_days=CASE WHEN ?3=1 THEN ?4 ELSE retention_days END WHERE id=?5" +
        " AND (?3=0 OR ?6=1 OR COALESCE(?4,91)>=COALESCE(retention_days,91))" +
        " RETURNING room_limit,participant_limit,daily_post_limit,retention_days,retention_rev AS retention_revision,escalation_url",
      ).bind(rooms, people, days === undefined ? 0 : 1, days ?? null, id, body.confirm === "보관 기간 단축" ? 1 : 0, posts,
        escalation === undefined ? 0 : 1, escalation ?? null),
    ]);
    if (!updated.results.length) throw new Refused("invalid");
    const { escalation_url, ...rest } = updated.results[0] as Record<string, unknown>;
    return json({ ...rest, escalation_masked: maskedWebhookUrl(escalation_url as string | null) });
  }
  if (action === "me/assistant-defaults" && method === "PATCH") {
    const { ai_type, delivery } = body;
    const interval = parseIntervalMinutes(body);
    if (Object.keys(body).some((field) => !["ai_type", "delivery", "interval_minutes", "check_interval_minutes"].includes(field)) ||
        typeof ai_type !== "string" || !Object.hasOwn(ASSISTANT_DEFAULTS, ai_type) ||
        assistantDefault(ai_type).delivery === "manual" ||
        (delivery !== "header" && delivery !== "get") || interval === undefined) throw new Refused("invalid");
    const settings = { delivery, interval_minutes: interval };
    await db.batch([
      guard,
      db.prepare("UPDATE spaces SET assistant_defaults=json_set(assistant_defaults,?,json(?)) WHERE id=?")
        .bind("$." + ai_type, JSON.stringify(settings), id),
    ]);
    return json({ ai_type, ...settings });
  }
  if (action === "me/participants/revoke-all" && method === "POST") {
    const target = "is_owner=0 AND room_id IN (SELECT id FROM rooms WHERE owner_id=?)";
    const now = nowSeconds();
    const scope = spaceLimit(db, id, now, true, [spaceRevocationCost, id, id], STOP_TRAFFIC, space.allocation, "revoke");
    const results = await db.batch([
      guard, ...scope.guards, ...scope.updates,
      db
        .prepare("DELETE FROM send_tickets WHERE participant_id IN (SELECT id FROM participants WHERE " + target + ")")
        .bind(id),
      db
        .prepare("UPDATE participants SET revoked=1,key_hash=lower(hex(randomblob(32))) WHERE revoked=0 AND " + target + " RETURNING id")
        .bind(id),
    ]).catch(e => spaceRateError(db, id, now, e, "revoke"));
    return json({ revoked_count: results.at(-1)!.results.length });
  }
  if (action === "me/rotate" && method === "POST") {
    const key = newKey("ams_");
    await db.batch([guard, db.prepare("UPDATE spaces SET key_hash=? WHERE id=?").bind(await sha256hex(key), id)]);
    return json({ space_id: id, key });
  }
  if (action === "me/recovery-codes" && method === "POST") {
    const { codes, inserts } = await newRecoveryCodes(db, id, space.epoch, nowSeconds());
    await db.batch([guard, db.prepare("DELETE FROM recovery_codes WHERE space_id=?").bind(id), ...inserts]);
    return json({ recovery_codes: codes });
  }
  if (action === "me" && method === "DELETE") {
    if (body.confirm !== "삭제") throw new Refused("invalid");
    const now = nowSeconds();
    const scope = spaceLimit(db, id, now, true, [spaceRevocationCost + "+64", id, id], STOP_MUTATIONS, space.allocation);
    await db.batch([
      guard, ...scope.guards, ...scope.updates,
      db.prepare("UPDATE spaces SET status='deleted',deleted_at=unixepoch() WHERE id=?").bind(id),
      db.prepare("UPDATE participants SET revoked=1 WHERE revoked=0 AND room_id IN(SELECT id FROM rooms WHERE owner_id=?)").bind(id),
      db.prepare("DELETE FROM recovery_codes WHERE space_id=?").bind(id),
    ]).catch(e => spaceRateError(db, id, now, e));
    return json({ deleted: true });
  }
  throw new Refused("not_found");
}

async function rooms(db: D1Database, space: Space, method: string, body: Body) {
  if (method === "GET") {
    const now = nowSeconds();
    // Reserve for the roster and bounded history lookup in each room.
    const cost = "MAX(2,(SELECT COALESCE(SUM(5+CASE WHEN s.retention_days IS NOT NULL AND ?-s.retention_days*86400>=" +
      " (SELECT created_at FROM messages WHERE room_id=r.id ORDER BY id LIMIT 1)" +
      " THEN 1+(3*s.retention_days+99)/50 ELSE 0 END),0)" +
      " FROM rooms r JOIN spaces s ON s.id=r.owner_id WHERE r.owner_id=?))";
    const scope = spaceLimit(db, space.id, now, true, [cost, now, space.id], STOP_TRAFFIC, space.allocation);
    const batch = await db.batch<{ participants_json: string; unread_partial: number; preview_partial: number }>([
      space.guard, ...scope.guards, ...scope.updates,
      db.prepare(
        "WITH details AS MATERIALIZED (" +
          " SELECT r.id AS room_id,r.name,r.created_at,p.id AS owner_seat,p.last_read_id," +
          " COALESCE(?1-s.retention_days*86400,?2) AS cutoff" +
          " FROM rooms r JOIN spaces s ON r.owner_id=s.id JOIN participants p ON p.room_id=r.id AND p.is_owner=1" +
          " WHERE r.owner_id=?3" +
        "), summaries AS MATERIALIZED (" +
          " SELECT d.*, CASE WHEN d.last_read_id>=coalesce(n.id,0) AND (n.id IS NULL OR n.created_at>d.cutoff)" +
          " THEN json_object('seen',0,'last',n.id,'unread',0)" +
          " ELSE (SELECT json_object('seen',count(*),'oldest',min(u.id)," +
            " 'last',max(CASE WHEN u.created_at>d.cutoff THEN u.id END)," +
            " 'unread',coalesce(sum(u.id>d.last_read_id AND u.participant_id!=d.owner_seat AND u.created_at>d.cutoff),0))" +
          " FROM (SELECT id,participant_id,created_at FROM messages WHERE room_id=d.room_id ORDER BY id DESC LIMIT 101) u" +
          ") END AS stats FROM details d LEFT JOIN messages n ON n.id=(" +
          " SELECT id FROM messages WHERE room_id=d.room_id ORDER BY id DESC LIMIT 1)" +
        "), edges AS MATERIALIZED (SELECT d.*,CASE WHEN json_extract(d.stats,'$.seen')=101" +
          " AND (json_extract(d.stats,'$.last') IS NULL OR json_extract(d.stats,'$.unread')<100) THEN " +
          historyStart("d.room_id", "0", "d.cutoff", "?1") + " ELSE 0 END AS live_start FROM summaries d)" +
        " SELECT d.room_id,d.name,d.created_at,m.body AS last_message,m.created_at AS last_message_at," +
          " EXISTS(SELECT 1 FROM message_images WHERE message_id=m.id) AS last_message_image," +
          "(SELECT json_group_array(json_object('participant_id',p2.id,'name',p2.name,'kind',p2.kind,'ai_type',p2.ai_type," +
          " 'is_owner',p2.is_owner,'avatar_preset',p2.avatar_preset,'avatar_rev',p2.avatar_rev," +
          " 'device_label',p2.device_label,'role_note',p2.role_note))" +
          " FROM participants p2 WHERE p2.room_id=d.room_id AND p2.revoked=0) AS participants_json," +
          " min(100,json_extract(d.stats,'$.unread')) AS unread_count," +
          " (json_extract(d.stats,'$.seen')=101 AND json_extract(d.stats,'$.unread')<100 AND (" +
          " SELECT count(*)=9 OR COALESCE(MAX(u.created_at>d.cutoff AND u.participant_id<>d.owner_seat),0)" +
          " FROM (SELECT created_at,participant_id FROM messages WHERE room_id=d.room_id AND id>MAX(d.last_read_id,d.live_start)" +
          " AND id<json_extract(d.stats,'$.oldest') ORDER BY id DESC LIMIT 9) u)) AS unread_partial," +
          " (json_extract(d.stats,'$.seen')=101 AND m.id IS NULL AND (" +
          " SELECT count(*)=9 OR COALESCE(MAX(u.created_at>d.cutoff),0)" +
          " FROM (SELECT created_at FROM messages WHERE room_id=d.room_id AND id>d.live_start" +
          " AND id<json_extract(d.stats,'$.oldest') ORDER BY id DESC LIMIT 9) u)) AS preview_partial" +
        " FROM edges d LEFT JOIN messages m ON m.id=json_extract(d.stats,'$.last')" +
        " ORDER BY COALESCE(m.created_at,d.created_at) DESC,d.room_id",
      ).bind(now, Number.MIN_SAFE_INTEGER, space.id),
    ]).catch(e => spaceRateError(db, space.id, now, e));
    return json({ rooms: batch.at(-1)!.results.map(({ participants_json, unread_partial, preview_partial, ...room }) => ({
      ...room, unread_partial: Boolean(unread_partial), preview_partial: Boolean(preview_partial), participants: JSON.parse(participants_json),
    })) });
  }
  if (method !== "POST") throw new Refused("not_found");
  const name = cleanName(body.name);
  const id = newId();
  const owner = newId();
  await db.batch([
    space.guard,
    requireSql(db, "quota", "(SELECT count(*) FROM rooms WHERE owner_id=?1)<(SELECT room_limit FROM spaces WHERE id=?1)", space.id),
    db.prepare("INSERT INTO rooms(id,owner_id,name,created_at) VALUES(?,?,?,unixepoch())").bind(id, space.id, name),
    db
      .prepare(
        "INSERT INTO participants(id,room_id,name,kind,is_owner,key_hash,key_epoch,created_at) VALUES(?,?,'공간 주인','human',1,?,?,unixepoch())",
      )
      .bind(owner, id, await sha256hex(newKey("internal_")), space.epoch),
  ]);
  return json({ room_id: id, name, owner_participant_id: owner });
}

const MAX_INTERVAL_MINUTES = SPACE_LIMITS.retention_days * 1440;
const GUIDE_MAX_CHARS = 4000;
const ASSISTANT_AI_TYPES = Object.keys(ASSISTANT_DEFAULTS);
const REPLY_MODES = ["all", "mention_only", "paused"];

function parseIntervalMinutes(body: Body): number | undefined {
  const primary = body.interval_minutes;
  const legacy = body.check_interval_minutes;
  if (primary !== undefined && legacy !== undefined && primary !== legacy) throw new Refused("invalid");
  const raw = primary !== undefined ? primary : legacy;
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_INTERVAL_MINUTES) {
    throw new Refused("invalid");
  }
  return raw;
}

function profileText(value: unknown, limit: number, singleLine = false): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === "string" && !value.trim())) return null;
  const text = cleanText(value);
  if ([...text].length > limit || (singleLine && text.includes("\n"))) throw new Refused("invalid");
  return text;
}

/** API 키는 봉인해서만 저장한다. ""·null은 삭제, undefined는 변경 없음. */
async function apiKeyChange(env: Env, value: unknown): Promise<string | null> {
  if (value === null) return null;
  if (typeof value !== "string") throw new Refused("invalid");
  const raw = value.trim();
  if (!raw) return null;
  if (raw.length < 8 || raw.length > 400 || /\s/.test(raw)) throw new Refused("invalid");
  return sealSecret(env.SOURCE_HASH_KEY, raw);
}

/** 즉시 응답 API 설정 변경 목록. 비서(assistant)에만 적용된다. */
async function apiFields(env: Env, body: Body): Promise<Array<readonly [string, string | null]>> {
  const rows: Array<readonly [string, string | null]> = [];
  // 저장될 api_provider 값(화면의 `custom_openai` 선택은 openai + 커스텀 주소로 저장된다).
  let stored: string | null | undefined;
  if (body.api_provider !== undefined) {
    const choice = body.api_provider;
    if (choice === null) stored = null;
    else if (isApiProviderChoice(choice)) stored = storedProvider(choice as ApiProviderChoice);
    else throw new Refused("invalid");
    rows.push(["api_provider", stored]);
    // OpenAI 호환이 아닌 제공자로 바꾸면 커스텀 주소는 함께 지운다.
    if (stored !== "openai") rows.push(["api_base_url", null]);
  }
  if (body.api_base_url !== undefined) {
    const raw = body.api_base_url;
    if (raw === null || (typeof raw === "string" && !raw.trim())) {
      rows.push(["api_base_url", null]);
    } else {
      if (stored !== undefined && stored !== "openai") throw new Refused("invalid");
      let base: string;
      try {
        base = parseApiBaseUrl(raw);
      } catch {
        // 공개 https 주소가 아니면(사설·로컬·http·자격 증명 포함) 저장하지 않는다.
        throw new Refused("invalid");
      }
      rows.push(["api_base_url", base]);
      // 주소만 보내도 OpenAI 호환으로 맞춥니다(다른 제공자에 주소가 붙지 않게).
      if (stored === undefined) rows.push(["api_provider", "openai"]);
    }
  }
  // 커스텀(OpenAI 호환 주소)을 쓰려면 모델명을 직접 적어야 한다.
  if (body.api_provider === CUSTOM_API_CHOICE) {
    const model = typeof body.api_model === "string" ? body.api_model.trim() : "";
    if (!model) throw new Refused("invalid");
  }
  if (body.api_model !== undefined) {
    if (body.api_model === null) rows.push(["api_model", null]);
    else {
      if (typeof body.api_model !== "string" || !/^[A-Za-z0-9._:/@+-]{1,120}$/.test(body.api_model.trim())) {
        throw new Refused("invalid");
      }
      rows.push(["api_model", body.api_model.trim()]);
    }
  }
  if (body.role_prompt !== undefined) rows.push(["role_prompt", profileText(body.role_prompt, 1000) ?? null]);
  if (body.api_key !== undefined) rows.push(["api_key", await apiKeyChange(env, body.api_key)]);
  return rows;
}

async function members(
  env: Env,
  url: URL,
  space: Space,
  room: string,
  guards: D1PreparedStatement[],
  tail: string[],
  method: string,
  body: Body,
) {
  const db = env.DB;
  if (!tail.length && method === "GET") {
    const results = await db.batch<Record<string, unknown>>([
      ...guards,
      db.prepare(
        "SELECT chief_participant_id,hierarchy_enabled,hierarchy_rules," +
          " policy_version,policy_effective_date,policy_url,policy_note,policy_updated_at," +
          " COALESCE((SELECT c.name FROM participants c WHERE c.id=r.chief_participant_id)," +
          " (SELECT o.name FROM participants o WHERE o.room_id=r.id AND o.is_owner=1)) AS chief_name" +
          " FROM rooms r WHERE r.id=?",
      ).bind(room),
      db
        .prepare(
          "SELECT id AS participant_id,name,kind,ai_type,delivery,COALESCE(interval_minutes,10) AS interval_minutes," +
            "is_owner,revoked,issued_at_message_id,first_read_at,last_read_at,last_read_at AS last_seen_at,created_at,avatar_preset,avatar_rev,device_label,role_note,webhook_url,reply_mode," +
            " api_provider,api_model,api_base_url,role_prompt,api_key,hierarchy_rank,hierarchy_title," +
            " is_designated_assistant,card_intro,card_cadence,card_push,acknowledged_policy_version,acknowledged_policy_at,acknowledged_policy_by," +
            " CASE WHEN first_read_at IS NULL THEN 'created' WHEN last_read_at>=unixepoch()-300 THEN 'connected' ELSE 'last_seen' END AS status" +
            " FROM participants WHERE room_id=? ORDER BY is_owner DESC,created_at,rowid",
        )
        .bind(room),
    ]);
    const roomRow = (results.at(-2)!.results[0] ?? {}) as {
      chief_participant_id?: string | null;
      chief_name?: string | null;
      hierarchy_enabled?: number | null;
      hierarchy_rules?: string | null;
      policy_version?: string | null;
      policy_effective_date?: string | null;
      policy_url?: string | null;
      policy_note?: string | null;
      policy_updated_at?: number | null;
    };
    const rows = results.at(-1)!;
    // 웹훅 주소 원문은 공간 주인에게도 마스킹해서만 보여 준다(비밀 토큰이 경로에 들어 있다).
    // API 키는 어떤 경우에도 원문을 내려보내지 않고 등록 여부만 알린다.
    const participants: Record<string, unknown>[] = rows.results.map(({ webhook_url, api_key, ...r }) => ({
      ...r, is_owner: Boolean(r.is_owner), revoked: Boolean(r.revoked),
      is_designated_assistant: Boolean(r.is_designated_assistant),
      webhook_set: Boolean(webhook_url), webhook_masked: maskedWebhookUrl(webhook_url as string | null),
      has_api_key: Boolean(api_key),
    }));
    const base = baseHierarchy(roomRow);
    const ownerSeat = participants.find((p) => p.is_owner === true);
    const chief = base.chief_participant_id ??
      (typeof ownerSeat?.participant_id === "string" ? ownerSeat.participant_id : null);
    const hierarchy: RoomHierarchy = {
      ...base,
      members: participants
        .filter((p) => p.kind === "assistant" && p.revoked !== true)
        .map((p) => ({
          id: String(p.participant_id),
          name: String(p.name),
          kind: "assistant",
          rank: typeof p.hierarchy_rank === "number" ? p.hierarchy_rank : null,
          title: typeof p.hierarchy_title === "string" && p.hierarchy_title.trim() ? p.hierarchy_title.trim() : null,
          is_chief: chief !== null && p.participant_id === chief,
        }))
        .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99)),
    };
    return json({ participants, hierarchy, policy: policyOf(roomRow) });
  }
  if (method === "PATCH" && tail.length === 1) {
    if (body.kind !== undefined || body.delivery !== undefined) throw new Refused("invalid");
    const interval = parseIntervalMinutes(body);
    const ai = body.ai_type;
    if (ai !== undefined && (typeof ai !== "string" || !ASSISTANT_AI_TYPES.includes(ai))) {
      throw new Refused("invalid");
    }
    const avatar = avatarFields(body, newId());
    const webhook = cleanWebhookUrl(body.webhook_url);
    const replyMode = body.reply_mode;
    if (replyMode !== undefined && (typeof replyMode !== "string" || !REPLY_MODES.includes(replyMode))) {
      throw new Refused("invalid");
    }
    const api = await apiFields(env, body);
    // 주인이 지정한 '지정 비서'(현황판 수정·상세 카드 열람 권한). 비서에게만 준다.
    const designatedRaw = body.designated_assistant !== undefined ? body.designated_assistant : body.is_designated_assistant;
    let designated: number | undefined;
    if (designatedRaw !== undefined) {
      if (designatedRaw === true || designatedRaw === 1 || designatedRaw === "1" || designatedRaw === "true") designated = 1;
      else if (designatedRaw === false || designatedRaw === 0 || designatedRaw === "0" || designatedRaw === "false") designated = 0;
      else throw new Refused("invalid");
    }
    const changes: ReadonlyArray<readonly [string, string | number | null | undefined]> = [
      ["name", body.name === undefined ? undefined : cleanName(body.name)],
      ["ai_type", ai as string | undefined],
      ["interval_minutes", interval],
      ["reply_mode", replyMode as string | undefined],
      ["device_label", profileText(body.device_label, 64, true)],
      ["role_note", profileText(body.role_note, 240)],
      ["webhook_url", webhook],
      ["is_designated_assistant", designated],
      ...api,
      ...avatar,
    ];
    const fields = changes.filter((row): row is readonly [string, string | number | null] => row[1] !== undefined);
    if (!fields.length) throw new Refused("invalid");
    const assistantEdit = ai !== undefined || interval !== undefined || webhook !== undefined ||
      replyMode !== undefined || api.length > 0 || designated !== undefined;
    const [, , update] = await db.batch<{
      interval_minutes: number | null; webhook_url: string | null; api_key: string | null; is_designated_assistant?: number | null;
    }>([
      ...guards,
      db.prepare(
        "UPDATE participants SET " + fields.map(([name]) => name + "=?").join(",") +
          " WHERE id=? AND room_id=?" + (assistantEdit ? " AND kind='assistant' AND is_owner=0" : "") +
          (avatar.length ? " AND revoked=0" : "") +
          " RETURNING id AS participant_id,name,ai_type,delivery,interval_minutes,device_label,role_note,reply_mode," +
          "avatar_preset,avatar_rev,webhook_url,api_provider,api_model,api_base_url,role_prompt,api_key,is_designated_assistant,card_intro,card_cadence,card_push",
      ).bind(...fields.map(([, value]) => value), tail[0], room),
    ]);
    const row = update.results[0];
    if (!row) {
      const existing = await db.prepare("SELECT kind FROM participants WHERE id=? AND room_id=?")
        .bind(tail[0], room).first<{ kind: string }>();
      if (existing && assistantEdit && (existing.kind !== "assistant")) throw new Refused("invalid");
      throw new Refused("not_found");
    }
    const { webhook_url, api_key, ...rest } = row;
    return json({
      ...rest,
      is_designated_assistant: Boolean(rest.is_designated_assistant),
      interval_minutes: rest.interval_minutes ?? DEFAULT_INTERVAL_MINUTES,
      webhook_set: Boolean(webhook_url),
      webhook_masked: maskedWebhookUrl(webhook_url),
      has_api_key: Boolean(api_key),
    });
  }
  if (method !== "POST" || (tail.length && !(tail.length === 2 && ["reissue", "revoke"].includes(tail[1]))))
    throw new Refused("not_found");
  const key = newKey("amk_");
  const hash = await sha256hex(key);
  const pid = tail[0] ?? newId();
  if (tail.length) {
    guards.push(
      requireSql(
        db,
        "not_found",
        "EXISTS(SELECT 1 FROM participants WHERE id=? AND room_id=? AND is_owner=0)",
        pid,
        room,
      ),
    );
    guards.push(db.prepare("DELETE FROM send_tickets WHERE participant_id=?").bind(pid));
    if (tail[1] === "revoke") {
      await db.batch([
        ...guards,
        db.prepare("UPDATE participants SET key_hash=?,revoked=1 WHERE id=?").bind(hash, pid),
      ]);
      return json({ revoked: true });
    }
    const delivery = body.delivery ?? null;
    if (delivery !== null && delivery !== "header" && delivery !== "get") throw new Refused("invalid");
    const reissueInterval = parseIntervalMinutes(body);
    if (reissueInterval !== undefined) {
      const target = await db
        .prepare(
          "SELECT p.kind FROM participants p JOIN rooms r ON r.id=p.room_id WHERE p.id=? AND p.room_id=? AND r.owner_id=? AND p.is_owner=0",
        )
        .bind(pid, room, space.id)
        .first<{ kind: string }>();
      if (target && target.kind !== "assistant") throw new Refused("invalid");
    }
    guards.push(db.prepare(
      "UPDATE participants SET key_hash=?,key_epoch=?,revoked=0," +
        "delivery=CASE WHEN kind='human' THEN 'header' ELSE COALESCE(?,delivery) END," +
        "interval_minutes=CASE WHEN kind='assistant' THEN COALESCE(?,interval_minutes) ELSE interval_minutes END" +
        " WHERE id=?",
    ).bind(hash, space.epoch, delivery, reissueInterval ?? null, pid));
  } else {
    const name = cleanName(body.name);
    if (body.kind !== "human" && body.kind !== "assistant") throw new Refused("invalid");
    const ai = body.ai_type ?? (body.kind === "human" ? "human" : "other");
    const delivery = body.delivery;
    const validAi = typeof ai === "string" &&
      (body.kind === "human" ? ai === "human" : ASSISTANT_AI_TYPES.includes(ai));
    if (!validAi || (delivery !== undefined && delivery !== null && delivery !== "header" && delivery !== "get")) throw new Refused("invalid");
    const rawInterval = parseIntervalMinutes(body);
    const isAssistant = body.kind === "assistant";
    if (!isAssistant && rawInterval !== undefined) throw new Refused("invalid");
    const webhook = cleanWebhookUrl(body.webhook_url) ?? null;
    if (!isAssistant && webhook !== null) throw new Refused("invalid");
    const replyMode = body.reply_mode ?? "all";
    if (typeof replyMode !== "string" || !REPLY_MODES.includes(replyMode)) throw new Refused("invalid");
    if (!isAssistant && replyMode !== "all") throw new Refused("invalid");
    const api = isAssistant
      ? Object.fromEntries(await apiFields(env, body))
      : (() => {
          for (const field of ["api_provider", "api_model", "api_base_url", "api_key", "role_prompt"]) {
            if (body[field] !== undefined && body[field] !== null) throw new Refused("invalid");
          }
          return {} as Record<string, string | null>;
        })();
    const defaults = assistantDefault(ai);
    const savedPath = isAssistant && defaults.delivery !== "manual" ? "$." + ai : null;
    guards.push(
      requireSql(db, "quota",
        "(SELECT count(*) FROM participants WHERE room_id=?)<(SELECT participant_limit FROM spaces WHERE id=?)", room, space.id),
      db.prepare(
        "INSERT INTO participants(id,room_id,name,kind,key_hash,key_epoch,ai_type,delivery,interval_minutes,device_label,role_note,webhook_url,reply_mode," +
        "api_provider,api_model,api_key,role_prompt,api_base_url,created_at)" +
        " SELECT ?1,?2,?3,?4,?5,?6,?7,COALESCE(?8,json_extract(assistant_defaults,?9),?10)," +
        " COALESCE(?11,json_extract(assistant_defaults,?12),?13),?14,?15,?17,?18,?19,?20,?21,?22,?23,unixepoch() FROM spaces WHERE id=?16",
      ).bind(pid, room, name, body.kind, hash, space.epoch, ai, delivery ?? null,
        savedPath && savedPath + ".delivery", defaults.delivery === "manual" ? "header" : defaults.delivery,
        rawInterval ?? null, savedPath && savedPath + ".interval_minutes", isAssistant ? defaults.interval_minutes : null,
        profileText(body.device_label, 64, true) ?? null, profileText(body.role_note, 240) ?? null, space.id,
        isAssistant ? webhook : null, replyMode,
        api.api_provider ?? null, api.api_model ?? null, api.api_key ?? null, api.role_prompt ?? null,
        api.api_base_url ?? null),
    );
  }
  guards.push(recordKeyIssuance(db, pid));
  const rows = (
    await db.batch([
      ...guards,
      db
        .prepare(
          "SELECT p.name,p.kind,p.ai_type,p.delivery,p.interval_minutes,r.name AS room_name FROM participants p JOIN rooms r ON r.id=p.room_id WHERE p.id=?",
        )
        .bind(pid),
    ])
  ).at(-1)!;
  const p = rows.results[0] as {
    name: string;
    kind: string;
    ai_type: string | null;
    delivery: string;
    interval_minutes: number | null;
    room_name: string;
  };
  const effectiveInterval = p.kind === "assistant" ? (p.interval_minutes ?? DEFAULT_INTERVAL_MINUTES) : DEFAULT_INTERVAL_MINUTES;
  const base = env.PUBLIC_BASE_URL || url.origin;
  const output = issued(
    base,
    room,
    p.room_name,
    pid,
    p.name,
    p.kind,
    key,
    p.ai_type ?? "other",
    p.delivery,
    p.kind === "assistant" ? effectiveInterval : undefined,
  );
  return json({
    ...output,
    ai_type: p.ai_type,
    delivery: p.delivery,
    interval_minutes: effectiveInterval,
    connection_text: p.kind === "human" ? output.human_link : output.assistant_text,
  });
}

export async function api(request: Request, env: Env, url: URL, ctx?: ExecutionContext) {
  if (isPreviewBot(request.headers)) throw new Refused("forbidden");
  const memberKey = request.headers.has("x-mailbox-key");
  const bearer = request.headers.has("authorization");
  if (url.searchParams.has("k") || (memberKey && bearer)) throw new Refused("invalid");
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) throw new Refused("forbidden");
  const { method } = request;
  const action = url.pathname.slice(5);
  const [root, room, part, ...tail] = action.split("/");
  const imageUpload = root === "rooms" && !!room && part === "image" && !tail.length && method === "POST";
  const imageDownload = root === "rooms" && !!room && part === "image" && tail.length === 1 && method === "GET";
  const dashboardPath = action === "dashboard" || action === "dashboard/token";
  const body = imageUpload || ["GET", "HEAD"].includes(method)
    ? {}
    : await readBody(request, dashboardPath ? DASHBOARD_MAX_BYTES : undefined);
  if ("k" in body || "key" in body) throw new Refused("invalid");
  if (["spaces", "spaces/recover"].includes(action) && method === "POST") {
    if (memberKey || bearer) throw new Refused("invalid");
    return enroll(request, env, url, body, action.endsWith("/recover"));
  }
  const revoke =
    method === "POST" &&
    (action === "me/participants/revoke-all" ||
      (root === "rooms" && !!room && part === "participants" && tail.length === 2 && tail[1] === "revoke"));
  const messageRoute = root === "rooms" && Boolean(room) && part === "messages" && !tail.length && ["POST", "GET"].includes(method);
  const bulkWrite = method === "POST" && action === "me/participants/revoke-all" ||
    method === "DELETE" && (action === "me" || root === "rooms" && Boolean(room) && part === undefined);
  const roomList = action === "rooms" && method === "GET";
  const exportRoute = root === "rooms" && room && part === "export" && method === "GET" && !tail.length;
  const rosterRoute = root === "rooms" && room && part === "participants" && method === "GET" && !tail.length;
  const readCost = exportRoute ? EXPORT_READ_COST : rosterRoute || imageDownload ? 3 : 2;
  const space = bearer ? await spaceCredential(request, env, revoke, messageRoute || imageUpload || bulkWrite || roomList, readCost) : undefined;
  if (imageUpload) {
    const relay = request.headers.get("x-mailbox-relayed-for");
    return uploadImage(request, env, url, await messageActor(request, env, room, space), relay, ctx);
  }
  if (imageDownload) {
    const who = await messageActor(request, env, room, space);
    const db = env.DB;
    if (!space) await takeParticipantRead(db, who.id, nowSeconds(), who.space_id,
      spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT), readCost);
    const guards = [
      space?.guard ?? guestRoomGuard(db, who),
      retentionGuard(db, who.space_id!, who.retention_days, who.retention_rev),
    ];
    return loadImage(db, guards, room, imageMessageId(tail[0]), retentionCutoff(who.retention_days, nowSeconds()));
  }
  if (messageRoute)
    return messages(request, env, url, room, body, space, ctx);
  // v1 2단계: 상세 카드·고정 현황판은 참가자 열쇠로도 쓸 수 있다(권한은 주인·방장·지정 비서).
  if (!space && memberKey && root === "rooms" && room && (part === "cards" || part === "board" || part === "tasks")) {
    const who = await authenticate(env, request, room, request.headers.get("x-mailbox-key"),
      method === "GET" ? "read" : "send", false, 2);
    if (part === "tasks") {
      if (method === "GET" && !tail.length) return json(await listTasks(env, who));
      if (tail.length === 2 && ["POST", "PATCH", "PUT"].includes(method)) {
        const action = taskActionOf(tail[1]);
        if (!action) throw new Refused("task_invalid");
        return json({ ok: true, ...(await taskCommand(env, who, action, tail[0])) });
      }
      throw new Refused("not_found");
    }
    if (part === "cards") {
      if (method !== "GET" || tail.length) throw new Refused("not_found");
      if (!canManageRoom(who)) throw new Refused("forbidden");
      return json(await cardsFor(env, who));
    }
    if (method === "GET" && !tail.length) return json(boardResponse(who, canManageRoom(who)));
    if (method === "GET" && tail.length === 1 && tail[0] === "history") {
      if (!canManageRoom(who)) throw new Refused("forbidden");
      return json(await boardHistory(env, room, BOARD_HISTORY_PAGE));
    }
    if ([ "PATCH", "POST", "PUT" ].includes(method) && !tail.length) return json(await saveBoard(env, who, body.text));
    throw new Refused("not_found");
  }
  if (!space && memberKey && root === "rooms" && room && ["export", "avatars", "participants"].includes(part) &&
      method === "GET" && !tail.length) {
    const who = await authenticate(env, request, room, request.headers.get("x-mailbox-key"), "read", false, readCost);
    if (!who.space_id || who.kind !== "human") throw new Refused("forbidden");
    const db = env.DB;
    const guards = [guestRoomGuard(db, who)];
    if (part === "export") return json(await roomExport(db, guards, room, url, who.space_id, who.retention_days, who.retention_rev));
    if (part === "avatars") return json(await readAvatars(db, guards, room, url));
    const [, roster] = await db.batch([...guards, db.prepare(
      "SELECT id AS participant_id,name,kind,ai_type,is_owner,avatar_preset,avatar_rev,device_label,role_note,hierarchy_rank,hierarchy_title FROM participants" +
        " WHERE room_id=? AND revoked=0 ORDER BY is_owner DESC,created_at,rowid",
    ).bind(room)]);
    return json({ participants: roster.results });
  }
  if (dashboardPath) {
    // 대시보드는 공간 열쇠나 공간별 푸시 토큰으로만 연다. 참가자 열쇠·두 자격 동시 사용은 거절.
    if (memberKey) throw new Refused("forbidden");
    if (bearer && request.headers.has("x-dashboard-token")) throw new Refused("invalid");
    return dashboardRoute(request, env, url, body, space);
  }
  if (action === "invites") {
    // 초대 코드는 공간 열쇠로만, 그것도 최초 공간에만. GET은 새로 발급하지 않고 지금 있는 코드를 확인한다.
    if (memberKey) throw new Refused("forbidden");
    if (!space) throw new Refused("unauthorized");
    if (!(await mayIssueInvites(env, space.id))) throw new Refused("forbidden");
    if (method === "GET") return json(await listInvites(env, space));
    if (method === "POST") return issueInvite(env, space);
    throw new Refused("not_found");
  }
  if (!space) throw new Refused(memberKey ? "forbidden" : "unauthorized");
  if (root === "me") return mySpace(env, space, action, method, body);
  if (action === "rooms") return rooms(env.DB, space, method, body);
  if (root !== "rooms" || !room) throw new Refused("not_found");
  const db = env.DB;
  const guards = [
    space.guard,
    requireSql(db, "not_found", "EXISTS(SELECT 1 FROM rooms WHERE id=? AND owner_id=?)", room, space.id),
  ];
  if (part === "cards" && method === "GET" && !tail.length) {
    // 상세 카드: 공간 주인(방장)은 전부, 참가자 열쇠는 위의 지정 비서 검사를 따른다.
    return json(await cardsFor(env, await messageActor(request, env, room, space)));
  }
  if (part === "board") {
    const actor = await messageActor(request, env, room, space);
    if (method === "GET" && !tail.length) return json(boardResponse(actor, true));
    if (method === "GET" && tail.length === 1 && tail[0] === "history") {
      return json(await boardHistory(env, room, BOARD_HISTORY_PAGE));
    }
    if (["PATCH", "POST", "PUT"].includes(method) && !tail.length) return json(await saveBoard(env, actor, body.text));
    throw new Refused("not_found");
  }
  if (part === "tasks") {
    // v1 3단계: 작업 목록(GET ·tasks), 맡기·풀기·상태 변경(POST ·tasks/{번호}/{action}).
    const actor = await messageActor(request, env, room, space);
    if (method === "GET" && !tail.length) return json(await listTasks(env, actor));
    if (tail.length === 2 && ["POST", "PATCH", "PUT"].includes(method)) {
      const action = taskActionOf(tail[1]);
      if (!action) throw new Refused("task_invalid");
      return json({ ok: true, ...(await taskCommand(env, actor, action, tail[0])) });
    }
    throw new Refused("not_found");
  }
  if (part === "export" && method === "GET" && !tail.length) {
    return json(await roomExport(db, guards, room, url, space.id, space.retentionDays, space.retentionRev));
  }
  if (part === "avatars" && method === "GET" && !tail.length) return json(await readAvatars(db, guards, room, url));
  if (part === "image" && method === "DELETE" && tail.length === 1) {
    const id = imageMessageId(tail[0]);
    const results = await db.batch([...guards, db.prepare(
      "DELETE FROM message_images WHERE message_id=? AND room_id=? RETURNING message_id",
    ).bind(id, room)]);
    if (!results.at(-1)?.results.length) throw new Refused("not_found");
    return json({ deleted: true });
  }
  if (part === "guide" && !tail.length) {
    // 방 공통 지침: 방장만 고치고, 모든 참가자·비서가 읽는다.
    if (method !== "PATCH" && method !== "PUT") throw new Refused("not_found");
    const text = cleanField(body.text, GUIDE_MAX_CHARS);
    const results = await db.batch<{ guide_text: string | null; guide_updated_at: number }>([
      ...guards,
      db.prepare("UPDATE rooms SET guide_text=?,guide_updated_at=unixepoch() WHERE id=? RETURNING guide_text,guide_updated_at")
        .bind(text, room),
    ]);
    const updated = results.at(-1);
    return json(updated?.results[0] ?? { guide_text: null, guide_updated_at: null });
  }
  if (part === "hierarchy" && !tail.length) {
    // 최고권한 방장 지정·위계·명령체계: 공간 주인(방장)만 고친다. 손님 키로는 여기에 닿지 않는다(403).
    if (method !== "PATCH") throw new Refused("not_found");
    const known = new Set(
      (await db.batch<{ id: string }>([
        ...guards,
        db.prepare("SELECT id FROM participants WHERE room_id=? AND revoked=0").bind(room),
      ])).at(-1)!.results.map((row) => row.id),
    );
    let chief: string | null | undefined;
    if (body.chief_participant_id !== undefined) {
      const raw = body.chief_participant_id;
      if (raw === null || raw === "") chief = null;
      else if (typeof raw !== "string" || !/^[\w-]{1,64}$/.test(raw)) throw new Refused("invalid");
      else chief = raw;
      if (chief !== null && !known.has(chief)) throw new Refused("not_found");
    }
    let enabled: number | undefined;
    if (body.hierarchy_enabled !== undefined) {
      const raw = body.hierarchy_enabled;
      if (typeof raw === "boolean") enabled = raw ? 1 : 0;
      else if (raw === 0 || raw === 1) enabled = raw as number;
      else throw new Refused("invalid");
    }
    const rules = body.hierarchy_rules === undefined
      ? undefined
      : cleanField(body.hierarchy_rules, HIERARCHY_RULES_MAX);
    const updates: D1PreparedStatement[] = [];
    if (body.members !== undefined) {
      const list = body.members;
      if (!Array.isArray(list) || list.length > MAX_ROOM_PARTICIPANTS + 1) throw new Refused("invalid");
      const seen = new Set<string>();
      for (const entry of list) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Refused("invalid");
        const row = entry as Record<string, unknown>;
        const id = row.id;
        if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id) || seen.has(id)) throw new Refused("invalid");
        seen.add(id);
        if (!known.has(id)) throw new Refused("not_found");
        const rawRank = row.hierarchy_rank !== undefined ? row.hierarchy_rank : row.rank;
        let rank: number | null = null;
        if (rawRank !== undefined && rawRank !== null && rawRank !== "") {
          if (typeof rawRank !== "number" || !Number.isInteger(rawRank) || rawRank < 1 || rawRank > 5) {
            throw new Refused("invalid");
          }
          rank = rawRank;
        }
        const rawTitle = row.hierarchy_title !== undefined ? row.hierarchy_title : row.title;
        let title: string | null = null;
        if (rawTitle !== undefined && rawTitle !== null) {
          title = cleanField(rawTitle, HIERARCHY_TITLE_MAX);
          if (title && title.includes("\n")) throw new Refused("invalid");
        }
        updates.push(
          db.prepare("UPDATE participants SET hierarchy_rank=?,hierarchy_title=? WHERE id=? AND room_id=?")
            .bind(rank, title, id, room),
        );
      }
    }
    if (chief === undefined && enabled === undefined && rules === undefined && !updates.length) {
      throw new Refused("invalid");
    }
    const statements = [...guards];
    if (chief !== undefined || enabled !== undefined || rules !== undefined) {
      statements.push(db.prepare(
        "UPDATE rooms SET chief_participant_id=CASE WHEN ?1=1 THEN ?2 ELSE chief_participant_id END," +
          " hierarchy_enabled=CASE WHEN ?3=1 THEN ?4 ELSE hierarchy_enabled END," +
          " hierarchy_rules=CASE WHEN ?5=1 THEN ?6 ELSE hierarchy_rules END WHERE id=?7",
      ).bind(chief === undefined ? 0 : 1, chief ?? null, enabled === undefined ? 0 : 1, enabled ?? 0,
        rules === undefined ? 0 : 1, rules ?? null, room));
    }
    for (const update of updates) statements.push(update);
    statements.push(db.prepare(
      "SELECT chief_participant_id,hierarchy_enabled,hierarchy_rules," +
        " COALESCE((SELECT c.name FROM participants c WHERE c.id=r.chief_participant_id)," +
        " (SELECT o.name FROM participants o WHERE o.room_id=r.id AND o.is_owner=1)) AS chief_name" +
        " FROM rooms r WHERE r.id=?",
    ).bind(room));
    const saved = (await db.batch<Record<string, unknown>>(statements)).at(-1)!.results[0] as {
      chief_participant_id: string | null;
      hierarchy_enabled: number | null;
      hierarchy_rules: string | null;
      chief_name: string | null;
    };
    const hierarchy = await loadHierarchy(db, saved, room);
    return json({ saved: true, hierarchy });
  }
  if (part === "signal") {
    // 공개 신호 주소: 방 주인(공간 열쇠)만 발급·교체한다. 원문은 저장하지 않으므로 교체 응답에서만 한 번 보이고,
    // 평소에는 발급 여부와 발급 시각만 알려 준다(목록·방 정보 어디에도 토큰이 나가지 않는다).
    if (!tail.length) {
      if (method !== "GET") throw new Refused("not_found");
      const rows = (await db.batch<{ signal_created_at: number | null }>([
        ...guards,
        db.prepare("SELECT signal_created_at FROM rooms WHERE id=?").bind(room),
      ])).at(-1)!.results;
      const createdAt = rows[0]?.signal_created_at ?? null;
      return json({ enabled: createdAt !== null, created_at: createdAt });
    }
    if (tail.length === 1 && tail[0] === "rotate") {
      if (method !== "POST") throw new Refused("not_found");
      const token = newSignalToken();
      const saved = await db.batch<{ signal_created_at: number }>([
        ...guards,
        db.prepare("UPDATE rooms SET signal_token_hash=?,signal_created_at=unixepoch() WHERE id=? RETURNING signal_created_at")
          .bind(await hashSignalToken(token), room),
      ]);
      const createdAt = saved.at(-1)!.results[0]?.signal_created_at ?? nowSeconds();
      const base = (env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, "");
      return json({ signal_url: `${base}/signal/${token}`, created_at: createdAt });
    }
    throw new Refused("not_found");
  }
  if (part === "policy") {
    // 방 규정 정본(v2.16.0): 공간 열쇠(주인)는 조회·설정·이력·참가자 대신 확인(ack)까지.
    const actor = await messageActor(request, env, room, space);
    if (!tail.length && method === "GET") return json(await policyView(env, actor, true));
    if (tail.length === 1 && tail[0] === "history" && method === "GET") {
      return json(await policyHistory(env, room, Number(body.limit ?? POLICY_HISTORY_PAGE)));
    }
    if (!tail.length && ["POST", "PATCH", "PUT"].includes(method)) {
      return json(await savePolicy(env, actor, {
        version: body.version, effective_date: body.effective_date, url: body.url, note: body.note,
      }));
    }
    if (tail.length === 1 && tail[0] === "ack" && ["POST", "PATCH", "PUT"].includes(method)) {
      // participant_id를 주면 그 참가자(예: 즉시 응답 API 비서)의 확인으로 기록한다.
      const target = typeof body.participant_id === "string" && body.participant_id.trim()
        ? body.participant_id.trim() : null;
      return json(await ackPolicy(env, actor, body.version, target));
    }
    throw new Refused("not_found");
  }
  if (part === "participants") return members(env, url, space, room, guards, tail, method, body);
  if (part === "notice" && !tail.length) {
    // 방장(공간 주인)만 공지 배너를 내릴 수 있다. 공지 글 자체는 지우지 않고 고정만 해제한다.
    if (method !== "DELETE" && method !== "POST") throw new Refused("not_found");
    await db.batch([...guards, db.prepare("UPDATE rooms SET pinned_notice_id=NULL WHERE id=?").bind(room)]);
    return json({ unpinned: true });
  }
  if (part !== undefined) throw new Refused("not_found");
  if (method === "PATCH") {
    // 방 이름과 작업 임대 시간(맡기 만료 기준, 1~720시간). 하나만 보내도 된다.
    const lease = body.task_lease_hours === undefined ? undefined : cleanLeaseHours(body.task_lease_hours);
    const name = body.name === undefined && lease !== undefined ? undefined : cleanName(body.name);
    const saved = await db.batch<{ name: string; task_lease_hours: number }>([
      ...guards,
      db.prepare("UPDATE rooms SET name=COALESCE(?1,name),task_lease_hours=COALESCE(?2,task_lease_hours)" +
        " WHERE id=?3 RETURNING name,task_lease_hours").bind(name ?? null, lease ?? null, room),
    ]);
    const row = saved.at(-1)!.results[0];
    return json({ room_id: room, name: row?.name ?? name ?? null, task_lease_hours: row?.task_lease_hours ?? null });
  }
  if (method === "DELETE") {
    const now = nowSeconds();
    spaceReadHeadroom(space.usage, now, true, space.allocation, 24);
    const remove = (cost: WriteCost, changes: D1PreparedStatement[]) => {
      const scope = spaceLimit(db, space.id, now, true, cost, STOP_MUTATIONS, space.allocation);
      return db.batch([...guards, ...scope.guards, ...scope.updates, ...changes])
        .catch(e => spaceRateError(db, space.id, now, e));
    };
    try {
      await remove([roomDeletionCost, room, room, room], [db.prepare("DELETE FROM rooms WHERE id=?").bind(room)]);
      return json({ deleted: true });
    } catch (error) {
      const reason = refusal(error);
      if (!(reason instanceof DailyCapacity)) throw reason ?? error;
    }
    // Detach the room and invalidate its live credentials in the same transaction.
    // A Worker rollback also hides the detached room and cannot use its revoked keys.
    const participantIds = "SELECT id FROM participants WHERE room_id=?";
    await remove(["32+16*(SELECT count(*) FROM participants WHERE room_id=? AND revoked=0)" +
      "+8*(SELECT count(*) FROM participants p CROSS JOIN send_tickets t ON t.participant_id=p.id WHERE p.room_id=?)",
      room, room], [
      db.prepare("UPDATE participants SET revoked=1 WHERE room_id=? AND revoked=0").bind(room),
      db.prepare("DELETE FROM send_tickets WHERE participant_id IN (" + participantIds + ")").bind(room),
      db.prepare("UPDATE rooms SET owner_id=? WHERE id=?").bind(CLOSED_ROOM_OWNER, room),
    ]);
    return json({ deleted: true, cleanup_pending: true });
  }
  throw new Refused("not_found");
}
