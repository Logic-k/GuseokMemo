// 진단 로그 (JS 쪽) — 이 창의 처리되지 않은 오류와 저장 실패를 Rust 회전 로그
// (diag.rs, app_log_dir\guseok-memo.log)로 보낸다. 네트워크 전송은 없다.
// 메모 본문이 섞이지 않게: 큰따옴표로 감싼 조각(JSON.parse 오류 등이 입력 일부를
// 인용한다)은 "…"로 가리고, 창당 줄 수를 제한하며 같은 문구의 연속 반복은 버린다.
import { invoke } from "@tauri-apps/api/core";

const MAX_LINES = 50;
let sent = 0;
let last = "";

export function redact(text) {
  return String(text == null ? "" : text)
    .replace(/"[^"\n]*"/g, '"…"')
    .slice(0, 2000);
}

function send(level, msg) {
  const text = redact(msg);
  if (!text || text === last || sent >= MAX_LINES) return;
  last = text;
  sent++;
  invoke("diag_log", { level, msg: text }).catch(() => {});
}

export function logError(msg) {
  send("error", msg);
}

export function logWarn(msg) {
  send("warn", msg);
}

export function describeError(err) {
  if (err && err.stack) return String(err.stack);
  if (err && err.message) return String(err.message);
  return String(err);
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("error", (e) => {
    const where = `${e.filename || "?"}:${e.lineno || 0}:${e.colno || 0}`;
    const stack = e.error && e.error.stack ? "\n" + e.error.stack : "";
    send("error", `${e.message || "error"} @ ${where}${stack}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    send("error", "unhandledrejection: " + describeError(e.reason));
  });
}
