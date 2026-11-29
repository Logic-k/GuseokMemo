// 업데이트 — 공개 릴리스 저장소의 latest.json 을 확인한다(엔드포인트: tauri.conf.json plugins.updater).
// B-6: 사용자 동의 없이 설치하지 않는다. 새 버전이 있으면 변경 내용을 보여 주고 "지금 설치 / 다음에"를 묻고,
// 설치를 고르면 내려받은 뒤 모든 창의 대기 중인 저장을 끝내고(flushAllWindows) 설치·재시작한다.
// 릴리스 에셋: {제품명}_{버전}_x64-setup.exe + .sig + latest.json
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { ask } from "@tauri-apps/plugin-dialog";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { flushPendingSave } from "./store.js";

let pending = null;
let prompting = false;

const NOTES_MAX = 1200;

export async function checkForUpdate() {
  const u = await check();
  pending = u ?? null;
  return u;
}

// 설치 확인 문구 — 버전, 변경 내용(릴리스 노트), 설치하면 일어나는 일.
export function updatePromptText(u) {
  let notes = String((u && u.body) || "").replace(/\r\n/g, "\n").trim();
  if (notes.length > NOTES_MAX) notes = notes.slice(0, NOTES_MAX).trimEnd() + "\n…";
  return [
    `구석메모 v${u.version} 을(를) 설치할 수 있습니다.${u.currentVersion ? ` (지금 버전 v${u.currentVersion})` : ""}`,
    notes ? `\n변경 내용\n${notes}` : "",
    "\n지금 설치하면 메모를 모두 저장한 뒤 설치하고 앱을 다시 시작합니다.",
    "다음에를 누르면 다음 실행 때 다시 묻습니다.",
  ]
    .filter(Boolean)
    .join("\n");
}

// "지금 설치 / 다음에" 확인. 이미 묻고 있으면 중복으로 띄우지 않고 false.
export async function askToInstall(u) {
  if (!u || prompting) return false;
  prompting = true;
  try {
    return await ask(updatePromptText(u), {
      title: "구석메모 업데이트",
      kind: "info",
      okLabel: "지금 설치",
      cancelLabel: "다음에",
    });
  } finally {
    prompting = false;
  }
}

// 모든 창에 "대기 중인 편집을 지금 저장" 요청을 보내고 편집 창(panel·settings)과 자기 창의 응답을
// 기다린다(자기 창은 직접 비운다). 응답이 없는 창이 있어도 timeoutMs 뒤에는 진행한다. 응답한 창 목록을 돌려준다.
export async function flushAllWindows(timeoutMs = 2500) {
  const id = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const self = getCurrentWindow().label;
  const want = new Set(["panel", "settings"]);
  const got = new Map();
  // 자기 창은 이벤트를 기다리지 않고 먼저 비운다(자기 창이 보낸 요청에 대한 응답은 OR로 합친다).
  got.set(self, await flushPendingSave().catch(() => false));
  return new Promise((resolve) => {
    let unlisten = null;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (unlisten) unlisten();
      resolve([...got.entries()].map(([win, dirty]) => ({ win, dirty })));
    };
    const timer = setTimeout(done, timeoutMs);
    listen("guseok://flush-ack", (e) => {
      const p = e.payload || {};
      if (p.id !== id) return;
      got.set(p.win, got.get(p.win) === true || p.dirty === true);
      if ([...want].every((w) => got.has(w))) done();
    })
      .then((un) => {
        unlisten = un;
        if (finished) un();
        return emit("guseok://flush-request", { id });
      })
      .catch(done);
  });
}

// 내려받기 → 저장 플러시 → 설치 → 재시작. 내려받는 동안 생긴 편집도 플러시가 저장한다.
export async function installUpdate(u, onProgress) {
  const update = u ?? pending;
  if (!update) return;
  await update.download((ev) => {
    if (ev.event === "Progress" && onProgress) onProgress(ev.data.chunkLength);
  });
  await flushAllWindows();
  await update.install();
  await relaunch();
}
