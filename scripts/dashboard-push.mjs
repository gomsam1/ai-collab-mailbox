#!/usr/bin/env node
// 비서실 대시보드 최신화 도구 (아침 브리핑 · 수시 업데이트 공용)
//
//   node scripts/dashboard-push.mjs <payload.json>          # 대시보드 저장(PUT)
//   node scripts/dashboard-push.mjs --show                  # 저장된 대시보드 확인(GET)
//   node scripts/dashboard-push.mjs <payload.json> --show   # 저장 후 확인
//
// 토큰은 환경변수 DASHBOARD_TOKEN, 없으면 ~/.ai-collab-mailbox/dashboard_token 을 읽는다.
// 주소는 wrangler.self-host.jsonc 의 vars.PUBLIC_BASE_URL 을 쓴다(없으면 인자 --base=).
// 토큰 원문은 화면에 찍지 않는다.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const TOKEN_FILE = join(homedir(), ".ai-collab-mailbox", "dashboard_token");

function baseUrl() {
  const arg = process.argv.find((a) => a.startsWith("--base="));
  if (arg) return arg.slice(7).replace(/\/$/, "");
  const raw = readFileSync(resolve(repo, "wrangler.self-host.jsonc"), "utf8");
  const json = JSON.parse(raw.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));
  return (json.vars?.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
}

function token() {
  const fromEnv = process.env.DASHBOARD_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

async function main() {
  const base = baseUrl();
  const secret = token();
  if (!base || !secret) {
    process.stderr.write(
      "실패: 주소 또는 대시보드 토큰이 없습니다.\n" +
        "  - 토큰: 우편함 대시보드 화면의 '비서 연동 토큰(고급)'에서 발급해 " +
        "환경변수 DASHBOARD_TOKEN 또는 " + TOKEN_FILE + " 에 넣어 주세요.\n" +
        "  - 주소: wrangler.self-host.jsonc 의 vars.PUBLIC_BASE_URL 또는 --base=https://...\n",
    );
    process.exitCode = 2;
    return;
  }
  const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const show = process.argv.includes("--show");
  const headers = { accept: "application/json", "x-dashboard-token": secret };

  if (file) {
    let payload;
    try {
      payload = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      process.stderr.write("실패: payload JSON을 읽을 수 없습니다.\n");
      process.exitCode = 2;
      return;
    }
    const response = await fetch(`${base}/api/dashboard`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      process.stderr.write(`실패: ${response.status} ${body.error ?? ""}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`저장 완료: ${body.bytes}바이트, updated_at=${body.updated_at}\n`);
  }

  if (show || !file) {
    const response = await fetch(`${base}/api/dashboard`, { headers });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      process.stderr.write(`실패: ${response.status} ${body.error ?? ""}\n`);
      process.exitCode = 1;
      return;
    }
    if (!body.dashboard) {
      process.stdout.write("저장된 대시보드가 없습니다.\n");
      return;
    }
    process.stdout.write(JSON.stringify({ updated_at: body.updated_at, updated_by: body.updated_by, dashboard: body.dashboard }, null, 2) + "\n");
  }
}

await main();
