// 단축키 프리셋 — 설정 화면·handles·panel 공용. 값(id)은 store.common에 저장되고
// Rust windows.rs shortcut_keys()가 실제 키 조합으로 바꾼다(두 목록은 함께 고친다).

export const DEFAULT_OPEN_KEY = "ctrl_alt_g";
export const DEFAULT_SEARCH_KEY = "ctrl_shift_f";
export const DEFAULT_NAV_KEYS = "bracket";

// 열기/닫기 전역 단축키 (v0.4 세트).
export const OPEN_KEYS = [
  { id: "ctrl_alt_g", label: "Ctrl + Alt + G" },
  { id: "ctrl_alt_space", label: "Ctrl + Alt + Space" },
  { id: "ctrl_alt_n", label: "Ctrl + Alt + N" },
  { id: "f8", label: "F8" },
];

// v0.3 이하에서 저장된 열기 단축키 — 목록에서는 빠졌지만 계속 동작하고,
// 지금 쓰는 값이면 설정 화면에 "(이전 설정)"으로 보인다.
export const LEGACY_OPEN_KEYS = [
  { id: "ctrl_shift_m", label: "Ctrl + Shift + M (이전 설정)" },
  { id: "alt_m", label: "Ctrl + Alt + M (이전 설정)" },
  { id: "shift_space", label: "Ctrl + Shift + Space (이전 설정)" },
  { id: "f9", label: "F9 (이전 설정)" },
];

// 검색 창 전역키 — 열기 프리셋과 겹치지 않는 별도 키셋.
export const SEARCH_KEYS = [
  { id: "ctrl_shift_f", label: "Ctrl + Shift + F" },
  { id: "ctrl_f", label: "Ctrl + F" },
  { id: "alt_f", label: "Ctrl + Alt + F" },
  { id: "f3", label: "F3" },
];

// 인덱스 이동 세트 — 이전/다음(전역) + 번호로 바로 열기(메모 창 안).
export const NAV_KEYS = [
  { id: "bracket", label: "Ctrl + Alt + [ / ]  ·  Ctrl + Alt + 1~0" },
];
export const LEGACY_NAV_KEYS = [
  { id: "arrow", label: "Ctrl + Shift + ↑ / ↓  ·  Ctrl + 1~0 (이전 설정)" },
];

// 현재 값이 이전 세트면 그 항목을 덧붙인 선택지.
export function withLegacy(list, legacy, current) {
  const hit = legacy.find((o) => o.id === current);
  return hit ? [...list, hit] : list;
}

// register_shortcuts 인자 — 모든 호출부가 같은 기본값을 쓰게 한다.
export function shortcutArgs(common, overrides = {}) {
  const c = common || {};
  return {
    preset: c.openKey || DEFAULT_OPEN_KEY,
    enabled: true,
    searchKey: c.searchKey || DEFAULT_SEARCH_KEY,
    navKeys: c.navKeys || DEFAULT_NAV_KEYS,
    ...overrides,
  };
}

// 메모 창 안 "번호로 바로 열기" — 세트별 수식키. bracket: Ctrl+Alt+숫자, arrow: Ctrl+숫자.
export function indexJumpNumber(e, navKeys) {
  if (!/^[0-9]$/.test(e.key)) {
    // Ctrl+Alt 조합에서 e.key가 바뀌는 자판을 위해 물리 키도 본다.
    const m = /^Digit([0-9])$/.exec(e.code || "");
    if (!m) return 0;
    return matchesJumpMods(e, navKeys) ? (m[1] === "0" ? 10 : Number(m[1])) : 0;
  }
  if (!matchesJumpMods(e, navKeys)) return 0;
  return e.key === "0" ? 10 : Number(e.key);
}

function matchesJumpMods(e, navKeys) {
  const ctrl = e.ctrlKey || e.metaKey;
  if ((navKeys || DEFAULT_NAV_KEYS) === "arrow") return ctrl && !e.altKey;
  return ctrl && e.altKey;
}
