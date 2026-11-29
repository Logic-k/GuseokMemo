// 설정 > 정보 탭 — 버전, 데이터 처리 안내, 사업자 정보, 약관·고지 문서(설치 폴더의 legal/ 리소스).
import { invoke } from "@tauri-apps/api/core";
import business from "../docs/legal/business.json";

export const LEGAL_DOCS = [
  { id: "eula", label: "사용권 계약 (EULA)", note: "설치할 때 동의한 소프트웨어 사용 조건입니다." },
  { id: "privacy", label: "개인정보 처리방침", note: "앱은 메모를 수집하지 않습니다. 구매 정보 처리 기준입니다." },
  { id: "refund", label: "환불 · 청약철회 정책", note: "구매 후 7일 이내 환불 기준과 절차입니다." },
  { id: "notices", label: "제3자 라이선스 고지", note: "앱에 포함된 오픈소스 구성요소와 라이선스 전문입니다." },
];

// business.json 의 값 — 운영자가 아직 채우지 않은 자리(〔…〕)는 "미정"으로 보여 준다.
export function businessRows() {
  return Object.entries(business)
    .filter(([k]) => !k.startsWith("_"))
    .map(([k, v]) => [k, typeof v === "string" && !v.startsWith("〔") && v.trim() ? v : "미정"]);
}

export function renderAbout(bodyEl, { el, row, version }) {
  bodyEl.innerHTML = "";
  bodyEl.appendChild(el("p", "hint-top", "구석메모의 버전, 사업자 정보와 약관·고지 문서입니다."));

  bodyEl.appendChild(el("div", "section-title", "앱"));
  const ver = el("span", "about-val", version ? "v" + version : "확인 중…");
  ver.id = "aboutVersion";
  bodyEl.appendChild(row("버전", "구석메모 (GuseokMemo)", ver));

  const privacy = el("div", "about-note");
  privacy.id = "aboutPrivacyNote";
  privacy.append(
    el("strong", null, "메모는 외부로 전송되지 않습니다."),
    el(
      "span",
      null,
      " 메모·이미지·설정은 이 PC(또는 직접 고른 저장 폴더)에만 저장됩니다. 앱이 인터넷에 접속하는 것은 업데이트 확인과 업데이트 내려받기(GitHub)뿐이며, 계정·분석·광고가 없습니다."
    )
  );
  bodyEl.appendChild(privacy);

  bodyEl.appendChild(el("div", "section-title", "사업자 정보"));
  const biz = el("dl", "about-biz");
  biz.id = "aboutBusiness";
  for (const [k, v] of businessRows()) biz.append(el("dt", null, k), el("dd", null, v));
  bodyEl.appendChild(biz);

  bodyEl.appendChild(el("div", "section-title", "약관 · 고지"));
  for (const doc of LEGAL_DOCS) {
    const ctl = el("div", "row-ctrl");
    const view = el("button", "btn", "보기");
    view.dataset.legal = doc.id;
    view.onclick = () => openLegalViewer(doc);
    const reveal = el("button", "btn", "파일 위치");
    reveal.title = "설치 폴더에서 파일 보기";
    reveal.onclick = () => invoke("reveal_legal_doc", { name: doc.id }).catch(() => {});
    ctl.append(view, reveal);
    bodyEl.appendChild(row(doc.label, doc.note, ctl));
  }
}

// 문서 보기 — 설정 창 안의 겹친 화면. Esc 또는 닫기로 닫는다.
export async function openLegalViewer(doc) {
  closeLegalViewer();
  const wrap = document.createElement("div");
  wrap.className = "legal-viewer";
  wrap.id = "legalViewer";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-label", doc.label);
  const head = document.createElement("div");
  head.className = "legal-head";
  const title = document.createElement("strong");
  title.textContent = doc.label;
  const close = document.createElement("button");
  close.className = "btn";
  close.textContent = "닫기";
  close.onclick = closeLegalViewer;
  head.append(title, close);
  const pre = document.createElement("pre");
  pre.className = "legal-text";
  pre.id = "legalText";
  pre.textContent = "불러오는 중…";
  wrap.append(head, pre);
  document.body.appendChild(wrap);
  document.addEventListener("keydown", onViewerKey);
  close.focus();
  try {
    pre.textContent = await invoke("read_legal_doc", { name: doc.id });
    pre.dataset.loaded = doc.id;
  } catch (err) {
    pre.textContent = "문서를 열지 못했습니다: " + String(err);
  }
}

export function closeLegalViewer() {
  document.getElementById("legalViewer")?.remove();
  document.removeEventListener("keydown", onViewerKey);
}

function onViewerKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeLegalViewer();
  }
}
