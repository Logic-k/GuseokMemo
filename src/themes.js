// 기본 색 테마 — 구석메모 고유 팔레트(v0.4). 인덱스는 bg/fg/accent 값을 직접 저장하므로
// 팔레트를 바꿔도 기존 사용자의 메모 색은 그대로 유지된다(theme 번호는 선택 표시에만 쓰인다).
export const THEMES = [
  { name: "종이", bg: "#F6F1E3", fg: "#36312A", accent: "#D8C69C" },
  { name: "살구", bg: "#FCE4D3", fg: "#4B2A19", accent: "#EFA57A" },
  { name: "물빛", bg: "#D8ECF1", fg: "#163A44", accent: "#78BBCF" },
  { name: "쑥", bg: "#E3ECD5", fg: "#27391B", accent: "#A2BF84" },
  { name: "자두", bg: "#F0DCE5", fg: "#4A1E32", accent: "#C7869F" },
  { name: "먹", bg: "#E2E4E9", fg: "#22262E", accent: "#98A1B3" },
];

// 메모 비율 — 구석메모 고유 세트(v0.4). 새 인덱스 기본값은 DEFAULT_RATIO(4:5 세로).
export const RATIOS = [
  { id: "1:1", label: "1 : 1 (정사각)", v: 1 },
  { id: "5:4", label: "5 : 4", v: 5 / 4 },
  { id: "3:2", label: "3 : 2", v: 3 / 2 },
  { id: "16:10", label: "16 : 10 (와이드)", v: 16 / 10 },
  { id: "4:5", label: "4 : 5 (세로)", v: 4 / 5 },
  { id: "2:3", label: "2 : 3 (세로)", v: 2 / 3 },
];

// v0.3 이하에서 저장된 비율 — 목록에서는 빠졌지만 기존 메모의 크기가 바뀌지 않도록
// 계속 해석하고, 그 메모의 설정 화면에서는 "(이전 설정)"으로 보여 준다.
export const LEGACY_RATIOS = [
  { id: "4:3", label: "4 : 3 (이전 설정)", v: 4 / 3 },
  { id: "16:9", label: "16 : 9 (이전 설정)", v: 16 / 9 },
  { id: "3:4", label: "3 : 4 (이전 설정)", v: 3 / 4 },
];

export const DEFAULT_RATIO = "4:5";

// 글자 크기·배경 불투명도 범위(v0.4). 이전 범위(10~40px, 25~100%)를 모두 포함해
// 기존 저장값이 잘리지 않는다.
export const FONT_SIZE_MIN = 9;
export const FONT_SIZE_MAX = 48;
export const OPACITY_MIN = 20;

// 설정 화면의 비율 선택지 — 현재 값이 이전 비율이면 그 항목을 덧붙인다.
export function ratioOptions(current) {
  const legacy = LEGACY_RATIOS.find((r) => r.id === current);
  return [...RATIOS, ...(legacy ? [legacy] : [])].map((r) => ({ id: r.id, label: r.label }));
}

export const FONTS = [
  { id: "system", label: "시스템 기본", css: '"Pretendard Variable", Pretendard, "Segoe UI", "Malgun Gothic", system-ui, sans-serif' },
  { id: "malgun", label: "맑은 고딕", css: '"Malgun Gothic", sans-serif' },
  { id: "nanum", label: "나눔고딕", css: '"NanumGothic", "Nanum Gothic", sans-serif' },
  { id: "gulim", label: "굴림", css: 'Gulim, "굴림", sans-serif' },
  { id: "dotum", label: "돋움", css: 'Dotum, "돋움", sans-serif' },
  { id: "batang", label: "바탕", css: 'Batang, "바탕", serif' },
  { id: "arial", label: "Arial", css: 'Arial, Helvetica, sans-serif' },
  { id: "georgia", label: "Georgia", css: 'Georgia, serif' },
  { id: "consolas", label: "Consolas", css: 'Consolas, "Courier New", monospace' },
];

export function ratioValue(id) {
  const r = RATIOS.find((x) => x.id === id) || LEGACY_RATIOS.find((x) => x.id === id);
  return (r || RATIOS[0]).v;
}

export function fontCss(id) {
  return (FONTS.find((f) => f.id === id) || FONTS[0]).css;
}

export function hexToRgba(hex, alpha) {
  const h = (hex || "#ffffff").replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function readableOn(hex) {
  const h = (hex || "#ffffff").replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.62 ? "#2A2A22" : "#FFFFFF";
}
