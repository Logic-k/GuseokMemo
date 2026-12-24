import { invoke } from "@tauri-apps/api/core";
import { availableMonitors } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { state, initStore, saveStore, flushPendingSave, defaultIndex, applyTheme, migrate, setIndexHidden, defaultTemplate, defaultSnippet, trashIndex, restoreFromTrash, trashDaysLeft, retentionPolicy } from "./store.js";
import { logError } from "./diag.js";
import { insertSnippet } from "./templates.js";
import { THEMES, RATIOS, FONTS } from "./themes.js";
import {
  setReminder,
  removeReminder,
  setReminderEnabled,
  reminderStatus,
  REM_STATUS_LABEL,
  fmtReminderAt,
  repeatLabel,
  listReminders,
  toLocalIso,
} from "./reminders.js";
import { DARK_MODES, applyDarkMode, bindDarkMode } from "./darkmode.js";
import {
  LIMITS,
  PLAN_LABEL,
  limits,
  entitlements,
  currentPlan,
  initEntitlements,
  onEntitlements,
  activateLicense,
  deactivateLicense,
  canAddIndex,
  canAddUserItem,
  repeatAllowed,
  upsellText,
} from "./entitlements.js";

const win = getCurrentWindow();
const tabsEl = document.getElementById("tabs");
const bodyEl = document.getElementById("body");
const statusEl = document.getElementById("status");

const forcedTab = new URLSearchParams(location.search).get("tab");
let tab = "common";
let monitors = [];
let resetArmed = 0;
let appVersion = "";
// D-3 — 저장 탭: 마지막 외부 자동 불러오기 시각(이 창이 관찰한 것만), 실패 오류 문구,
// 비동기 렌더 시퀀스(늦게 온 렌더가 새 렌더를 덮지 않게 하는 토큰).
let lastExternalReload = null;
let storageError = "";
let storageSeq = 0;
// L-6 — 라이선스 탭: 어떤 한도에 닿아 이 탭으로 왔는지(upsell 문구용), 입력 중 키,
// 오류 문구, 해제 2단계 확인 시각.
let licenseHit = null;
let licenseDraft = "";
let licenseError = "";
let deactivateArmed = 0;

// R-07/D-5 — 인덱스 숨김 토글 눈 아이콘 (탭 행·인덱스 페이지 공용).
const EYE_ON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12S6 5.6 12 5.6 21.5 12 21.5 12 18 18.4 12 18.4 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20 20 4"/><path d="M9.8 6a9.4 9.4 0 0 1 2.2-.3c6 0 9.5 6.4 9.5 6.4a17 17 0 0 1-3.1 3.9M6.3 7.8A15.6 15.6 0 0 0 2.5 12S6 18.4 12 18.4c1.1 0 2.1-.2 3-.5"/></svg>';

const OPEN_KEYS = [
  { id: "ctrl_shift_m", label: "Ctrl + Shift + M" },
  { id: "alt_m", label: "Ctrl + Alt + M" },
  { id: "shift_space", label: "Ctrl + Shift + Space" },
  { id: "f9", label: "F9" },
];

// 검색 창 전역키 — 열기 프리셋과 겹치지 않는 별도 키셋 (main.rs shortcut_keys와 동기).
const SEARCH_KEYS = [
  { id: "ctrl_shift_f", label: "Ctrl + Shift + F" },
  { id: "ctrl_f", label: "Ctrl + F" },
  { id: "alt_f", label: "Ctrl + Alt + F" },
  { id: "f3", label: "F3" },
];

function status(msg) {
  statusEl.textContent = msg;
  clearTimeout(status._t);
  status._t = setTimeout(() => (statusEl.textContent = "모든 변경은 자동 저장됩니다"), 2200);
}

async function commit(msg = "저장됨") {
  const ok = await saveStore();
  // T-7 — 실패를 "저장됨"으로 덮지 않는다(토스트·진단 로그는 store.js가 남긴다).
  status(ok === false ? "저장하지 못했어요 · 알림과 진단 정보를 확인해주세요" : msg);
}

// T-6 — 인앱 확인 상자. 브라우저 confirm()은 창 이벤트를 막아(WebView2 자동화 포함)
// 쓰지 않는다. body에 붙여 탭 재렌더에도 남고, Esc·취소는 false. Promise<boolean>.
let closeConfirm = null; // 열린 확인 상자를 취소로 닫는 함수 — 다시 열면 앞 것을 먼저 정리
function confirmBox(title, detail, okLabel) {
  closeConfirm?.();
  return new Promise((resolve) => {
    const box = el("div", "confirm-box");
    box.id = "confirmBox";
    box.setAttribute("role", "alertdialog");
    const card = el("div", "confirm-card");
    card.append(el("div", "confirm-title", title), el("div", "confirm-detail", detail));
    const actions = el("div", "row-ctrl confirm-actions");
    const cancel = el("button", "btn", "취소");
    cancel.id = "confirmCancel";
    const ok = el("button", "btn danger", okLabel);
    ok.id = "confirmOk";
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        done(false);
      }
    };
    const done = (v) => {
      if (closeConfirm === cancelThis) closeConfirm = null;
      document.removeEventListener("keydown", onKey, true);
      box.remove();
      resolve(v);
    };
    const cancelThis = () => done(false);
    closeConfirm = cancelThis;
    cancel.onclick = () => done(false);
    ok.onclick = () => done(true);
    document.addEventListener("keydown", onKey, true);
    actions.append(cancel, ok);
    card.appendChild(actions);
    box.appendChild(card);
    document.body.appendChild(box);
    cancel.focus(); // 기본 초점은 안전한 쪽
  });
}

// 휴지통 보관 기간 문구 — 정책(Rust retention.rs)을 아직 못 읽었으면 일수 없이.
function trashWithin() {
  const days = retentionPolicy() && retentionPolicy().trashDays;
  return days ? `${days}일 안에` : "보관 기간 안에";
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function row(label, note, ctrl) {
  const r = el("div", "row");
  const left = el("div");
  left.appendChild(el("div", "row-label", label));
  if (note) left.appendChild(el("div", "row-note", note));
  const right = el("div", "row-ctrl");
  if (ctrl) right.appendChild(ctrl);
  r.append(left, right);
  return r;
}

function select(options, value, onChange, extra) {
  const s = el("select");
  options.forEach((o) => {
    const op = el("option", null, o.label);
    op.value = o.id;
    if (String(o.id) === String(value)) op.selected = true;
    s.appendChild(op);
  });
  if (extra) Object.assign(s, extra);
  s.addEventListener("change", () => onChange(s.value));
  return s;
}

function checkbox(checked, onChange) {
  const c = document.createElement("input");
  c.type = "checkbox";
  c.checked = !!checked;
  c.addEventListener("change", () => onChange(c.checked));
  return c;
}

// R-07/D-5 — 눈 아이콘 공통 토글. 마지막 visible 1개는 store 코어가 거절한다 —
// 그때는 안내만 하고 렌더를 되돌린다(아이콘 상태가 실제와 어긋나지 않게).
async function toggleIndexHidden(idx) {
  const want = !(idx.hidden === true);
  const ok = await setIndexHidden(idx.id, want);
  status(ok ? (want ? "스트립에서 숨겼어요 · 다시 누르면 표시됩니다" : "스트립에 다시 표시했어요") : "마지막 메모는 숨길 수 없어요");
  render();
}

function numberStepper(value, min, max, onChange) {
  const wrap = el("div", "row-ctrl");
  const minus = el("button", "btn", "−");
  const val = el("span", null, value + "px");
  val.style.minWidth = "44px";
  val.style.textAlign = "center";
  val.style.fontSize = "11.5px";
  const plus = el("button", "btn", "+");
  minus.onclick = () => {
    const v = Math.max(min, Math.min(max, value - 1));
    value = v;
    val.textContent = v + "px";
    onChange(v);
  };
  plus.onclick = () => {
    const v = Math.max(min, Math.min(max, value + 1));
    value = v;
    val.textContent = v + "px";
    onChange(v);
  };
  wrap.append(minus, val, plus);
  return wrap;
}

/* ---------------- tabs ---------------- */

function renderTabs() {
  tabsEl.innerHTML = "";
  const common = el("button", "tab" + (tab === "common" ? " on" : ""), "");
  common.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 3.2v2M12 18.8v2M3.2 12h2M18.8 12h2M5.8 5.8l1.4 1.4M16.8 16.8l1.4 1.4M18.2 5.8l-1.4 1.4M7.2 16.8l-1.4 1.4"/></svg>' +
    "<span>공통</span>";
  common.onclick = () => {
    tab = "common";
    render();
  };
  tabsEl.appendChild(common);

  // D-2 — 리마인더 목록·추가는 인덱스 무관한 전역 관리라 공통 다음의 고정 탭.
  const remTab = el("button", "tab" + (tab === "reminders" ? " on" : ""), "");
  remTab.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="8.4"/><path d="M12 7.4V12l3.2 2.1"/></svg>' +
    "<span>리마인더</span>";
  remTab.onclick = () => {
    tab = "reminders";
    render();
  };
  tabsEl.appendChild(remTab);

  // D-5 — 템플릿/스니펫 편집 탭 (R-06). 인덱스 무관한 전역 자산이라 리마인더처럼
  // 인덱스 탭 앞의 고정 탭.
  const tplTab = el("button", "tab" + (tab === "templates" ? " on" : ""), "");
  tplTab.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3.8" width="16" height="16.4" rx="2"/><path d="M4 9h16M9.5 9v11"/></svg>' +
    "<span>템플릿</span>";
  tplTab.id = "tplTab";
  tplTab.onclick = () => {
    tab = "templates";
    render();
  };
  tabsEl.appendChild(tplTab);

  state.indexes.forEach((idx) => {
    // R-07/D-5 — 메모 목록 각 행(탭)에 눈 아이콘 토글: 숨긴 인덱스는
    // 반투명 + "숨김" 표시, 다시 누르면 표시로 돌아온다.
    const cell = el("span", "tab-cell" + (idx.hidden === true ? " hid" : ""));
    const b = el("button", "tab" + (tab === idx.id ? " on" : ""));
    const dot = el("span", "dot");
    dot.style.background = idx.accent;
    b.appendChild(dot);
    b.appendChild(el("span", null, idx.title || "메모"));
    if (idx.hidden === true) b.appendChild(el("span", "tab-hid", "숨김"));
    b.onclick = () => {
      tab = idx.id;
      render();
    };
    const eye = el("button", "tab-eye" + (idx.hidden === true ? " off" : ""));
    eye.type = "button";
    eye.innerHTML = idx.hidden === true ? EYE_OFF : EYE_ON;
    eye.title = idx.hidden === true ? "스트립에 다시 표시" : "스트립에서 숨기기";
    eye.onclick = (e) => {
      e.stopPropagation();
      toggleIndexHidden(idx);
    };
    cell.append(b, eye);
    tabsEl.appendChild(cell);
  });

  // L-1 — 한도는 "추가"만 막는다. Pro가 아닌 플랜이 한도에 닿으면 + 자리에 잠금 버튼을
  // 두어 라이선스 탭으로 안내하고, Pro 상한(20)에서는 숨긴다.
  if (!canAddIndex(state.indexes.length, currentPlan()) && currentPlan() !== "pro") {
    const lock = el("button", "tab-add locked", "+");
    lock.id = "indexAddLocked";
    lock.title = upsellText("indexes", currentPlan());
    lock.onclick = () => {
      licenseHit = "indexes";
      tab = "license";
      render();
    };
    tabsEl.appendChild(lock);
  }
  if (canAddIndex(state.indexes.length, currentPlan())) {
    const add = el("button", "tab-add", "+");
    add.id = "indexAdd";
    add.title = "인덱스 추가";
    add.onclick = async () => {
      if (!canAddIndex(state.indexes.length, currentPlan())) return;
      const n = state.indexes.length + 1;
      const fresh = defaultIndex(n);
      fresh.theme = (n - 1) % THEMES.length;
      applyTheme(fresh, fresh.theme);
      state.indexes.push(fresh);
      tab = fresh.id;
      await commit("인덱스를 추가했어요");
      render();
    };
    tabsEl.appendChild(add);
  }

  // D-3 — 저장 폴더 탭은 탭열 맨 뒤(인덱스 + 버튼 다음)의 고정 탭.
  const stTab = el("button", "tab" + (tab === "storage" ? " on" : ""), "");
  stTab.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4.5h16v15H4z"/><path d="M8 4.5v5h8v-5"/><path d="M8 19.5v-6h8v6"/></svg>' +
    "<span>저장</span>";
  stTab.onclick = () => {
    tab = "storage";
    render();
  };
  tabsEl.appendChild(stTab);

  // L-6 — 라이선스 탭(키 입력·상태·해제).
  const licTab = el("button", "tab" + (tab === "license" ? " on" : ""), "");
  licTab.id = "licenseTab";
  licTab.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2M14 9l2 2"/></svg>' +
    "<span>라이선스</span>";
  licTab.onclick = () => {
    licenseHit = null;
    tab = "license";
    render();
  };
  tabsEl.appendChild(licTab);
}

/* ---------------- common ---------------- */

function renderCommon() {
  bodyEl.innerHTML = "";
  bodyEl.appendChild(el("p", "hint-top", "이 화면의 설정은 모든 메모에 똑같이 적용됩니다."));
  bodyEl.appendChild(el("div", "section-title", "표시"));

  const monOptions = [{ id: "auto", label: "자동 · 마우스가 있는 화면" }].concat(
    monitors.map((m, i) => ({ id: String(i), label: `${m.name || "모니터 " + (i + 1)}  (${Math.round(m.size.width)}×${Math.round(m.size.height)})` }))
  );

  bodyEl.appendChild(
    row("표시 모니터", "메모가 나타날 화면을 고정합니다.", select(monOptions, state.common.monitor, async (v) => {
      state.common.monitor = v;
      await commit();
    }))
  );

  bodyEl.appendChild(
    row("표시 위치", "오른쪽 가장자리가 기본입니다.", select(
      [
        { id: "right", label: "오른쪽" },
        { id: "left", label: "왼쪽" },
      ],
      state.common.side,
      async (v) => {
        state.common.side = v;
        await commit();
      }
    ))
  );

  // D-4 — 다크모드 선택 (common.darkMode). 메모 카드 색은 인덱스 테마가 유지하고,
  // 설정 창·패널 크롬·스트립 +·토스트·검색 창만 바뀐다. 저장 즉시 이 창에도 적용하고
  // 브로드캐스트로 나머지 창이 따라간다.
  const dmSel = select(DARK_MODES, state.common.darkMode || "system", async (v) => {
    state.common.darkMode = v;
    applyDarkMode(v);
    await commit();
  });
  dmSel.id = "darkModeSel";
  bodyEl.appendChild(
    row("다크 모드", "메모 색은 그대로 두고 앱 화면만 밝게·어둡게 합니다.", dmSel)
  );

  bodyEl.appendChild(el("div", "section-title", "동작"));
  bodyEl.appendChild(
    row("동작 방식", "마우스로 열거나, 단축키로 엽니다.", select(
      [
        { id: "mouse", label: "마우스 조작" },
        { id: "shortcut", label: "단축키 조작" },
      ],
      state.common.mode,
      async (v) => {
        state.common.mode = v;
        await commit();
      }
    ))
  );

  bodyEl.appendChild(
    row("열기 / 닫기 단축키", "Ctrl+1~9 로 인덱스를 바로 열 수 있어요.", select(OPEN_KEYS, state.common.openKey, async (v) => {
      state.common.openKey = v;
      await invoke("register_shortcuts", { preset: v, enabled: true, searchKey: state.common.searchKey || "ctrl_shift_f" }).catch(() => {});
      await commit();
    }))
  );

  bodyEl.appendChild(
    row("검색 단축키", "모든 메모의 제목·본문을 찾는 검색 창을 엽니다.", select(SEARCH_KEYS, state.common.searchKey || "ctrl_shift_f", async (v) => {
      state.common.searchKey = v;
      await invoke("register_shortcuts", { preset: state.common.openKey || "ctrl_shift_m", enabled: true, searchKey: v }).catch(() => {});
      await commit();
    }))
  );

  const delayVal = el("span", null, (state.common.peekDelay / 1000).toFixed(1) + "초");
  delayVal.style.fontSize = "11.5px";
  delayVal.style.minWidth = "38px";
  const delay = document.createElement("input");
  delay.type = "range";
  delay.min = "100";
  delay.max = "1500";
  delay.step = "50";
  delay.value = state.common.peekDelay;
  delay.addEventListener("input", () => {
    state.common.peekDelay = Number(delay.value);
    delayVal.textContent = (Number(delay.value) / 1000).toFixed(1) + "초";
  });
  delay.addEventListener("change", () => commit());
  const delayWrap = el("div", "row-ctrl");
  delayWrap.append(delay, delayVal);
  bodyEl.appendChild(row("자동 접힘 지연", "빼꼼 모드에서 마우스가 떠난 뒤 접히기까지.", delayWrap));

  bodyEl.appendChild(
    row("맞춤법 검사", "입력할 때 빨간 밑줄로 표시합니다.", checkbox(state.common.spellcheck, async (v) => {
      state.common.spellcheck = v;
      await commit();
    }))
  );

  bodyEl.appendChild(el("div", "section-title", "시작 및 데이터"));

  bodyEl.appendChild(
    row("Windows 시작 시 실행", "부팅하면 가장자리에 자동으로 나타납니다.", checkbox(state.common.autostart, async (v) => {
      state.common.autostart = v;
      try {
        await invoke("set_autostart", { enabled: v });
        await commit(v ? "시작 프로그램에 등록했어요" : "시작 프로그램에서 해제했어요");
      } catch (err) {
        status("등록 실패: " + String(err));
      }
    }))
  );

  const dataWrap = el("div", "row-ctrl");
  const backupBtn = el("button", "btn", "백업");
  const restoreBtn = el("button", "btn", "복원");
  const folderBtn = el("button", "btn", "폴더 열기");
  backupBtn.onclick = backup;
  restoreBtn.onclick = restore;
  folderBtn.onclick = () => invoke("open_data_dir").catch(() => {});
  dataWrap.append(backupBtn, restoreBtn, folderBtn);
  bodyEl.appendChild(row("백업 · 복원", "모든 인덱스를 JSON 파일 하나로 저장합니다.", dataWrap));

  const resetBtn = el("button", "btn danger", "초기화");
  resetBtn.onclick = async () => {
    if (Date.now() - resetArmed > 4000) {
      resetArmed = Date.now();
      status("한 번 더 누르면 모든 메모가 초기화됩니다");
      return;
    }
    resetArmed = 0;
    state.indexes = [];
    const fresh = defaultIndex(1);
    state.indexes.push(fresh);
    state.common.lastIndexId = fresh.id;
    tab = "common";
    await commit("초기화했어요");
    render();
  };
  bodyEl.appendChild(row("전체 초기화", "메모와 설정을 처음 상태로 되돌립니다.", resetBtn));

  bodyEl.appendChild(el("div", "section-title", "앱"));
  const updWrap = el("div", "row-ctrl");
  const updBtn = el("button", "btn", "지금 확인");
  const updStatus = el("span", null, appVersion ? "v" + appVersion : "");
  updStatus.style.fontSize = "11.5px";
  updStatus.style.minWidth = "60px";
  updBtn.onclick = async () => {
    updBtn.disabled = true;
    updStatus.textContent = "확인 중…";
    try {
      const { checkForUpdate, installUpdate } = await import("./updates.js");
      const u = await checkForUpdate();
      if (!u) {
        updStatus.textContent = "최신 버전입니다";
      } else {
        updStatus.textContent = "v" + u.version + " 설치 중…";
        await installUpdate(u, () => {});
        updStatus.textContent = "재시작합니다";
      }
    } catch (err) {
      updStatus.textContent = "확인 실패: " + String(err).slice(0, 40);
    }
    updBtn.disabled = false;
  };
  updWrap.append(updBtn, updStatus);
  bodyEl.appendChild(row("업데이트", "GitHub에서 새 버전을 확인하고 자동으로 설치합니다.", updWrap));
}

/* ---------------- index ---------------- */

function renderIndex(idx) {
  bodyEl.innerHTML = "";
  const pos = state.indexes.findIndex((i) => i.id === idx.id);
  bodyEl.appendChild(el("p", "hint-top", "이 화면의 설정은 이 인덱스의 메모에만 적용됩니다."));
  bodyEl.appendChild(el("div", "section-title", "기본"));

  const title = el("input");
  title.type = "text";
  title.maxLength = 8;
  title.value = idx.title;
  title.style.width = "130px";
  title.addEventListener("input", async () => {
    idx.title = title.value.slice(0, 8);
    renderTabs();
    await commit();
  });
  bodyEl.appendChild(row("인덱스 제목", "손잡이에 세로로 표시됩니다. (최대 8자)", title));

  const orderWrap = el("div", "row-ctrl");
  const up = el("button", "btn", "↑");
  const down = el("button", "btn", "↓");
  up.disabled = pos <= 0;
  down.disabled = pos >= state.indexes.length - 1;
  up.onclick = async () => {
    if (pos <= 0) return;
    [state.indexes[pos - 1], state.indexes[pos]] = [state.indexes[pos], state.indexes[pos - 1]];
    await commit();
    render();
  };
  down.onclick = async () => {
    if (pos >= state.indexes.length - 1) return;
    [state.indexes[pos + 1], state.indexes[pos]] = [state.indexes[pos], state.indexes[pos + 1]];
    await commit();
    render();
  };
  orderWrap.append(up, down);
  bodyEl.appendChild(row("손잡이 순서", "위아래 순서를 바꿉니다.", orderWrap));

  bodyEl.appendChild(
    row("글자 크기", "Ctrl + 휠 로도 바꿀 수 있어요.", numberStepper(idx.fontSize, 10, 40, async (v) => {
      idx.fontSize = v;
      await commit();
    }))
  );

  bodyEl.appendChild(
    row("글꼴", "선택한 글꼴이 없으면 기본 글꼴로 보입니다.", select(FONTS.map((f) => ({ id: f.id, label: f.label })), idx.font, async (v) => {
      idx.font = v;
      preview.style.fontFamily = (FONTS.find((f) => f.id === v) || FONTS[0]).css;
      await commit();
    }))
  );

  const preview = el("div", "preview-font", "오늘 할 일 · ABC 123");
  preview.style.fontFamily = (FONTS.find((f) => f.id === state.indexes.find((i) => i.id === idx.id).font) || FONTS[0]).css;
  bodyEl.appendChild(preview);

  bodyEl.appendChild(el("div", "section-title", "색상"));

  const swatches = el("div", "themes");
  THEMES.forEach((t, i) => {
    const sw = el("button", "swatch");
    sw.style.background = t.bg;
    sw.classList.toggle("on", i === idx.theme); // 선택 테두리는 .swatch.on 토큰이 그린다 (다크 대응)
    sw.title = t.name;
    sw.onclick = async () => {
      applyTheme(idx, i);
      await commit();
      render();
    };
    swatches.appendChild(sw);
  });
  bodyEl.appendChild(row("색 테마", "배경·글자·강조 색을 한 번에 바꿉니다.", swatches));

  const bg = document.createElement("input");
  bg.type = "color";
  bg.value = idx.bg;
  bg.addEventListener("input", () => {
    idx.bg = bg.value;
    idx.theme = -1;
  });
  bg.addEventListener("change", () => commit());

  const fg = document.createElement("input");
  fg.type = "color";
  fg.value = idx.fg;
  fg.addEventListener("input", () => {
    idx.fg = fg.value;
    idx.theme = -1;
  });
  fg.addEventListener("change", () => commit());

  const colors = el("div", "color-pair");
  colors.append(el("label", null, "배경"), bg, el("label", null, "글자"), fg);
  bodyEl.appendChild(row("직접 지정", "테마 대신 원하는 색을 고릅니다.", colors));

  const op = document.createElement("input");
  op.type = "range";
  op.min = "25";
  op.max = "100";
  op.step = "5";
  op.value = idx.opacity;
  const opv = el("span", null, idx.opacity + "%");
  opv.style.fontSize = "11.5px";
  opv.style.minWidth = "34px";
  op.addEventListener("input", () => {
    idx.opacity = Number(op.value);
    opv.textContent = op.value + "%";
  });
  op.addEventListener("change", () => commit());
  const opWrap = el("div", "row-ctrl");
  opWrap.append(op, opv);
  bodyEl.appendChild(row("불투명도", "메모 배경이 비치는 정도입니다.", opWrap));

  bodyEl.appendChild(el("div", "section-title", "모양"));

  bodyEl.appendChild(
    row("메모 비율", "손잡이 높이를 기준으로 크기가 정해집니다.", select(RATIOS.map((r) => ({ id: r.id, label: r.label })), idx.ratio, async (v) => {
      idx.ratio = v;
      await commit();
    }))
  );

  // R-07/D-5 — 스트립 표시/숨김 토글: 눈 아이콘 버튼, 기존 삭제 버튼 바로 위 행.
  // 숨긴 인덱스는 반투명 탭 + "숨김" 표시로도 보인다 (renderTabs 참조).
  const hidCtl = el("div", "row-ctrl");
  const hidBadge = el("span", "rem-badge", idx.hidden === true ? "숨김" : "표시 중");
  hidBadge.id = "hidBadge";
  const eyeBtn = el("button", "btn eye-btn" + (idx.hidden === true ? " off" : ""));
  eyeBtn.id = "hidEyeBtn";
  eyeBtn.innerHTML = idx.hidden === true ? EYE_OFF : EYE_ON;
  eyeBtn.title = idx.hidden === true ? "스트립에 다시 표시" : "스트립에서 숨기기";
  eyeBtn.onclick = () => toggleIndexHidden(idx);
  hidCtl.append(hidBadge, eyeBtn);
  bodyEl.appendChild(
    row(
      "스트립 표시",
      "숨기면 손잡이 스트립·검색·단축키 순환에서 빠집니다. 메모 데이터는 그대로 유지됩니다.",
      hidCtl
    )
  );

  if (state.indexes.length > 1) {
    const del = el("button", "btn danger", "이 인덱스 삭제");
    del.onclick = async () => {
      // v3 — 휴지통 이동(전부 숨김 방지·lastIndexId 폴백은 코어가 맡는다).
      if (!trashIndex(idx.id)) return;
      tab = "common";
      await commit(`휴지통으로 옮겼어요 · 설정 › 저장에서 ${trashWithin()} 되살릴 수 있어요`);
      render();
    };
    bodyEl.appendChild(row("삭제", `메모와 함께 휴지통으로 옮깁니다. 설정 › 저장에서 ${trashWithin()} 되살릴 수 있습니다.`, del));
  }
}

/* ---------------- reminders (D-2) ---------------- */

// 예약된 리마인더 전체 목록 + 추가 폼. 해제는 항목을 남긴 채 발화만 끄고(켜기로 복귀),
// 삭제는 목록에서 지운다 — 둘 다 코어 함수를 거쳐 즉시 저장·스케줄 재동기화된다.
function renderReminders() {
  bodyEl.innerHTML = "";
  bodyEl.appendChild(el("p", "hint-top", "시각이 되면 스트립 옆에 알림이 뜹니다. 클릭하면 그 메모가 열립니다."));

  // --- 추가 폼 ---
  bodyEl.appendChild(el("div", "section-title", "리마인더 추가"));
  const idxSel = select(
    state.indexes.map((i) => ({
      id: i.id,
      label: (i.title || "메모") + (i.hidden === true ? " (숨김)" : ""),
    })),
    state.indexes[0] && state.indexes[0].id,
    () => {}
  );
  idxSel.id = "remAddIndex";
  const atInput = document.createElement("input");
  atInput.type = "datetime-local";
  atInput.id = "remAddAt";
  atInput.value = toLocalIso(new Date(Date.now() + 3600000));
  const repSel = select(
    [
      { id: "none", label: "반복 없음" },
      { id: "daily", label: "매일" },
      { id: "weekly", label: "매주" },
    ],
    "none",
    () => {}
  );
  repSel.id = "remAddRepeat";
  // §4 — 반복 리마인더는 플랜 권한. 막힌 옵션은 (Pro) 표시, 기존 반복 리마인더는 그대로 둔다.
  if (!repeatAllowed(currentPlan(), "daily")) {
    for (const o of repSel.options) {
      if (o.value === "none") continue;
      o.disabled = true;
      o.textContent += " (Pro)";
    }
    repSel.title = upsellText("repeat", currentPlan());
  }
  const addBtn = el("button", "btn primary", "+ 리마인더 추가");
  addBtn.id = "remAddBtn";
  addBtn.onclick = async () => {
    const indexId = idxSel.value;
    const at = atInput.value;
    if (!at) {
      status("알림 시각을 골라주세요");
      return;
    }
    if (!repeatAllowed(currentPlan(), repSel.value)) {
      status(upsellText("repeat", currentPlan()));
      return;
    }
    const r = await setReminder(indexId, { at, repeat: repSel.value });
    if (!r) {
      status("시각 형식이 올바르지 않아요");
      return;
    }
    status("리마인더를 추가했어요");
    render();
  };
  const addWrap = el("div", "rem-add");
  addWrap.append(idxSel, atInput, repSel, addBtn);
  bodyEl.appendChild(addWrap);

  // --- 목록 ---
  const items = listReminders(state);
  bodyEl.appendChild(el("div", "section-title", `예약된 리마인더 ${items.length ? `(${items.length})` : ""}`));
  if (!items.length) {
    bodyEl.appendChild(el("p", "hint-top", "설정된 리마인더가 없어요. 메모 패널의 시계 버튼이나 위 폼으로 추가할 수 있어요."));
    return;
  }
  const now = Date.now();
  const list = el("div", "rem-rows");
  items.forEach(({ idx, r }) => {
    const st = reminderStatus(r, now);
    const rowEl = el("div", "rem-row" + (r.enabled === true ? "" : " off"));

    const left = el("div", "rem-left");
    const head = el("div", "rem-head");
    const dot = el("span", "dot");
    dot.style.background = idx.accent;
    head.append(dot, el("span", "rem-idx", idx.title || "메모"));
    const when = el("div", "rem-when" + (st.code === "missed" ? " overdue" : ""), fmtReminderAt(r.at));
    left.append(head, when);

    const mid = el("div", "rem-mid");
    mid.appendChild(el("span", "rem-rep", repeatLabel(r.repeat)));
    const badge = el("span", "rem-badge" + (st.code === "missed" ? " overdue" : ""), REM_STATUS_LABEL[st.code] || "");
    mid.appendChild(badge);
    if (r.note) mid.appendChild(el("span", "rem-note", r.note));

    const ctrl = el("div", "row-ctrl");
    const offBtn = el("button", "btn", r.enabled === true ? "해제" : "켜기");
    offBtn.onclick = async () => {
      const want = !(r.enabled === true); // setReminderEnabled가 r.enabled를 바꾸기 전에 의도를 먼저 잡는다
      await setReminderEnabled(idx.id, r.id, want);
      status(want ? "리마인더를 다시 켰어요" : "리마인더를 해제했어요");
      render();
    };
    const delBtn = el("button", "btn danger", "삭제");
    delBtn.onclick = async () => {
      await removeReminder(idx.id, r.id);
      status("리마인더를 삭제했어요");
      render();
    };
    ctrl.append(offBtn, delBtn);

    rowEl.append(left, mid, ctrl);
    list.appendChild(rowEl);
  });
  bodyEl.appendChild(list);
}

/* ---------------- 템플릿/스니펫 (D-5, R-06) ---------------- */
//
// 이름+내용 행 목록 + 추가/삭제/미리보기. 템플릿은 스트립 `+` 선택 창에서,
// 스니펫은 패널 ❖ 팝오버에서 쓴다 — 둘 다 코어(templates.js)의 치환자 규칙을
// 공유한다. builtin 행은 삭제 대신 "기본" 배지 (제공분 소실 방지), 편집은 자유.

function tplRow(item, i, kind) {
  const wrap = el("div", "tpl-row");

  const head = el("div", "tpl-head");
  const name = el("input", "tpl-name");
  name.type = "text";
  name.maxLength = 24;
  name.value = item.name || "";
  name.placeholder = "이름";
  name.addEventListener("change", async () => {
    item.name = name.value.trim();
    await commit();
  });
  head.appendChild(name);

  const ctl = el("div", "row-ctrl");
  const pvBtn = el("button", "btn tpl-pv", "미리보기");
  ctl.appendChild(pvBtn);
  if (item.builtin === true) {
    ctl.appendChild(el("span", "rem-badge", "기본"));
  } else {
    const del = el("button", "btn danger tpl-del", "삭제");
    del.onclick = async () => {
      state[kind].splice(i, 1);
      await commit(kind === "templates" ? "템플릿을 삭제했어요" : "스니펫을 삭제했어요");
      render();
    };
    ctl.appendChild(del);
  }
  head.appendChild(ctl);

  const body = el("textarea", "tpl-body");
  body.rows = kind === "templates" ? 3 : 2;
  body.value = kind === "templates" ? item.content || "" : item.text || "";
  body.spellcheck = false;
  body.placeholder = kind === "templates" ? "본문 HTML ({date} 등 치환자 가능)" : "삽입 문구 ({date} {time} 등 치환자 가능)";
  body.addEventListener("change", async () => {
    if (kind === "templates") item.content = body.value;
    else item.text = body.value;
    await commit();
  });

  // 미리보기 — 템플릿은 본문 HTML 그대로 렌더, 스니펫은 삽입 시점 치환 결과.
  const pv = el("div", "tpl-preview hidden");
  pvBtn.onclick = () => {
    if (pv.classList.contains("hidden")) {
      if (kind === "templates") pv.innerHTML = item.content || "<p><br></p>";
      else pv.textContent = insertSnippet(item.text);
      pv.classList.remove("hidden");
      pvBtn.textContent = "닫기";
    } else {
      pv.classList.add("hidden");
      pvBtn.textContent = "미리보기";
    }
  };

  wrap.append(head, body, pv);
  return wrap;
}

function tplAddRow(kind) {
  const wrap = el("div", "tpl-add");
  const name = el("input", "tpl-name");
  name.type = "text";
  name.maxLength = 24;
  name.placeholder = "이름";
  name.id = kind === "templates" ? "tplAddName" : "snipAddName";
  const body = el("input", "tpl-add-body");
  body.type = "text";
  body.placeholder = kind === "templates" ? "본문 HTML ({date} 치환자 가능)" : "삽입 문구 ({date} {time} 등)";
  body.id = kind === "templates" ? "tplAddBody" : "snipAddText";
  const add = el("button", "btn primary", "+ 추가");
  add.id = kind === "templates" ? "tplAddBtn" : "snipAddBtn";
  // §4 — 사용자 정의 템플릿·스니펫 수는 플랜 한도(기본 제공분 제외). 넘은 기존 항목은 그대로.
  const allowed = canAddUserItem(kind, state[kind], currentPlan());
  if (!allowed) {
    add.disabled = true;
    name.disabled = true;
    body.disabled = true;
    add.title = upsellText(kind, currentPlan());
  }
  add.onclick = async () => {
    if (!canAddUserItem(kind, state[kind], currentPlan())) {
      status(upsellText(kind, currentPlan()));
      return;
    }
    const nm = name.value.trim();
    const tx = body.value;
    if (!nm || !tx.trim()) {
      status("이름과 내용을 입력해 주세요");
      return;
    }
    if (!Array.isArray(state[kind])) state[kind] = [];
    const item =
      kind === "templates"
        ? { ...defaultTemplate(), name: nm, content: tx, builtin: false }
        : { ...defaultSnippet(), name: nm, text: tx, builtin: false };
    state[kind].push(item);
    await commit(kind === "templates" ? "템플릿을 추가했어요" : "스니펫을 추가했어요");
    render();
  };
  wrap.append(name, body, add);
  if (!allowed) {
    const box = el("div");
    const note = el("div", "lic-upsell", upsellText(kind, currentPlan()));
    note.id = kind === "templates" ? "tplLimitNote" : "snipLimitNote";
    box.append(wrap, note);
    return box;
  }
  return wrap;
}

function renderTemplates() {
  bodyEl.innerHTML = "";
  bodyEl.appendChild(
    el("p", "hint-top", "새 메모의 시작 본문(템플릿)과 자주 쓰는 문구(스니펫)를 관리합니다. 템플릿은 스트립 + 버튼에서, 스니펫은 패널 ❖ 버튼에서 고릅니다.")
  );

  bodyEl.appendChild(el("div", "section-title", "템플릿"));
  const tplList = el("div", "tpl-rows");
  (Array.isArray(state.templates) ? state.templates : []).forEach((t, i) =>
    tplList.appendChild(tplRow(t, i, "templates"))
  );
  bodyEl.appendChild(tplList);
  bodyEl.appendChild(tplAddRow("templates"));

  bodyEl.appendChild(el("div", "section-title", "스니펫"));
  const snList = el("div", "tpl-rows");
  (Array.isArray(state.snippets) ? state.snippets : []).forEach((s, i) =>
    snList.appendChild(tplRow(s, i, "snippets"))
  );
  bodyEl.appendChild(snList);
  bodyEl.appendChild(tplAddRow("snippets"));
}

/* ---------------- 저장 (D-3) ---------------- */

// get_data_dir의 표시 계약은 {path, effectivePath, isDefault} — path는 config.json의
// 설정값(무효·폴백 중이어도 그대로), effectivePath는 store.json이 실제 있는 폴더.
// set_data_dir는 즉시 적용(포인터 재해석)이라 성공 시 "재시작 필요" 안내가 아니라
// 즉시 적용 메시지를 띄운다.

// 긴 경로의 중간 생략 — 앞 24자 + … + 뒤 28자 (D-3 "길면 중간 생략").
function ellipsizePath(p) {
  const s = String(p || "");
  if (s.length <= 56) return s;
  return s.slice(0, 24) + "…" + s.slice(-28);
}

// 설정값(path)과 실효 경로(effectivePath)의 철자 차이 흡수 — 폴백 감지용.
function normDir(s) {
  return String(s || "")
    .replace(/[\\/]+/g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
}

// 폴더 선택 결과(또는 null=기본값 복귀)를 코어에 적용한다. 다이얼로그와 분리된
// 진입점이라 CDP가 오류 경로를 그대로 검증할 수 있다 (plan_setup/cdp-storage-ui.cjs).
// 성공 시 표시를 최신 get_data_dir로 갱신, 실패 시 오류 문구만 남기고 기존 경로 유지.
export async function applyDataDir(path) {
  storageError = "";
  try {
    await invoke("set_data_dir", { path: path ?? null });
    status(path ? "저장 폴더를 변경했어요 · 기존 메모를 새 폴더로 복사했어요" : "기본 저장 폴더로 되돌렸어요");
  } catch (err) {
    storageError = String(err && err.message ? err.message : err);
    status("저장 폴더를 바꾸지 못했어요 · 기존 폴더를 계속 사용합니다");
  }
  if (tab === "storage") render();
  return !storageError;
}

async function renderStorage() {
  // 비동기 렌더 — 탭을 열 때마다 실효 경로를 다시 읽는다(다른 창·외부에서 바뀐 경우 포함).
  // 응답이 늦게 와도 탭이 바뀌었거나 새 렌더가 시작됐으면 결과를 버린다.
  const my = ++storageSeq;
  bodyEl.innerHTML = "";
  bodyEl.appendChild(el("p", "hint-top", "메모와 설정이 저장되는 폴더입니다. 바꾸면 기존 데이터를 새 폴더로 복사하고 원본은 그대로 둡니다."));
  let info = null;
  let infoErr = "";
  try {
    info = await invoke("get_data_dir");
  } catch (err) {
    infoErr = String(err && err.message ? err.message : err);
  }
  // 스냅샷 목록·저장 파일 상태 — 실패해도 탭의 나머지는 그린다.
  const [snaps, health] = await Promise.all([
    invoke("list_snapshots").catch(() => null),
    invoke("store_health").catch(() => null),
  ]);
  if (my !== storageSeq || tab !== "storage") return;
  if (!info) {
    bodyEl.appendChild(el("div", "store-err", "저장 폴더 정보를 읽지 못했어요 · " + infoErr));
    return;
  }

  renderStoreHealth(health);

  bodyEl.appendChild(el("div", "section-title", "저장 폴더"));

  // 지정 폴더가 무효(삭제·권한)면 코어가 기본 폴더로 폴백한다 — 설정값과 실효값이
  // 다르면 그 사실을 경고로 표시한다 (DataDirInfo.path의 의도된 용도).
  const fallback = !!info.path && normDir(info.path) !== normDir(info.effectivePath);

  const pathBtn = el("button", "btn store-path", ellipsizePath(info.effectivePath));
  pathBtn.id = "storagePath";
  pathBtn.title = info.effectivePath + " — 클릭하면 폴더를 엽니다";
  pathBtn.dataset.path = info.effectivePath; // 검증·접근용 원시 경로(title은 안내 문구가 붙는다)
  pathBtn.onclick = () => invoke("open_data_dir").catch(() => {});
  const kind = el("span", "rem-badge", fallback ? "폴백" : info.isDefault ? "기본" : "지정");
  kind.id = "storageKind";
  const pathCtrl = el("div", "row-ctrl");
  pathCtrl.append(kind, pathBtn);
  bodyEl.appendChild(
    row(
      "현재 저장 폴더",
      fallback ? "지정 폴더를 찾을 수 없어 기본 위치로 동작 중입니다." : info.isDefault ? "앱 기본 위치입니다." : "지정한 폴더입니다.",
      pathCtrl
    )
  );
  if (fallback) bodyEl.appendChild(el("div", "store-err", "지정된 폴더를 사용할 수 없습니다: " + info.path));

  const changeBtn = el("button", "btn", "폴더 변경…");
  changeBtn.id = "storageChange";
  changeBtn.onclick = async () => {
    const picked = await open({ directory: true, multiple: false, title: "메모 저장 폴더 선택" }).catch(() => null);
    if (!picked) return; // 취소 — 아무것도 바꾸지 않는다
    await applyDataDir(typeof picked === "string" ? picked : picked.path);
  };
  // §4 — 새 폴더 지정은 Pro·legacy. 기본값 복귀는 언제나 가능(이미 지정된 폴더도 계속 동작).
  const dirAllowed = limits(currentPlan()).customDataDir;
  if (!dirAllowed) {
    changeBtn.disabled = true;
    changeBtn.title = upsellText("dataDir", currentPlan());
  }
  const resetBtn = el("button", "btn", "기본값으로 되돌리기");
  resetBtn.id = "storageReset";
  // 이미 기본이고 지정도 없으면 누를 필요가 없다 — 폴백(지정 남아있음)이면 포인터를
  // 지우는 경로라 활성 유지.
  resetBtn.disabled = !info.path && info.isDefault;
  resetBtn.onclick = () => applyDataDir(null);
  const chgCtrl = el("div", "row-ctrl");
  chgCtrl.append(changeBtn, resetBtn);
  bodyEl.appendChild(
    row("폴더 지정", dirAllowed ? "다른 폴더(동기화 폴더 포함)에 저장합니다." : upsellText("dataDir", currentPlan()), chgCtrl)
  );

  // 쓰기 불가·미존재 경로 선택 시 — 코어가 Err를 반환하고 기존 경로를 유지한다.
  const errLine = el("div", "store-err", storageError);
  errLine.id = "storageError";
  if (!storageError) errLine.style.display = "none";
  bodyEl.appendChild(errLine);

  bodyEl.appendChild(el("div", "section-title", "자동 불러오기"));
  const watchBadge = el("span", "rem-badge", "감시 중");
  watchBadge.id = "storageWatch";
  bodyEl.appendChild(
    row(
      "외부 변경 감시",
      "다른 프로그램이나 다른 컴퓨터가 저장 파일을 바꾸면 자동으로 다시 불러옵니다." +
        (lastExternalReload
          ? " 마지막 자동 불러오기: " +
            lastExternalReload.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
          : " 이번 실행에서는 아직 외부 변경이 없었습니다."),
      watchBadge
    )
  );
  // OQ-03 확정 정책 1줄 안내 (D-3 — 같은 탭에 안내만 추가).
  bodyEl.appendChild(
    el("p", "store-note", "외부 변경과 내 미저장 편집이 충돌하면 외부본을 적용하고 내 편집은 충돌본 파일(store.conflict-*.json)로 보관합니다.")
  );

  renderSnapshots(snaps);
  renderTrash();
  renderDiagnostics();
}

// "2026-11-29T09:30:15" → "2026-11-29 09:30"
function fmtLocalStamp(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(iso || ""));
  return m ? `${m[1]} ${m[2]}` : String(iso || "");
}

// 휴지통 deletedAt(UTC ISO) → 로컬 "YYYY-MM-DD HH:MM"
function fmtUtcAsLocal(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 1024) return `${n || 0} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// T-1 — 부팅 때 손상 store.json을 만났는지. blocked면 저장이 멈춰 있으므로 선택지를 준다.
function renderStoreHealth(health) {
  if (!health || health.status === "ok") return;
  const q = health.quarantined; // 빈(0바이트) 파일을 복구했으면 보관할 내용이 없어 null
  const box = el("div", "store-banner" + (health.status === "recovered" ? " info" : ""));
  box.id = "storeHealth";
  box.dataset.status = health.status;
  if (health.status === "recovered") {
    box.appendChild(
      el(
        "p",
        "store-note",
        q
          ? `이번 실행에서 손상된 저장 파일을 발견해 ${health.source || "백업"}에서 복구했어요. 손상된 파일은 ${q}로 보관했어요.`
          : `이번 실행에서 저장 파일이 비어 있어 ${health.source || "백업"}에서 복구했어요.`
      )
    );
  } else {
    box.appendChild(
      el(
        "div",
        "store-err",
        `저장 파일(store.json)이 손상됐고 복구할 백업·스냅샷이 없어 저장을 멈췄어요.${q ? ` 손상된 파일은 ${q}로 보관했어요.` : ""} 아래 스냅샷에서 복원하거나, 공통 탭의 '복원'으로 백업 파일을 불러오거나, 새로 시작하세요.`
      )
    );
    const fresh = el("button", "btn danger", "새로 시작");
    fresh.id = "storeFresh";
    fresh.onclick = async () => {
      const ok = await confirmBox(
        "새로 시작할까요?",
        `지금 화면의 메모로 저장을 다시 시작합니다.${q ? ` 손상된 파일은 ${q}에 그대로 남습니다.` : ""}`,
        "새로 시작"
      );
      if (!ok) return;
      // 교체가 성공한 뒤에만 차단이 풀린다(Rust start_fresh) — 실패하면 계속 막혀 있다.
      let saved = true;
      try {
        await invoke("start_fresh", { json: JSON.stringify(state) });
      } catch (err) {
        saved = false;
        logError("start fresh failed: " + String(err && err.message ? err.message : err));
      }
      status(saved ? "새로 시작했어요 · 이제 변경 내용이 저장됩니다" : "저장하지 못했어요 · 진단 정보를 확인해주세요");
      render();
    };
    const ctl = el("div", "row-ctrl");
    ctl.appendChild(fresh);
    box.appendChild(ctl);
  }
  bodyEl.appendChild(box);
}

// 스냅샷 백업 (c1) — 목록(최신 먼저)과 복원. 복원은 확인 → 대기 편집 저장 → Rust가 현재
// 상태 스냅샷 → 원자적 교체 → 전 창 브로드캐스트(이 창도 다시 그린다).
function renderSnapshots(snaps) {
  const keep = retentionPolicy() && retentionPolicy().snapshotKeep;
  bodyEl.appendChild(el("div", "section-title", "스냅샷 백업"));
  bodyEl.appendChild(
    el(
      "p",
      "store-note",
      `앱을 켤 때와 하루에 한 번 저장 파일을 snapshots 폴더에 복사해 둡니다${keep ? ` (최근 ${keep}개 보관)` : ""}. 내용이 바뀌지 않았으면 새로 만들지 않습니다.`
    )
  );
  const list = el("div");
  list.id = "snapshotList";
  if (!snaps) {
    list.appendChild(el("div", "store-err", "스냅샷 목록을 읽지 못했어요"));
  } else if (!snaps.length) {
    list.appendChild(el("p", "store-note", "아직 스냅샷이 없어요 — 메모가 저장된 뒤 다음 실행부터 만들어집니다."));
  }
  for (const s of snaps || []) {
    const label = fmtLocalStamp(s.createdAt);
    const broken = s.indexCount == null;
    const btn = el("button", "btn snap-restore", "복원");
    btn.dataset.name = s.name;
    btn.disabled = broken;
    btn.onclick = async () => {
      const ok = await confirmBox(
        `${label} 스냅샷으로 되돌릴까요?`,
        `지금 메모 ${state.indexes.length}개가 이 시점의 메모 ${s.indexCount}개로 바뀝니다. 지금 상태는 복원 직전에 스냅샷으로 남겨 둡니다.`,
        "복원"
      );
      if (!ok) return;
      await flushPendingSave(); // 대기 중인 편집만 내려 복원 직전 스냅샷에 담기게(없으면 쓰지 않음)
      try {
        const r = await invoke("restore_snapshot", { name: s.name });
        status(`${label} 스냅샷으로 복원했어요` + (r && r.preSnapshot ? " · 복원 전 상태도 스냅샷으로 남겼어요" : ""));
      } catch (err) {
        status("복원하지 못했어요: " + String(err && err.message ? err.message : err));
      }
      render();
    };
    list.appendChild(row(label, broken ? "손상된 스냅샷 — 복원할 수 없어요" : `메모 ${s.indexCount}개 · ${fmtBytes(s.bytes)}`, btn));
  }
  bodyEl.appendChild(list);
}

// 한도에 닿아 휴지통에서 복원할 수 없을 때의 안내 — 한도를 넘겨 쓰던 플랜이면 지울 개수도 맞춘다.
function trashFullText() {
  const max = limits(currentPlan()).maxIndexes;
  const n = state.indexes.length;
  return `메모가 ${n}개예요(한도 ${max}개) — 복원하려면 먼저 메모 ${n - max + 1}개를 삭제하세요.`;
}

// 휴지통 (c2) — 삭제한 인덱스를 최근 삭제 순으로. 플랜 한도에 닿아 있으면 복원을 거절하고 안내한다.
function renderTrash() {
  const trash = [...(Array.isArray(state.trash) ? state.trash : [])].sort(
    (a, b) => (Date.parse(b.deletedAt) || 0) - (Date.parse(a.deletedAt) || 0)
  );
  bodyEl.appendChild(el("div", "section-title", `휴지통 ${trash.length ? `(${trash.length})` : ""}`));
  bodyEl.appendChild(el("p", "store-note", `삭제한 메모는 ${trashWithin()} 여기서 되살릴 수 있고, 그 뒤에는 영구 삭제됩니다.`));
  if (trash.length && !canAddIndex(state.indexes.length, currentPlan())) {
    bodyEl.appendChild(el("div", "store-err", trashFullText()));
  }
  const list = el("div");
  list.id = "trashList";
  if (!trash.length) list.appendChild(el("p", "store-note", "휴지통이 비어 있어요."));
  for (const entry of trash) {
    const title = (entry.index && entry.index.title) || "메모";
    const left = trashDaysLeft(entry);
    const note = `${fmtUtcAsLocal(entry.deletedAt)} 삭제` + (left == null ? "" : ` · ${left}일 뒤 영구 삭제`);
    const btn = el("button", "btn trash-restore", "복원");
    btn.dataset.id = entry.id;
    btn.onclick = async () => {
      const r = restoreFromTrash(entry.id);
      if (!r.ok) {
        status(r.reason === "full" ? trashFullText() : "이미 복원했거나 없는 항목이에요");
        render();
        return;
      }
      await commit(`'${title}' 메모를 휴지통에서 되살렸어요`);
      render();
    };
    list.appendChild(row(title, note, btn));
  }
  bodyEl.appendChild(list);
}

// 진단 정보 복사 (c3) — 버전·Windows·저장 폴더·최근 로그를 클립보드로(Rust가 사용자명을 가린다).
function renderDiagnostics() {
  bodyEl.appendChild(el("div", "section-title", "문제 해결"));
  const btn = el("button", "btn", "진단 정보 복사");
  btn.id = "diagCopy";
  btn.onclick = async () => {
    try {
      await invoke("copy_diagnostics");
      status("진단 정보를 클립보드에 복사했어요 · 문의할 때 붙여 넣어 주세요");
    } catch (err) {
      status("복사하지 못했어요: " + String(err && err.message ? err.message : err));
    }
  };
  bodyEl.appendChild(
    row(
      "진단 정보 복사",
      "앱 버전·Windows 버전·저장 폴더 경로·최근 로그 100줄을 클립보드에 복사합니다. 메모 내용과 사용자 이름은 들어가지 않고, 어디로도 전송되지 않습니다.",
      btn
    )
  );
}

/* ---------------- 라이선스 (L-6) ---------------- */

function fmtActivated(secs) {
  if (!secs) return "";
  return new Date(secs * 1000).toLocaleDateString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit" });
}

// 플랜별 한도 요약 한 줄 — 무제한은 "무제한", 불가는 "—".
function limitsLine(l) {
  const n = (v) => (v === Infinity ? "무제한" : String(v));
  return [
    `인덱스 ${l.maxIndexes}개`,
    `이미지 메모당 ${l.maxImages}장`,
    `반복 리마인더 ${l.repeatReminders ? "가능" : "—"}`,
    `사용자 템플릿·스니펫 ${n(l.maxUserTemplates)}`,
    `저장 폴더 지정 ${l.customDataDir ? "가능" : "—"}`,
  ].join(" · ");
}

function renderLicense() {
  bodyEl.innerHTML = "";
  const e = entitlements();
  const plan = currentPlan();
  bodyEl.appendChild(
    el(
      "p",
      "hint-top",
      "라이선스 키는 인터넷 연결 없이 이 PC에서 확인합니다. 키와 상태는 메모 저장 폴더와 따로 보관돼 폴더 동기화로 다른 PC에 퍼지지 않습니다."
    )
  );

  bodyEl.appendChild(el("div", "section-title", "현재 플랜"));
  const badge = el("span", "rem-badge", PLAN_LABEL[plan] || plan);
  badge.id = "licensePlan";
  badge.dataset.plan = plan;
  const planNote =
    e.source === "key"
      ? `라이선스 키로 활성화됨${e.activated_at ? " · " + fmtActivated(e.activated_at) : ""}`
      : e.source === "legacy"
        ? "라이선스 도입 전(v0.4 이하)부터 쓰던 PC — 지금 쓰는 기능을 그대로 유지합니다."
        : "무료 플랜입니다.";
  bodyEl.appendChild(row("플랜", planNote, badge));
  if (e.source === "key") {
    const info = el("span", "lic-info", `발급일 ${e.issued || "-"} · PC ${e.seats || "-"}대까지 · 키 …${e.key_hint || ""}`);
    info.id = "licenseInfo";
    bodyEl.appendChild(row("키 정보", e.max_major != null ? `v${e.max_major}.x 업데이트 포함` : "", info));
  }
  const lim = el("div", "row-note", limitsLine(limits(plan)));
  lim.id = "licenseLimits";
  bodyEl.appendChild(lim);
  if (e.key_error) {
    const err = el("div", "store-err", "저장된 키를 쓸 수 없어요 · " + e.key_error);
    err.id = "licenseKeyError";
    bodyEl.appendChild(err);
  }

  // 한도에 닿아 들어온 경우에만 Pro 안내를 보인다(상시 노출 없음).
  if (licenseHit && plan !== "pro") {
    const up = el("div", "lic-upsell", upsellText(licenseHit, plan) + " — Pro: " + limitsLine(LIMITS.pro));
    up.id = "licenseUpsell";
    bodyEl.appendChild(up);
  }

  bodyEl.appendChild(el("div", "section-title", e.source === "key" ? "다른 키로 바꾸기" : "라이선스 키 입력"));
  const ta = el("textarea", "lic-key");
  ta.id = "licenseKey";
  ta.rows = 3;
  ta.spellcheck = false;
  ta.placeholder = "GSM1-로 시작하는 키 전체를 붙여 넣으세요";
  ta.value = licenseDraft;
  ta.addEventListener("input", () => (licenseDraft = ta.value));
  bodyEl.appendChild(ta);
  const act = el("button", "btn primary", "활성화");
  act.id = "licenseActivate";
  act.onclick = async () => {
    const key = ta.value.trim();
    if (!key) {
      licenseError = "키를 붙여 넣어 주세요";
      render();
      return;
    }
    act.disabled = true;
    try {
      const r = await activateLicense(key);
      licenseDraft = "";
      licenseError = "";
      licenseHit = null;
      status(`${PLAN_LABEL[r.plan] || r.plan} 라이선스를 활성화했어요`);
    } catch (err) {
      licenseError = String(err && err.message ? err.message : err);
    }
    render();
  };
  const actWrap = el("div", "row-ctrl");
  actWrap.appendChild(act);
  if (e.source === "key") {
    // 해제는 2단계(4초 안에 한 번 더) — 브라우저 confirm 대화상자를 쓰지 않는다.
    const armed = Date.now() - deactivateArmed < 4000;
    const de = el("button", "btn" + (armed ? " danger" : ""), armed ? "한 번 더 누르면 해제" : "이 PC에서 해제");
    de.id = "licenseDeactivate";
    de.onclick = async () => {
      if (Date.now() - deactivateArmed >= 4000) {
        deactivateArmed = Date.now();
        render();
        // 4초 안에 다시 누르지 않으면 원래 버튼으로 되돌린다.
        setTimeout(() => {
          if (tab === "license" && deactivateArmed && Date.now() - deactivateArmed >= 4000) renderUnlessBusy();
        }, 4100);
        return;
      }
      deactivateArmed = 0;
      try {
        const r = await deactivateLicense();
        licenseError = "";
        status(`이 PC에서 라이선스를 해제했어요 · 현재 ${PLAN_LABEL[r.plan] || r.plan}`);
      } catch (err) {
        licenseError = String(err && err.message ? err.message : err);
      }
      render();
    };
    actWrap.appendChild(de);
  }
  bodyEl.appendChild(actWrap);
  const errLine = el("div", "store-err", licenseError);
  errLine.id = "licenseError";
  if (!licenseError) errLine.style.display = "none";
  bodyEl.appendChild(errLine);

  bodyEl.appendChild(el("div", "section-title", "다른 PC로 옮기기"));
  bodyEl.appendChild(
    el(
      "p",
      "store-note",
      "키 하나로 PC 3대까지 쓸 수 있어요. 옮길 때는 이 PC에서 [이 PC에서 해제]를 누른 뒤 새 PC의 설정 › 라이선스에 같은 키를 붙여 넣으세요. 오프라인 방식이라 해제는 자가 신고로 처리되며, 해제해도 메모는 그대로 남습니다."
    )
  );
}

/* ---------------- data ---------------- */

async function backup() {
  const path = await save({
    defaultPath: "guseok-memo-backup.json",
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (!path) return;
  const clean = JSON.parse(JSON.stringify(state));
  await invoke("write_text_file", { path, content: JSON.stringify(clean, null, 2) });
  status("백업했어요 · " + path.split(/[\\/]/).pop());
}

async function restore() {
  const path = await open({ multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
  if (!path) return;
  await restoreFromFile(path);
}

// 파일 선택과 분리된 진입점 — CDP가 네이티브 대화상자 없이 확인 상자·스냅샷 경로를
// 검증한다(applyDataDir와 같은 패턴).
export async function restoreFromFile(path) {
  try {
    const raw = await invoke("read_text_file", { path });
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.indexes)) throw new Error("형식이 올바르지 않습니다");
    const next = migrate(parsed);
    // T-6 — 덮어쓰기 전에 확인(덮어쓸 인덱스 수)하고, 지금 상태를 스냅샷으로 남긴다.
    const file = String(path).split(/[\\/]/).pop();
    const ok = await confirmBox(
      "백업 파일로 복원할까요?",
      `지금 메모 ${state.indexes.length}개를 '${file}'의 메모 ${next.indexes.length}개로 덮어씁니다. 지금 상태는 복원 직전에 스냅샷으로 남겨 두어 설정 › 저장에서 되돌릴 수 있습니다.`,
      "덮어쓰기"
    );
    if (!ok) {
      status("복원을 취소했어요");
      return;
    }
    await flushPendingSave(); // 대기 중인 편집만 내려 복원 직전 스냅샷에 담기게
    // 스냅샷 복원과 같은 Rust 경로 — 직전 스냅샷(실패하면 중단) → 원자 교체 → src "restore"
    // 브로드캐스트로 이 창을 포함한 모든 창이 다시 그린다. 손상 차단은 교체 성공 뒤에만 풀린다.
    // state는 여기서 바꾸지 않는다(쓰기가 실패하면 메모리와 디스크가 갈라지지 않게).
    const r = await invoke("restore_backup", { json: JSON.stringify(next) });
    status("복원했어요" + (r && r.preSnapshot ? " · 복원 전 상태는 스냅샷으로 남겼어요" : ""));
  } catch (err) {
    status("복원 실패: " + String(err));
  }
}

/* ---------------- boot ---------------- */

function render() {
  renderTabs();
  const idx = state.indexes.find((i) => i.id === tab);
  if (tab === "reminders") renderReminders();
  else if (tab === "templates") renderTemplates();
  else if (tab === "storage") renderStorage();
  else if (tab === "license") renderLicense();
  else if (idx) renderIndex(idx);
  else renderCommon();
}

function isInteracting() {
  const a = document.activeElement;
  return !!a && bodyEl.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName);
}

let renderQueued = false;
function renderUnlessBusy() {
  if (isInteracting()) {
    renderQueued = true;
    return;
  }
  renderQueued = false;
  render();
}
document.addEventListener("focusout", () => {
  if (renderQueued && !isInteracting()) setTimeout(renderUnlessBusy, 0);
});
document.addEventListener("pointerup", () => {
  if (renderQueued && !isInteracting()) renderUnlessBusy();
});

async function boot() {
  await initEntitlements();
  // 활성화·해제(이 창 또는 브로드캐스트) 후 한도·탭 표시를 다시 그린다.
  onEntitlements(() => renderUnlessBusy());
  await initStore(async (_s, meta) => {
    // 외부/타 창 저장의 darkMode 변경을 즉시 반영 — html.dark 토글만이라
    // 입력 중인 컨트롤의 DOM을 건드리지 않는다.
    applyDarkMode(state.common.darkMode);
    // D-3 — 외부 저장본이 적용되면 저장 탭의 "마지막 자동 불러오기" 시각을 갱신한다.
    if (meta && meta.src === "external") lastExternalReload = new Date();
    renderUnlessBusy();
  });
  bindDarkMode(() => state.common.darkMode); // 초기 적용 + system 모드 OS 추적
  await listen("guseok://open-tab", (e) => {
    const t = e.payload?.tab;
    if (t === "index" && state.indexes[0]) tab = state.indexes[0].id;
    else if (t === "common") tab = "common";
    else if (t === "reminders") tab = "reminders";
    else if (t === "templates") tab = "templates";
    else if (t === "storage") tab = "storage";
    else if (t === "license") {
      tab = "license";
      licenseHit = e.payload?.hit || null;
    }
    renderUnlessBusy();
  });
  try {
    monitors = await availableMonitors();
  } catch {
    monitors = [];
  }
  if (forcedTab === "index" && state.indexes[0]) tab = state.indexes[0].id;
  else if (forcedTab === "reminders") tab = "reminders";
  else if (forcedTab === "templates") tab = "templates";
  else if (forcedTab === "storage") tab = "storage";
  else if (forcedTab === "license") tab = "license";
  render();
  // T-1 — 저장이 멈춘 채 부팅했으면 저장 탭(배너·'새로 시작')부터 보여준다. handles의
  // open-tab 통지는 이 창의 리스너 등록보다 먼저 올 수 있어 여기서도 직접 확인한다.
  invoke("store_health")
    .then((h) => {
      if (h && h.status === "blocked" && tab !== "storage") {
        tab = "storage";
        renderUnlessBusy();
      }
    })
    .catch(() => {});

  document.getElementById("closeBtn").onclick = () => win.close();
  document.getElementById("folderLink").onclick = (e) => {
    e.preventDefault();
    invoke("open_data_dir").catch(() => {});
  };
  getVersion()
    .then((v) => {
      appVersion = v;
      document.getElementById("versionLabel").textContent = "v" + v;
      render();
    })
    .catch(() => {});
  statusEl.textContent = "모든 변경은 자동 저장됩니다";
}

boot();


