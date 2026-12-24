// L-1/L-2 — Free/Pro 한도의 단일 출처. 모든 호출부(handles·settings·panel·reminders)는
// 여기의 limits(plan)만 본다. 플랜은 Rust(license.rs)가 서명 검증 후 정한 결과
// (get_entitlements)를 그대로 받는다 — JS는 키를 검증하지 않는다.
//
// 한도는 "새로 만들기·추가"만 막는다. 한도를 넘은 기존 데이터(인덱스·이미지·반복
// 리마인더·사용자 템플릿)는 자르거나 숨기지 않고 읽기·편집·검색·내보내기를 그대로 둔다.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// REPORT §4 표. snapshots*·trashDays는 trust 노드의 보관 정책용(Rust license.rs의
// plan_limits와 같은 값 — selftest entitlements-rust-agree가 일치를 확인한다).
export const LIMITS = Object.freeze({
  free: Object.freeze({
    maxIndexes: 5,
    maxImages: 2,
    repeatReminders: false,
    maxUserTemplates: 3,
    maxUserSnippets: 3,
    customDataDir: false,
    snapshotsKeep: 3,
    snapshotsDaily: 0,
    trashDays: 7,
  }),
  pro: Object.freeze({
    maxIndexes: 20,
    maxImages: 10,
    repeatReminders: true,
    maxUserTemplates: Infinity,
    maxUserSnippets: Infinity,
    customDataDir: true,
    snapshotsKeep: 24,
    snapshotsDaily: 14,
    trashDays: 90,
  }),
  // L-7 — 라이선스 도입 전(v0.4.x 이하) 설치본: 지금 쓰는 기능을 그대로 유지(인덱스 10·이미지 5·반복·무제한·폴더).
  legacy: Object.freeze({
    maxIndexes: 10,
    maxImages: 5,
    repeatReminders: true,
    maxUserTemplates: Infinity,
    maxUserSnippets: Infinity,
    customDataDir: true,
    snapshotsKeep: 3,
    snapshotsDaily: 0,
    trashDays: 7,
  }),
});

export const PLAN_LABEL = { free: "Free", pro: "Pro", legacy: "기존 사용자" };

export function limits(plan) {
  return LIMITS[plan] || LIMITS.free;
}

/* ---------------- 생성 게이트 (순수 함수 — selftest가 플랜별로 직접 부른다) ---------------- */

export function canAddIndex(count, plan) {
  return count < limits(plan).maxIndexes;
}

export function canAddImage(count, plan) {
  return count < limits(plan).maxImages;
}

// 사용자 정의(builtin이 아닌) 항목 수 — 기본 제공분은 한도에 세지 않는다.
export function userItemCount(list) {
  return (Array.isArray(list) ? list : []).filter((x) => x && typeof x === "object" && x.builtin !== true).length;
}

export function canAddUserItem(kind, list, plan) {
  const l = limits(plan);
  const max = kind === "templates" ? l.maxUserTemplates : l.maxUserSnippets;
  return userItemCount(list) < max;
}

// 반복 리마인더 — 새로 반복을 거는 것만 막는다. 이미 같은 반복으로 있던 리마인더의
// 시각 재설정은 허용(한도 아래로 내려간 플랜에서도 기존 약속을 고칠 수 있게).
export function repeatAllowed(plan, repeat, prevRepeat = "none") {
  if (repeat !== "daily" && repeat !== "weekly") return true;
  return limits(plan).repeatReminders || prevRepeat === repeat;
}

// 한도에 닿은 곳에서만 쓰는 짧은 안내 — 상시 노출하지 않는다.
export function upsellText(what, plan) {
  const pro = LIMITS.pro;
  // Pro는 더 올릴 플랜이 없다 — 상한 안내만 한다(자기 자신을 권하지 않는다).
  if (plan === "pro") {
    if (what === "indexes") return `메모 인덱스는 ${pro.maxIndexes}개까지예요`;
    if (what === "images") return `이미지는 메모당 ${pro.maxImages}장까지예요`;
  }
  const label = PLAN_LABEL[plan] || "Free";
  const n = { indexes: [limits(plan).maxIndexes, pro.maxIndexes, "메모 인덱스", "개"], images: [limits(plan).maxImages, pro.maxImages, "이미지는 메모당", "장"] }[what];
  if (n) return `${label}: ${n[2]} ${n[0]}${n[3]}까지 · Pro는 ${n[1]}${n[3]}`;
  if (what === "repeat") return "반복 리마인더(매일·매주)는 Pro 기능이에요";
  if (what === "templates") return `${label}: 사용자 템플릿 ${limits(plan).maxUserTemplates}개까지 · Pro는 무제한`;
  if (what === "snippets") return `${label}: 사용자 스니펫 ${limits(plan).maxUserSnippets}개까지 · Pro는 무제한`;
  if (what === "dataDir") return "저장 폴더 지정(동기화 폴더)은 Pro 기능이에요";
  return "Pro 기능이에요";
}

/* ---------------- 현재 권한 캐시 ---------------- */

let current = { plan: "free", source: "none" };
const subscribers = new Set();
let initPromise = null;

export function entitlements() {
  return current;
}

export function currentPlan() {
  return current.plan || "free";
}

export function currentLimits() {
  return limits(currentPlan());
}

export function onEntitlements(cb) {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

function apply(next) {
  if (!next || typeof next !== "object" || typeof next.plan !== "string") return;
  current = next;
  for (const cb of subscribers) {
    try {
      cb(current);
    } catch {}
  }
}

let refetchSeq = 0;
async function refetch() {
  const my = ++refetchSeq;
  try {
    const e = await invoke("get_entitlements");
    if (my === refetchSeq) apply(e); // 늦게 도착한 이전 조회가 새 결과를 덮지 않게
  } catch {}
}

// 창 부팅 시 1회. 실패(권한 없는 창 등)하면 Free로 남는다 — 생성만 막힐 뿐 데이터는 그대로.
export function initEntitlements() {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        apply(await invoke("get_entitlements"));
      } catch (err) {
        console.warn("get_entitlements failed", err);
      }
      // 설정 창의 활성화·해제는 Rust가 모든 창에 브로드캐스트한다. 이벤트는 어느 창이든
      // emit할 수 있으므로 payload는 믿지 않고 "다시 조회하라"는 신호로만 쓴다 —
      // 권한은 언제나 Rust(get_entitlements)의 서명 검증 결과에서만 온다.
      await listen("guseok://entitlements", () => refetch()).catch(() => {});
      return current;
    })();
  }
  return initPromise;
}

// 설정 창 전용 — 결과를 받으면 즉시 캐시에 반영(브로드캐스트 도착 전에도 화면 갱신).
export async function activateLicense(key) {
  const e = await invoke("activate_license", { key });
  apply(e);
  return e;
}

export async function deactivateLicense() {
  const e = await invoke("deactivate_license");
  apply(e);
  return e;
}
