import { Refused } from "./policy";
import { DailyCapacity } from "./budget";

type Failure = "forbidden" | "quota" | "not_found" | "signup_closed" | "key_epoch_invalid" | "rate_limited" | "ticket_invalid";
export function requireSql(db: D1Database, code: Failure, condition: string, ...values: (string | number | null)[]) {
  return db.prepare(`INSERT INTO v2_assertion(failure) SELECT '${code}' WHERE NOT (${condition})`).bind(...values);
}

/** 규정 확인(ack) 중 정본이 바뀐 경우 전용 단언(정책 버전 불일치 409). */
export function policyAssert(db: D1Database, condition: string, ...values: (string | number | null)[]) {
  return db.prepare(
    "INSERT INTO policy_assertion(failure) SELECT 'policy_version_mismatch' WHERE NOT (" + condition + ")",
  ).bind(...values);
}

export function refusal(e: unknown): Refused | undefined {
  if (e instanceof Refused) return e;
  if (String(e).includes("CHECK constraint failed: capacity_daily_quota")) return new DailyCapacity();
  if (String(e).includes("CHECK constraint failed: capacity_space_daily_quota")) return new DailyCapacity(undefined, "space_day");
  if (String(e).includes("CHECK constraint failed: capacity_space_operation_quota")) return new DailyCapacity(undefined, "space_operation");
  if (String(e).includes("CHECK constraint failed: policy_assertion")) return new Refused("policy_version_mismatch");
  const code =
    /CHECK constraint failed: v2_(forbidden|quota|not_found|signup_closed|key_epoch_invalid|rate_limited|policy_changed|ticket_invalid)/.exec(
      String(e),
    )?.[1];
  if (code) return new Refused(code);
  if (String(e).includes("UNIQUE constraint failed: participants.room_id, participants.name"))
    return new Refused("name_taken");
}
