import { invoke } from "@tauri-apps/api/core";
import { emit, listen, emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { state, initStore, saveStore, indexById, activeIndex, defaultIndex, applyTheme, visibleIndexes, setIndexHidden as setIndexHiddenCore, trashIndex } from "./store.js";
import { applyTemplate } from "./templates.js";
import { initEntitlements, onEntitlements, currentPlan, canAddIndex, upsellText } from "./entitlements.js";
import { THEMES } from "./themes.js";
import { getLayout, panelRect, STRIP_W } from "./layout.js";
import { applyDarkMode, bindDarkMode } from "./darkmode.js";
import {
  markReminderFired,
  toastEnqueue,
  toastRemove,
  toastPromote,
  TOAST_MS,
  TOAST_W,
  TOAST_ITEM_H,
  TOAST_GAP,
  TOAST_PAD,
} from "./reminders.js";

const win = getCurrentWindow();
const listEl = document.getElementById("handleList");

let lay = null;
let activeId = null;
let dragging = false;
let snapTimer = 0;
let downstream = false;
let pendingDelete = null; // { id, timer } — 우클릭으로 무장된 삭제 대기 핸들

// L-1 — 한도는 "추가"만 막는다. 한도에 닿으면 Pro가 아닌 플랜에서는 + 자리를 잠금 표시로
// 남겨 누르면 설정 › 라이선스로 안내하고(한도에 닿은 곳에서만 upsell), Pro 상한에서는 숨긴다.
const canAdd = () => canAddIndex(state.indexes.length, currentPlan());
const showAdd = () => canAdd() || currentPlan() !== "pro";

function render() {
  listEl.innerHTML = "";
  const hh = lay ? lay.hh : 96;
  // R-07 — 숨긴 인덱스는 스트립에 렌더하지 않는다 (데이터는 유지, 표시만 제외).
  visibleIndexes().forEach((idx) => {
    const el = document.createElement("div");
    const armed = pendingDelete && pendingDelete.id === idx.id;
    el.className = "handle" + (idx.id === activeId ? " active" : "") + (armed ? " del-armed" : "");
    el.style.height = Math.round(hh) + "px";
    el.style.setProperty("--hbg", idx.bg);
    el.style.setProperty("--hfg", idx.fg);
    const chars = (armed ? "삭제" : idx.title || "메모").slice(0, 8).split("");
    chars.forEach((c) => {
      const sp = document.createElement("span");
      sp.className = "ch";
      sp.textContent = c === " " ? "\u00a0" : c;
      el.appendChild(sp);
    });
    el.dataset.id = idx.id;
    el.title = armed ? "한 번 더 클릭하면 삭제" : idx.title;
    listEl.appendChild(el);
  });
  if (showAdd()) {
    const add = document.createElement("div");
    const locked = !canAdd();
    add.className = "handle-add" + (locked ? " locked" : "");
    add.textContent = "+";
    add.title = locked ? upsellText("indexes", currentPlan()) : "메모 추가";
    listEl.appendChild(add);
  }
}

async function place(show = true) {
  lay = await getLayout(state, showAdd());
  await invoke("place_handles", {
    x: lay.x,
    y: lay.y,
    w: STRIP_W,
    h: Math.round(lay.stripH),
    visible: show && state.common.mode !== "shortcut",
  });
}

let lastLayoutSig = "";
let lastRenderSig = "";

function layoutSig() {
  // 전체 개수는 + 버튼(ADD_H) 유무를, visible 개수는 스트립 높이를 바꾼다 — 둘 다 시그니처에 포함.
  return [state.common.side, state.common.monitor, state.common.anchor, state.common.mode, state.indexes.length, visibleIndexes().length, showAdd()].join("|");
}

function renderSig() {
  const h = lay ? Math.round(lay.hh) : 96;
  return activeId + "#" + h + "#" + currentPlan() + canAdd() + "#" + visibleIndexes().map((i) => i.id + i.title + i.bg + i.fg).join(",");
}

async function refresh() {
  const ls = layoutSig();
  if (ls !== lastLayoutSig) {
    await place(true);
    lastLayoutSig = ls;
  }
  const rs = renderSig();
  if (rs !== lastRenderSig) {
    render();
    lastRenderSig = rs;
  }
}

// R-06/D-5 — 새 인덱스 생성. templateId가 있으면 코어 applyTemplate로 본문을
// 채우고 템플릿 이름을 제목으로 쓴다(기존 빈 메모와 같은 저장·열림 경로).
async function addIndex(templateId = null) {
  if (!canAdd()) return;
  const n = state.indexes.length + 1;
  const fresh = defaultIndex(n);
  fresh.theme = (n - 1) % THEMES.length;
  applyTheme(fresh, fresh.theme);
  const tpl = templateId ? (state.templates || []).find((t) => t && t.id === templateId) : null;
  if (tpl) {
    fresh.content = applyTemplate(tpl) || "";
    const nm = (tpl.name || "").trim().slice(0, 8); // 제목은 스트립 8자 계약과 동일
    if (nm) fresh.title = nm;
  }
  state.indexes.push(fresh);
  await saveStore({ immediate: true });
  await refresh();
  await open(fresh.id);
}

async function removeIndex(id) {
  if (state.indexes.length <= 1) return;
  const wasActive = activeId === id;
  // v3 — 영구 삭제가 아니라 휴지통 이동(설정 › 저장에서 보존 기간 안에 복원). 전부 숨김
  // 방지·lastIndexId 폴백도 코어가 맡는다.
  if (!trashIndex(id)) return;
  if (pendingDelete) {
    clearTimeout(pendingDelete.timer);
    pendingDelete = null;
  }
  await saveStore({ immediate: true });
  if (wasActive) {
    activeId = null;
    await invoke("hide_panel");
  }
  await refresh();
}

function armDelete(id) {
  if (state.indexes.length <= 1) return;
  if (pendingDelete) clearTimeout(pendingDelete.timer);
  pendingDelete = {
    id,
    timer: setTimeout(() => {
      pendingDelete = null;
      render();
    }, 2600),
  };
  render();
}

async function open(id) {
  const idx = indexById(id);
  if (!idx) return;
  if (activeId === id) {
    await close();
    return;
  }
  lay = await getLayout(state, showAdd());
  const r = panelRect(idx, lay);
  activeId = id;
  state.common.lastIndexId = id;
  await saveStore({ immediate: true });
  render();
  await invoke("show_panel", { x: r.x, y: r.y, w: r.w, h: r.h, indexId: id });
}

async function close() {
  activeId = null;
  render();
  await invoke("hide_panel");
}

async function toggle() {
  if (activeId) await close();
  else {
    const idx = activeIndex();
    if (idx) await open(idx.id);
  }
}

async function step(dir) {
  // R-07 — ↑/↓ 순환은 표시 중인 인덱스만 대상으로 한다 (숨긴 인덱스 건너뜀).
  const list = visibleIndexes();
  if (!list.length) return;
  const cur = list.findIndex((i) => i.id === activeId);
  const base = cur >= 0 ? cur : Math.max(0, list.findIndex((i) => i.id === state.common.lastIndexId));
  const next = list[(base + dir + list.length) % list.length];
  if (next && next.id !== activeId) await open(next.id);
}

// R-07 — Ctrl+번호 직접 열기: 번호는 스트립에 보이는 순서 기준 n번째 visible 인덱스.
async function openNthVisible(n) {
  const idx = visibleIndexes()[(n || 1) - 1];
  if (idx) await open(idx.id);
}

/* ---------------- 템플릿 선택 창 (D-5, R-06) ---------------- */
//
// 스트립 `+` 클릭 시 40px 스트립 안이 아니라 패널 위치에 뜨는 작은 선택 창.
// 창(pick)은 setup에서 미리 생성돼 있고 여기서 위치·표시만 지시한다 — Esc·
// 외부 클릭 취소와 항목 선택은 pick.js가 guseok://pick-* 이벤트로 되돌린다.
// 선택 시 기존 addIndex 경로로 생성+열림.

let pickOpen = false;
const PICK_W = 200;
const PICK_ROW_H = 34;
const PICK_PAD = 12;
const PICK_MAX_H = 330;

async function openTemplatePick() {
  if (!canAdd()) return;
  const tplCount = (Array.isArray(state.templates) ? state.templates : []).filter(
    (t) => t && typeof t === "object"
  ).length;
  const h = Math.min(PICK_MAX_H, PICK_PAD + (tplCount + 1) * PICK_ROW_H);
  lay = await getLayout(state, showAdd());
  // 패널 위치 — 스트립 세로 중앙에 맞추고 작업 영역 안에 클램프한다
  // (panelRect의 y 계산과 같은 규칙을 작은 창 높이에 적용).
  const x = lay.side === "right" ? lay.wa.x + lay.wa.w - STRIP_W - PICK_W : lay.wa.x + STRIP_W;
  const y = Math.max(lay.wa.y + 8, Math.min(lay.wa.y + lay.wa.h - h - 8, lay.y + lay.stripH / 2 - h / 2));
  pickOpen = true;
  await invoke("place_pick", { x, y, w: PICK_W, h, visible: true });
}

async function closeTemplatePick() {
  if (!pickOpen) return;
  pickOpen = false;
  await invoke("place_pick", { x: 0, y: 0, w: 1, h: 1, visible: false }).catch(() => {});
}

// R-07 — 표시/숨김 코어 호출 + 스트립 재배치·재렌더. 토글 UI(phase-05-task-04)가
// 없어도 __handles 훅·모듈 import로 호출 가능하다. 데이터 계약·보호·저장은
// store.js의 setIndexHidden이 담당한다.
export async function setIndexHidden(id, hidden) {
  const ok = await setIndexHiddenCore(id, hidden);
  if (ok) await refresh();
  return ok;
}

// 드래그 종료 지점에서 가장 가까운 모니터의 좌/우 가장자리로 자석 스냅.
// 모든 모니터의 작업 영역을 후보로 두고, 그중 x 거리가 최소인 가장자리를 고른다.
async function snapToEdge(posX, posY) {
  if (downstream) return;
  downstream = true;
  try {
    const scale = await win.scaleFactor();
    const wx = posX / scale;
    const wy = posY / scale;
    const areas = await invoke("monitors");
    let best = null;
    for (const wa of areas) {
      // 상하 배치 모니터 구분용 — 드롭 y가 작업 영역 밖이면 패널티
      const outY = wy < wa.y ? wa.y - wy : wy > wa.y + wa.h ? wy - (wa.y + wa.h) : 0;
      for (const side of ["left", "right"]) {
        const targetX = side === "left" ? wa.x : wa.x + wa.w - STRIP_W;
        const d = Math.abs(wx - targetX) + outY * 0.5;
        if (!best || d < best.d) best = { d, wa, side };
      }
    }
    const wa = best ? best.wa : await invoke("work_area", { which: state.common.monitor });
    const stripH = lay ? lay.stripH : 112;
    const y = Math.max(wa.y, Math.min(wa.y + wa.h - stripH, wy));
    state.common.side = best ? best.side : state.common.side;
    state.common.monitor = String(wa.index);
    state.common.anchor = Math.max(0, Math.min(1, (y - wa.y) / Math.max(1, wa.h - stripH)));
    await place(true);
    lastLayoutSig = layoutSig();
    render();
    lastRenderSig = renderSig();
    await saveStore({ immediate: true });
  } finally {
    setTimeout(() => {
      downstream = false;
    }, 400);
  }
}

function bindDrag() {
  let pressed = null;

  listEl.addEventListener("pointerdown", (e) => {
    const el = e.target.closest(".handle");
    if (!el || e.button !== 0) return;
    pressed = { id: el.dataset.id, x: e.clientX, y: e.clientY, moved: false };
  });

  window.addEventListener("pointermove", async (e) => {
    if (!pressed || pressed.moved || !e.buttons) return;
    if (Math.abs(e.clientX - pressed.x) + Math.abs(e.clientY - pressed.y) < 5) return;
    pressed.moved = true;
    dragging = true;
    if (activeId) await close();
    try {
      await win.startDragging();
    } catch {}
  });

  window.addEventListener("pointerup", async () => {
    if (!pressed) return;
    const wasDrag = pressed.moved;
    const id = pressed.id;
    pressed = null;
    if (wasDrag) {
      clearTimeout(snapTimer);
      snapTimer = setTimeout(() => {
        dragging = false;
      }, 500);
      return;
    }
    if (pendingDelete && pendingDelete.id === id) {
      await removeIndex(id);
      return;
    }
    if (pendingDelete) {
      clearTimeout(pendingDelete.timer);
      pendingDelete = null;
      render();
    }
    await open(id);
  });

  listEl.addEventListener("click", (e) => {
    if (e.target.closest(".handle-add.locked")) openLicenseUpsell();
    else if (e.target.closest(".handle-add")) openTemplatePick();
  });

  listEl.addEventListener("contextmenu", (e) => {
    const el = e.target.closest(".handle");
    if (!el) return;
    e.preventDefault();
    armDelete(el.dataset.id);
  });
}

/* ---------------- 리마인더 토스트 (D-2, OQ-02 = 앱 내 토스트) ---------------- */
//
// Rust 스케줄러의 guseok://reminder를 받아 토스트 창으로 전달하는 대표 호스트다.
// handles 창은 패널이 닫혀 있어도(심지어 스트립이 숨겨진 단축키 모드에서도) 상주하므로
// 알림 도달이 보장된다. 토스트 창(toast.js)은 렌더만 하고, 큐·4초 타이머·위치·
// 발화 기록(lastFiredAt)은 여기서 관리한다.

const toastLive = []; // 화면에 보이는 토스트 — 최대 TOAST_MAX
const toastPending = []; // 넘친 대기분 — 자리 나면 순서대로 승격
const toastTimers = new Map(); // reminderId -> 만료 타이머

// 큐 상태를 토스트 창에 보내고 창 위치·표시를 갱신한다. 큐가 비면 숨긴다.
// 위치는 스트립 옆(오른쪽 스트립이면 왼쪽): 스트립 세로 중앙에 토스트 스택을 맞춘다.
async function syncToastWindow() {
  const items = toastLive.map((t) => ({ ...t }));
  emitTo("toast", "guseok://toast-state", { items }).catch(() => {});
  if (!items.length) {
    invoke("place_toast", { x: 0, y: 0, w: 1, h: 1, visible: false }).catch(() => {});
    return;
  }
  try {
    const l = await getLayout(state, showAdd());
    const h = items.length * TOAST_ITEM_H + (items.length - 1) * TOAST_GAP + TOAST_PAD * 2;
    const x = l.side === "right" ? l.x - TOAST_W - 8 : l.x + STRIP_W + 8;
    const y = Math.max(l.wa.y + 8, Math.min(l.y + l.stripH / 2 - h / 2, l.wa.y + l.wa.h - h - 8));
    await invoke("place_toast", { x, y, w: TOAST_W, h, visible: true });
  } catch {}
}

function scheduleToastExpiry(item) {
  clearTimeout(toastTimers.get(item.reminderId));
  toastTimers.set(
    item.reminderId,
    setTimeout(() => expireToast(item.reminderId), TOAST_MS)
  );
}

function expireToast(reminderId) {
  clearTimeout(toastTimers.get(reminderId));
  toastTimers.delete(reminderId);
  toastRemove(toastLive, toastPending, reminderId);
  for (const p of toastPromote(toastLive, toastPending)) scheduleToastExpiry(p);
  syncToastWindow();
}

function dismissToast(reminderId) {
  expireToast(reminderId); // 만료와 같은 경로 — 제거 + 승격 + 동기화
}

function clearToasts() {
  for (const t of toastTimers.values()) clearTimeout(t);
  toastTimers.clear();
  toastLive.length = 0;
  toastPending.length = 0;
  syncToastWindow();
}

function pushToast(item) {
  clearTimeout(toastTimers.get(item.reminderId)); // 같은 리마인더 재발화 시 갱신
  toastEnqueue(toastLive, toastPending, item);
  if (toastLive.includes(item)) scheduleToastExpiry(item);
  syncToastWindow();
}

/* ---------------- 저장 경고 (T-7) · 저장 파일 복구 알림 (T-1) ---------------- */

// 일반 알림 토스트 — 충돌 토스트와 같은 큐·모양(kind:"notice"). 클릭하면 설정 › 저장을 연다.
function showNotice(id, title, badge, note) {
  pushToast({ kind: "notice", reminderId: "notice:" + id, indexId: null, action: "storage", title, badge, note });
}

async function openStorageSettings() {
  await invoke("open_settings").catch(() => {});
  emit("guseok://open-tab", { tab: "storage" }).catch(() => {});
}

// 부팅 복구 결과 — 손상 store.json을 백업에서 되살렸거나(recovered), 되살릴 곳이 없어
// 저장을 멈췄으면(blocked) 알린다. blocked는 설정 › 저장을 바로 열어 선택지를 보여준다.
async function announceStoreHealth() {
  let h = null;
  try {
    h = await invoke("store_health");
  } catch {
    return;
  }
  if (!h || h.status === "ok") return;
  if (h.status === "recovered") {
    // 빈(0바이트) 파일을 복구했으면 보관한 손상본이 없다(quarantined null).
    const kept = h.quarantined ? `손상된 파일은 ${h.quarantined}로 보관했어요` : "저장 파일이 비어 있었어요";
    showNotice("store-recovered", "저장 파일을 백업에서 복구했어요", "복구", `${kept} · 복구 원본: ${h.source || "-"}`);
  } else if (h.status === "blocked") {
    showNotice("store-blocked", "저장 파일이 손상돼 저장을 멈췄어요", "저장 중지", "설정 › 저장에서 스냅샷·백업으로 복원하거나 새로 시작하세요");
    await openStorageSettings();
  }
}

/* ---------------- 동기 충돌 통지 (OQ-03 = 충돌본 보관) ---------------- */
//
// 미저장 편집을 들고 있던 창이 외부 변경을 적용하면 guseok://conflict를 쏜다.
// 이 창(상주)이 토스트 큐로 사용자에게 보여준다 — 리마인더 토스트와 같은 창·
// 같은 큐를 재사용하되 kind:"conflict"로 구분해 클릭 시 해당 메모를 연다.
// reminderId를 충돌본 경로로 삼아 emit 경로와 핸들러 경로의 이중 도착을
// toastEnqueue의 중복 제거로 흡수한다.

function showConflictToast(p) {
  const first = (p.indexes || [])[0] || {};
  const file = p.path ? String(p.path).split(/[\\/]/).pop() : null;
  invoke("qa_log", {
    msg: `conflict :: toast win=${p.win || "?"} file=${file || "FAILED"} idx=${first.id || "-"}`,
  }).catch(() => {});
  pushToast({
    kind: "conflict",
    reminderId: "conflict:" + (p.path || "failed-" + (p.win || "?")),
    indexId: first.id || null,
    title: first.title || "메모",
    note: file
      ? `편집 중이던 내용은 ${file}에 보관했어요`
      : "충돌본 보관에 실패했어요 — qa 로그를 확인해주세요",
  });
}

// CDP 테스트용 내부 훅
window.__handles = { snapToEdge, addIndex, removeIndex, armDelete, step, openNthVisible, setIndexHidden, state: () => state, lay: () => lay, toasts: () => ({ live: toastLive.length, pending: toastPending.length }), pushToast, clearToasts, openTemplatePick, closeTemplatePick, pickOpen: () => pickOpen };

// 한도에 닿은 + 클릭 — 설정 › 라이선스 탭을 열고 어떤 한도에 닿았는지 전한다.
async function openLicenseUpsell() {
  await invoke("open_settings").catch(() => {});
  emitTo("settings", "guseok://open-tab", { tab: "license", hit: "indexes" }).catch(() => {});
}

async function boot() {
  await initEntitlements();
  onEntitlements(() => refresh());
  await initStore(async (_next, meta) => {
    // R-08 — 타 창/외부 저장의 darkMode를 즉시 반영 (html.dark 토글만 — 핸들 색은 인덱스 테마 유지).
    applyDarkMode(state.common.darkMode);
    await refresh();
    // 이 창 자체가 미저장 편집을 들고 있을 때 외부 변경이 오면 충돌 — emit 경로와
    // 같은 토스트로 알리되 reminderId 중복 제거로 이중 표시는 없다.
    if (meta?.conflict) showConflictToast({ win: "handles", path: meta.conflictPath, indexes: meta.diffs });
  });
  bindDarkMode(() => state.common.darkMode); // 초기 적용 + system 모드 OS 추적
  await refresh();
  bindDrag();

  await win.onMoved(({ payload }) => {
    if (!dragging) return;
    clearTimeout(snapTimer);
    snapTimer = setTimeout(async () => {
      dragging = false;
      await snapToEdge(payload.x, payload.y);
    }, 320);
  });

  await listen("guseok://panel-closed", () => {
    activeId = null;
    render();
  });

  // 리마인더 발화 — 전 창이 받지만 전달·기록은 이 창이 대표로 담당한다(D-2).
  // lastFiredAt에 발생 시각(at)을 기록해 일회성은 inert로, 반복은 다음 발생으로
  // 스케줄이 수렴한다 — 재시작 후 같은 놓침이 재보고되지 않는 래치.
  await listen("guseok://reminder", async (e) => {
    const p = e.payload || {};
    if (!p.indexId || !p.reminderId) return;
    try {
      await markReminderFired(p.indexId, p.reminderId, p.at);
    } catch {}
    const target = indexById(p.indexId);
    pushToast({
      indexId: p.indexId,
      reminderId: p.reminderId,
      title: (target && target.title) || "메모",
      at: p.at,
      missed: !!p.missed,
      note: p.note || "",
    });
  });

  // 토스트 창의 사용자 행동 — 열기(클릭), 개별 닫기(×), 전체 닫기(Esc), 준비 통지.
  await listen("guseok://toast-open", async (e) => {
    const { indexId, reminderId, action } = e.payload || {};
    if (reminderId) dismissToast(reminderId);
    if (action === "storage") return openStorageSettings();
    if (!indexId) return;
    if (indexId !== activeId) await open(indexId); // 이미 그 메모가 열려 있으면 그대로 둔다
  });
  await listen("guseok://toast-dismiss", (e) => {
    const id = e.payload && e.payload.reminderId;
    if (id) dismissToast(id);
  });
  await listen("guseok://toast-clear", () => clearToasts());
  await listen("guseok://toast-ready", () => syncToastWindow());

  // 동기 충돌 통지 (OQ-03) — 어느 창이든 미저장 편집 위로 외부 변경을 적용하면
  // 이 이벤트가 온다. 토스트 표시는 이 창이 대표로 담당하고 qa 로그가 정본이다.
  await listen("guseok://conflict", (e) => showConflictToast(e.payload || {}));

  // T-7 — 어느 창이든 저장이 실패하면(디스크 가득 참·권한·점유·손상 차단) 이 창이 알린다.
  await listen("guseok://save-failed", (e) => {
    const err = String((e.payload && e.payload.error) || "").slice(0, 80);
    showNotice("save-failed", "변경 내용을 저장하지 못했어요", "저장 실패", err || "진단 정보를 확인해주세요");
  });
  announceStoreHealth();

  await listen("guseok://panel-open", (e) => {
    activeId = e.payload?.id || null;
    render();
  });

  // 템플릿 선택 창 (D-5) — 항목 선택이면 빈 메모("") 또는 템플릿 id로 생성,
  // 취소(Esc·외부 클릭)면 창만 닫는다. 취소는 멱등이라 선택 직후 blur 취소가
  // 뒤따라 와도 무해하다.
  await listen("guseok://pick-select", async (e) => {
    const id = e.payload && typeof e.payload.id === "string" && e.payload.id ? e.payload.id : null;
    await closeTemplatePick();
    await addIndex(id);
  });
  await listen("guseok://pick-cancel", () => closeTemplatePick());

  await listen("guseok://shortcut", async (e) => {
    const { action, n } = e.payload || {};
    if (action === "toggle") await toggle();
    else if (action === "prev") await step(-1);
    else if (action === "next") await step(1);
    else if (action === "index") await openNthVisible(n);
    else if (action === "search") await invoke("show_search");
  });

  // 부팅 리스너 등록 완료 통지 (--selftest / --demo 시작 emit 레이스 방지)
  invoke("window_ready").catch(() => {});

  invoke("register_shortcuts", { preset: state.common.openKey || "ctrl_shift_m", enabled: true, searchKey: state.common.searchKey || "ctrl_shift_f" })
    .then(() => invoke("qa_log", { msg: "PASS shortcuts :: " + (state.common.openKey || "ctrl_shift_m") }))
    .catch((e) => invoke("qa_log", { msg: "FAIL shortcuts :: " + String(e) }));

  // 자동 업데이트 — 시작 5초 뒤 GitHub Release 확인, 새 버전이 있으면 설치 후 재시작
  if (!import.meta.env.DEV) {
    setTimeout(async () => {
      try {
        const { checkForUpdate, installUpdate } = await import("./updates.js");
        const u = await checkForUpdate();
        if (u) {
          invoke("qa_log", { msg: "update found v" + u.version + " — installing" }).catch(() => {});
          await installUpdate(u);
        }
      } catch (e) {
        invoke("qa_log", { msg: "update check failed :: " + String(e) }).catch(() => {});
      }
    }, 5000);
  }
}

boot();

