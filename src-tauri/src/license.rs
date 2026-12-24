//! L-3 — 오프라인 라이선스. 서버·계정 없이 Ed25519 서명 키를 앱 안에서 검증한다.
//!
//! 키 문자열 = `GSM1-` + base32(RFC 4648, 패딩 없음)(payload ‖ signature[64]).
//! payload는 JSON 바이트 그대로이고, 서명은 `SIGN_CONTEXT ‖ payload`에 대해 만든다
//! (다른 용도의 Ed25519 서명이 키로 재사용되지 않게 도메인을 분리).
//! 검증은 여기(Rust)에서만 하고 JS에는 결과인 [`Entitlements`]만 넘긴다.
//!
//! 저장: 앱 데이터 루트의 `license.json` — store.json과 분리한다. store.json은
//! 저장 폴더 지정(TD-05)으로 동기화 폴더에 옮겨질 수 있는데, 키가 그 파일에 있으면
//! 폴더 동기화만으로 다른 PC에 퍼진다. 앱 데이터 루트는 이동 대상이 아니다.
//!
//! L-7 — license.json이 아직 없는 첫 실행에 라이선스 도입 전(v0.4.x 이하) store.json(인덱스 데이터 있음)이
//! 있으면 `legacy` 권한을 로컬에 기록한다. 위조 가능성은 받아들인다(REPORT §3.2).

use data_encoding::{BASE32_NOPAD, HEXLOWER};
use ed25519_dalek::{Signature, VerifyingKey, PUBLIC_KEY_LENGTH, SIGNATURE_LENGTH};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const PRODUCT: &str = "guseok-memo";
/// 앱이 이해하는 payload 스키마의 최대값 — 더 새 스키마의 키는 거부한다(L-5).
pub const KEY_SCHEMA: u32 = 1;
const KEY_PREFIX: &str = "GSM1";
const SIGN_CONTEXT: &[u8] = b"guseok-memo/license/v1\0";
/// 키 본문(디코드 후) 최대 길이 — 붙여넣기 실수로 거대한 입력이 와도 바로 거른다.
const MAX_KEY_BYTES: usize = 1024;
/// 디코드 전 본문(base32 문자) 상한 — MAX_KEY_BYTES를 base32로 늘린 길이.
const MAX_KEY_CHARS: usize = (MAX_KEY_BYTES * 8).div_ceil(5);
/// 붙여넣기 원문 상한 — 공백·줄바꿈·하이픈 여유를 둬도 이보다 길면 정규화 전에 거른다.
const MAX_KEY_TEXT: usize = MAX_KEY_CHARS * 2 + 64;
/// 발급용 공개 키(raw 32바이트, hex). 짝이 되는 개인 키는 저장소 밖에만 있다 —
/// tools/license/README.md의 keygen 절차로 교체한다.
const PUBLIC_KEY_HEX: &str = "f1074535cc9e1360b46f1c8816ff6de7d7a82cd46d954dd568ebf79c29dcde36";
const LICENSE_FILE: &str = "license.json";
const LICENSE_FILE_SCHEMA: u32 = 1;
/// 라이선스 도입 전 마지막 릴리스(v0.4.0)의 store.json 스키마 — 이보다 새 store는 legacy 판정
/// 대상이 아니다.
const LEGACY_STORE_MAX_VERSION: u64 = 3;
pub const ENTITLEMENTS_EVENT: &str = "guseok://entitlements";

/// 서명된 payload. `ref`는 주문 ID(`o:`) 또는 이메일 해시(`e:` + sha256 hex)이며
/// 이메일 평문은 형식 단계에서 거부한다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Payload {
    pub schema: u32,
    pub product: String,
    pub plan: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub issued: String,
    pub max_major: u32,
    pub seats: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyError {
    /// prefix·base32·길이·JSON 형식 오류
    Malformed,
    /// 서명 불일치 — 위조 또는 변조
    BadSignature,
    UnsupportedSchema(u32),
    WrongProduct,
    UnknownPlan,
    BadField(&'static str),
    PlainEmail,
    VersionNotCovered {
        max_major: u32,
        app_major: u32,
    },
}

impl KeyError {
    pub fn message(&self) -> String {
        match self {
            KeyError::Malformed => {
                "키 형식이 올바르지 않아요. 받은 키 전체를 그대로 붙여 넣어 주세요.".into()
            }
            KeyError::BadSignature => "유효한 구석메모 라이선스 키가 아니에요.".into(),
            KeyError::UnsupportedSchema(_) => {
                "이 키는 더 새 버전의 구석메모용이에요. 앱을 업데이트해 주세요.".into()
            }
            KeyError::WrongProduct => "구석메모용 키가 아니에요.".into(),
            KeyError::UnknownPlan => "알 수 없는 플랜의 키예요.".into(),
            KeyError::BadField(f) => format!("키 정보({f})가 올바르지 않아요."),
            KeyError::PlainEmail => "키 정보가 올바르지 않아요.".into(),
            KeyError::VersionNotCovered { max_major, .. } => {
                format!("이 키는 v{max_major}.x까지 사용할 수 있어요.")
            }
        }
    }
}

fn embedded_public_key() -> VerifyingKey {
    let bytes = HEXLOWER
        .decode(PUBLIC_KEY_HEX.as_bytes())
        .expect("PUBLIC_KEY_HEX is hex");
    let arr: [u8; PUBLIC_KEY_LENGTH] = bytes.try_into().expect("PUBLIC_KEY_HEX is 32 bytes");
    VerifyingKey::from_bytes(&arr).expect("PUBLIC_KEY_HEX is a valid Ed25519 point")
}

fn app_major() -> u32 {
    env!("CARGO_PKG_VERSION_MAJOR").parse().unwrap_or(0)
}

/// 붙여넣기 관용: 공백·줄바꿈·하이픈 제거, 대문자화. prefix(`GSM1`)를 떼고 본문만 반환.
fn key_body(text: &str) -> Option<String> {
    let s: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect::<String>()
        .to_ascii_uppercase();
    s.strip_prefix(KEY_PREFIX).map(str::to_string)
}

/// 저장용 정규형 — `GSM1-<본문>`.
fn canonical_key(text: &str) -> Option<String> {
    key_body(text).map(|b| format!("{KEY_PREFIX}-{b}"))
}

fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let num = |r: std::ops::Range<usize>| -> Option<u32> {
        let part = &s[r];
        part.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| part.parse().ok())
            .flatten()
    };
    matches!((num(0..4), num(5..7), num(8..10)), (Some(y), Some(m), Some(d)) if y >= 2024 && (1..=12).contains(&m) && (1..=31).contains(&d))
}

fn check_reference(r: &str) -> Result<(), KeyError> {
    if r.contains('@') {
        return Err(KeyError::PlainEmail);
    }
    if let Some(hash) = r.strip_prefix("e:") {
        let ok = hash.len() == 64 && hash.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
        return if ok {
            Ok(())
        } else {
            Err(KeyError::BadField("ref"))
        };
    }
    if let Some(order) = r.strip_prefix("o:") {
        let ok = !order.is_empty()
            && order.len() <= 64
            && order
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'#'));
        return if ok {
            Ok(())
        } else {
            Err(KeyError::BadField("ref"))
        };
    }
    Err(KeyError::BadField("ref"))
}

/// 키 문자열을 검증해 payload를 돌려준다. 서명이 먼저다 — 서명이 맞지 않는 바이트는
/// JSON으로 해석조차 하지 않는다.
pub fn verify_key(text: &str, pubkey: &VerifyingKey, app_major: u32) -> Result<Payload, KeyError> {
    // 길이는 할당(정규화·디코드) 전에 먼저 본다 — 거대한 붙여넣기를 바로 거른다.
    if text.len() > MAX_KEY_TEXT {
        return Err(KeyError::Malformed);
    }
    let body = key_body(text).ok_or(KeyError::Malformed)?;
    if body.len() > MAX_KEY_CHARS {
        return Err(KeyError::Malformed);
    }
    let raw = BASE32_NOPAD
        .decode(body.as_bytes())
        .map_err(|_| KeyError::Malformed)?;
    if raw.len() <= SIGNATURE_LENGTH || raw.len() > MAX_KEY_BYTES {
        return Err(KeyError::Malformed);
    }
    let (payload, sig) = raw.split_at(raw.len() - SIGNATURE_LENGTH);
    let sig = Signature::from_slice(sig).map_err(|_| KeyError::Malformed)?;
    let mut msg = Vec::with_capacity(SIGN_CONTEXT.len() + payload.len());
    msg.extend_from_slice(SIGN_CONTEXT);
    msg.extend_from_slice(payload);
    pubkey
        .verify_strict(&msg, &sig)
        .map_err(|_| KeyError::BadSignature)?;

    let p: Payload = serde_json::from_slice(payload).map_err(|_| KeyError::Malformed)?;
    if p.schema == 0 || p.schema > KEY_SCHEMA {
        return Err(KeyError::UnsupportedSchema(p.schema));
    }
    if p.product != PRODUCT {
        return Err(KeyError::WrongProduct);
    }
    if p.plan != "pro" && p.plan != "legacy" {
        return Err(KeyError::UnknownPlan);
    }
    check_reference(&p.reference)?;
    if !valid_date(&p.issued) {
        return Err(KeyError::BadField("issued"));
    }
    if !(1..=99).contains(&p.seats) {
        return Err(KeyError::BadField("seats"));
    }
    if p.max_major < app_major {
        return Err(KeyError::VersionNotCovered {
            max_major: p.max_major,
            app_major,
        });
    }
    Ok(p)
}

/* ---------------- license.json ---------------- */

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyGrant {
    pub granted_at: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LicenseFile {
    #[serde(default)]
    pub schema: u32,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub activated_at: Option<u64>,
    #[serde(default)]
    pub legacy: Option<LegacyGrant>,
    #[serde(default)]
    pub first_seen_at: Option<u64>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn license_path_in(dir: &Path) -> PathBuf {
    dir.join(LICENSE_FILE)
}

fn license_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(license_path_in(&dir))
}

/// 읽기 — 없으면 Ok(None), 손상이면 Err(파일은 건드리지 않는다: 키가 들어 있을 수 있다).
fn read_file(p: &Path) -> Result<Option<LicenseFile>, String> {
    match fs::read_to_string(p) {
        Ok(s) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|e| format!("license.json 해석 실패: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("license.json 읽기 실패: {e}")),
    }
}

/// tmp → rename 원자적 쓰기. 절반 쓰인 license.json으로 legacy·키를 잃지 않게 한다.
fn write_file(p: &Path, f: &LicenseFile) -> Result<(), String> {
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(f).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("license.json 쓰기 실패: {e}"))?;
    // store.json 저장과 같은 Windows 점유(백신·인덱서) 재시도. 끝내 실패하면 tmp를 지워
    // 다음 쓰기·읽기가 남은 조각을 보지 않게 한다(원본 license.json은 그대로).
    crate::store_io::rename_with_retry(
        &crate::store_io::RENAME_RETRY_DELAYS_MS,
        || fs::rename(&tmp, p),
        std::thread::sleep,
    )
    .map(|_| ())
    .map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("license.json 교체 실패: {e}")
    })
}

/// L-7 — 기존 사용자 판정: 스키마 v3(v0.4.0) 이하이고 인덱스 데이터가 있는 store.json.
pub fn looks_like_legacy_store(raw: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    let version_ok = match v.get("version") {
        None => true,
        Some(n) => n.as_u64().is_some_and(|n| n <= LEGACY_STORE_MAX_VERSION),
    };
    let has_indexes = v
        .get("indexes")
        .and_then(|i| i.as_array())
        .is_some_and(|a| !a.is_empty());
    version_ok && has_indexes
}

/// 첫 실행 처리 본체 — license.json이 없을 때만 만든다(있으면 그대로 둔다).
/// 반환: 이번에 새로 만들었으면 true.
fn ensure_first_run_in(dir: &Path, store_raw: &str) -> Result<bool, String> {
    let p = license_path_in(dir);
    if p.exists() {
        return Ok(false);
    }
    let now = now_secs();
    let f = LicenseFile {
        schema: LICENSE_FILE_SCHEMA,
        first_seen_at: Some(now),
        legacy: looks_like_legacy_store(store_raw).then(|| LegacyGrant {
            granted_at: now,
            reason: "pre-license store".into(),
        }),
        ..Default::default()
    };
    write_file(&p, &f)?;
    Ok(true)
}

/// 부팅 시(창의 JS가 store를 쓰기 전에) 호출한다.
pub fn ensure_first_run(app: &AppHandle) {
    // 손상 store를 아직 복구하지 못했으면 판정을 미룬다 — 지금 기록하면 나중에 복원해도
    // 기존 사용자가 영구히 Free로 남는다. 복원·새로 시작 뒤의 다음 부팅에서 판정한다.
    if crate::store_io::store_blocked() {
        crate::qa_write("license first-run deferred :: store blocked");
        return;
    }
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let raw = crate::store_io::load_store_raw(app);
    match ensure_first_run_in(&dir, &raw) {
        Ok(true) => crate::qa_write(&format!(
            "license first-run legacy={}",
            looks_like_legacy_store(&raw)
        )),
        Ok(false) => {}
        Err(e) => crate::qa_write(&format!("FAIL license first-run :: {e}")),
    }
}

/* ---------------- entitlements ---------------- */

/// JS의 src/entitlements.js `limits(plan)`과 같은 표(§4). Rust 쪽에는 Rust 코드가
/// 직접 쓰는 항목만 둔다 — 저장 폴더 지정(set_data_dir)과 trust의 스냅샷·휴지통 보관.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanLimits {
    pub snapshots_keep: u32,
    pub snapshots_daily: u32,
    pub trash_days: u32,
    pub custom_data_dir: bool,
}

pub fn plan_limits(plan: &str) -> PlanLimits {
    match plan {
        "pro" => PlanLimits {
            snapshots_keep: 24,
            snapshots_daily: 14,
            trash_days: 90,
            custom_data_dir: true,
        },
        "legacy" => PlanLimits {
            snapshots_keep: 3,
            snapshots_daily: 0,
            trash_days: 7,
            custom_data_dir: true,
        },
        _ => PlanLimits {
            snapshots_keep: 3,
            snapshots_daily: 0,
            trash_days: 7,
            custom_data_dir: false,
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entitlements {
    /// "free" | "pro" | "legacy"
    pub plan: String,
    /// "key" | "legacy" | "none" — 권한의 근거
    pub source: String,
    pub issued: Option<String>,
    pub seats: Option<u32>,
    pub max_major: Option<u32>,
    /// 키 끝 6자 — 어떤 키가 활성인지 구분용(전체 키는 JS에 넘기지 않는다)
    pub key_hint: Option<String>,
    pub activated_at: Option<u64>,
    /// 저장된 키가 무효가 된 경우(앱 버전·공개 키 교체 등)의 안내
    pub key_error: Option<String>,
    pub legacy_recorded: bool,
    pub snapshots_keep: u32,
    pub snapshots_daily: u32,
    pub trash_days: u32,
    pub custom_data_dir: bool,
}

fn resolve(file: &LicenseFile, pubkey: &VerifyingKey, app_major: u32) -> Entitlements {
    let mut key_payload = None;
    let mut key_error = None;
    if let Some(k) = file.key.as_deref() {
        match verify_key(k, pubkey, app_major) {
            Ok(p) => key_payload = Some(p),
            Err(e) => key_error = Some(e.message()),
        }
    }
    let legacy_recorded = file.legacy.is_some();
    let (plan, source) = match &key_payload {
        Some(p) => (p.plan.clone(), "key"),
        None if legacy_recorded => ("legacy".to_string(), "legacy"),
        None => ("free".to_string(), "none"),
    };
    let l = plan_limits(&plan);
    let key_hint = key_payload.as_ref().and(file.key.as_deref()).map(|k| {
        let tail: String = k.chars().rev().take(6).collect();
        tail.chars().rev().collect()
    });
    Entitlements {
        source: source.to_string(),
        issued: key_payload.as_ref().map(|p| p.issued.clone()),
        seats: key_payload.as_ref().map(|p| p.seats),
        max_major: key_payload.as_ref().map(|p| p.max_major),
        key_hint,
        activated_at: key_payload.as_ref().and(file.activated_at),
        key_error,
        legacy_recorded,
        snapshots_keep: l.snapshots_keep,
        snapshots_daily: l.snapshots_daily,
        trash_days: l.trash_days,
        custom_data_dir: l.custom_data_dir,
        plan,
    }
}

fn current_in(p: &Path) -> Entitlements {
    current_with(p, &embedded_public_key(), app_major())
}

fn current_with(p: &Path, pubkey: &VerifyingKey, app_major: u32) -> Entitlements {
    let file = read_file(p);
    let mut e = resolve(
        file.as_ref()
            .ok()
            .and_then(|f| f.as_ref())
            .unwrap_or(&LicenseFile::default()),
        pubkey,
        app_major,
    );
    if let Err(err) = file {
        e.key_error = Some(err);
    }
    e
}

/// 다른 Rust 모듈(저장 폴더 게이트, trust의 보관 정책)이 쓰는 현재 권한.
pub fn current(app: &AppHandle) -> Entitlements {
    match license_path(app) {
        Ok(p) => current_in(&p),
        Err(_) => resolve(&LicenseFile::default(), &embedded_public_key(), app_major()),
    }
}

fn activate_in(p: &Path, key: &str) -> Result<Entitlements, String> {
    activate_with(p, key, &embedded_public_key(), app_major())
}

fn activate_with(
    p: &Path,
    key: &str,
    pubkey: &VerifyingKey,
    app_major: u32,
) -> Result<Entitlements, String> {
    verify_key(key, pubkey, app_major).map_err(|e| e.message())?;
    // 손상된 license.json이면 legacy 기록을 알 수 없으므로 덮어쓰지 않고 거절한다.
    let mut f = read_file(p)?.unwrap_or_default();
    f.schema = LICENSE_FILE_SCHEMA;
    f.key = canonical_key(key);
    f.activated_at = Some(now_secs());
    write_file(p, &f)?;
    Ok(current_with(p, pubkey, app_major))
}

/// 해제는 자가 신고(오프라인) — 키만 지우고 legacy 기록은 유지한다.
fn deactivate_in(p: &Path) -> Result<Entitlements, String> {
    let mut f = read_file(p)?.unwrap_or_default();
    f.schema = LICENSE_FILE_SCHEMA;
    f.key = None;
    f.activated_at = None;
    write_file(p, &f)?;
    Ok(current_in(p))
}

#[tauri::command]
pub fn get_entitlements(app: AppHandle) -> Entitlements {
    current(&app)
}

#[tauri::command]
pub fn activate_license(app: AppHandle, key: String) -> Result<Entitlements, String> {
    let e = activate_in(&license_path(&app)?, &key)?;
    crate::qa_write(&format!("license activate plan={}", e.plan));
    let _ = app.emit(ENTITLEMENTS_EVENT, &e);
    Ok(e)
}

#[tauri::command]
pub fn deactivate_license(app: AppHandle) -> Result<Entitlements, String> {
    let e = deactivate_in(&license_path(&app)?)?;
    crate::qa_write(&format!("license deactivate plan={}", e.plan));
    let _ = app.emit(ENTITLEMENTS_EVENT, &e);
    Ok(e)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn signer(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn payload_json(plan: &str, reference: &str) -> String {
        format!(
            r#"{{"schema":1,"product":"guseok-memo","plan":"{plan}","ref":"{reference}","issued":"2026-11-29","max_major":1,"seats":3}}"#
        )
    }

    fn make_key(sk: &SigningKey, payload: &[u8]) -> String {
        let mut msg = SIGN_CONTEXT.to_vec();
        msg.extend_from_slice(payload);
        let sig = sk.sign(&msg);
        let mut raw = payload.to_vec();
        raw.extend_from_slice(&sig.to_bytes());
        format!("GSM1-{}", BASE32_NOPAD.encode(&raw))
    }

    fn good_key(sk: &SigningKey) -> String {
        make_key(sk, payload_json("pro", "o:ORDER-1001").as_bytes())
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("guseok-license-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn embedded_public_key_parses() {
        let _ = embedded_public_key();
    }

    #[test]
    fn valid_key_verifies() {
        let sk = signer(7);
        let p = verify_key(&good_key(&sk), &sk.verifying_key(), 0).unwrap();
        assert_eq!(p.plan, "pro");
        assert_eq!(p.seats, 3);
        assert_eq!(p.issued, "2026-11-29");
        assert_eq!(p.reference, "o:ORDER-1001");
    }

    /// tools/license/license.mjs의 signKey가 seed [7;32]로 서명한 키(이메일 해시 ref) —
    /// 발급 도구와 앱 검증이 같은 형식을 쓰는지 고정한다.
    const NODE_ISSUED_KEY: &str = "GSM1-PMRHGY3IMVWWCIR2GEWCE4DSN5SHKY3UEI5CEZ3VONSW62ZNNVSW23ZCFQRHA3DBNYRDUITQOJXSELBCOJSWMIR2EJSTUNTBGZRTENRRHE2WGMZWHAZGMYLBHAYTMOJWGZQWMNZYHE3TCN3DGNRGMYJYGM2GKZLFGZRTKOJZMQ3DMN3EGJRDGNBSHFRTEN3DMZSCELBCNFZXG5LFMQRDUIRSGAZDMLJRGEWTEOJCFQRG2YLYL5WWC2TPOIRDUMJMEJZWKYLUOMRDUM352225PYOYAXLUK7NYDM4ZXVPBCX2SE4YSPWVZSOHUEWOVHGRO7IMRW2L2IKSJAXKILLZ7CSFXU6RPC2W4BU7DR6GTYPIL4M5AKNBTSCY";

    #[test]
    fn node_issued_key_verifies() {
        let p = verify_key(NODE_ISSUED_KEY, &signer(7).verifying_key(), 0).unwrap();
        assert_eq!(p.plan, "pro");
        assert!(p.reference.starts_with("e:") && !p.reference.contains('@'));
        // 내장(운영) 공개 키로는 테스트 서명자의 키가 통과하지 않는다
        assert_eq!(
            verify_key(NODE_ISSUED_KEY, &embedded_public_key(), 0),
            Err(KeyError::BadSignature)
        );
    }

    #[test]
    fn non_canonical_base32_trailing_bits_rejected() {
        // 같은 바이트로 디코드될 수 있는 다른 표기(꼬리 비트 ≠ 0)는 받지 않는다.
        let sk = signer(7);
        // 꼬리 비트가 생기는 길이(본문 길이 mod 8 ≠ 0)의 payload를 고른다.
        let body = (1..8)
            .map(|n| {
                key_body(&make_key(
                    &sk,
                    payload_json("pro", &format!("o:{}", "A".repeat(n))).as_bytes(),
                ))
                .unwrap()
            })
            .find(|b| !b.len().is_multiple_of(8))
            .expect("some payload length leaves trailing bits");
        assert!(verify_key(&format!("GSM1-{body}"), &sk.verifying_key(), 0).is_ok());
        const B32: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        let last = B32
            .iter()
            .position(|&c| c == *body.as_bytes().last().unwrap())
            .unwrap();
        let alt = format!("GSM1-{}{}", &body[..body.len() - 1], B32[last ^ 1] as char);
        assert_eq!(
            verify_key(&alt, &sk.verifying_key(), 0),
            Err(KeyError::Malformed)
        );
    }

    #[test]
    fn paste_tolerant_whitespace_case_and_dashes() {
        let sk = signer(7);
        let k = good_key(&sk);
        let messy: String = k
            .to_ascii_lowercase()
            .chars()
            .enumerate()
            .flat_map(|(i, c)| {
                if i % 20 == 19 {
                    vec![c, '\n', ' ']
                } else {
                    vec![c]
                }
            })
            .collect();
        assert!(verify_key(&format!("  {messy}\r\n"), &sk.verifying_key(), 0).is_ok());
    }

    #[test]
    fn forged_key_signed_by_other_key_is_rejected() {
        let real = signer(7);
        let forger = signer(9);
        let k = good_key(&forger);
        assert_eq!(
            verify_key(&k, &real.verifying_key(), 0),
            Err(KeyError::BadSignature)
        );
    }

    #[test]
    fn tampered_payload_is_rejected() {
        let sk = signer(7);
        // free → pro 상향 같은 변조: 서명은 원본 그대로 두고 payload만 바꾼다.
        let orig = payload_json("legacy", "o:A1");
        let mut raw = BASE32_NOPAD
            .decode(
                key_body(&make_key(&sk, orig.as_bytes()))
                    .unwrap()
                    .as_bytes(),
            )
            .unwrap();
        let tampered = orig.replace("legacy", "pro___");
        raw[..orig.len()].copy_from_slice(tampered.as_bytes());
        let k = format!("GSM1-{}", BASE32_NOPAD.encode(&raw));
        assert_eq!(
            verify_key(&k, &sk.verifying_key(), 0),
            Err(KeyError::BadSignature)
        );

        // 서명 바이트 1비트 반전
        let mut raw2 = BASE32_NOPAD
            .decode(key_body(&good_key(&sk)).unwrap().as_bytes())
            .unwrap();
        let last = raw2.len() - 1;
        raw2[last] ^= 0x01;
        let k2 = format!("GSM1-{}", BASE32_NOPAD.encode(&raw2));
        assert_eq!(
            verify_key(&k2, &sk.verifying_key(), 0),
            Err(KeyError::BadSignature)
        );
    }

    #[test]
    fn malformed_keys_are_rejected() {
        let pk = signer(7).verifying_key();
        for bad in [
            "",
            "GSM1-",
            "hello",
            "GSM2-AAAAAAAA",
            "GSM1-!!!!",
            "GSM1-AAAAAAAA",                       // 너무 짧음(서명 길이 이하)
            &format!("GSM1-{}", "A".repeat(4000)), // 너무 김(정규화 전 원문 상한)
            &format!("GSM1-{}", "A".repeat(MAX_KEY_CHARS + 8)), // 디코드 전 본문 상한
            &format!("GSM1-{}", "A".repeat(105)),  // base32 길이 규칙 위반
        ] {
            assert_eq!(
                verify_key(bad, &pk, 0),
                Err(KeyError::Malformed),
                "{bad:.40}"
            );
        }
        // 서명은 맞지만 JSON이 아닌 payload
        let sk = signer(7);
        assert_eq!(
            verify_key(&make_key(&sk, b"not json"), &sk.verifying_key(), 0),
            Err(KeyError::Malformed)
        );
    }

    #[test]
    fn signed_but_invalid_fields_are_rejected() {
        let sk = signer(7);
        let pk = sk.verifying_key();
        let case = |json: String| verify_key(&make_key(&sk, json.as_bytes()), &pk, 0);
        let base = payload_json("pro", "o:A1");
        assert_eq!(
            case(base.replace("\"schema\":1", "\"schema\":2")),
            Err(KeyError::UnsupportedSchema(2))
        );
        assert_eq!(
            case(base.replace("guseok-memo", "other-app")),
            Err(KeyError::WrongProduct)
        );
        assert_eq!(
            case(payload_json("free", "o:A1")),
            Err(KeyError::UnknownPlan)
        );
        assert_eq!(
            case(payload_json("pro", "e:user@example.com")),
            Err(KeyError::PlainEmail)
        );
        assert_eq!(
            case(payload_json("pro", "user@example.com")),
            Err(KeyError::PlainEmail)
        );
        assert_eq!(
            case(payload_json("pro", "e:abc")),
            Err(KeyError::BadField("ref"))
        );
        assert_eq!(
            case(payload_json("pro", "x:1")),
            Err(KeyError::BadField("ref"))
        );
        assert!(case(payload_json("pro", &format!("e:{}", "ab".repeat(32)))).is_ok());
        assert_eq!(
            case(base.replace("2026-11-29", "2026-13-01")),
            Err(KeyError::BadField("issued"))
        );
        assert_eq!(
            case(base.replace("\"seats\":3", "\"seats\":0")),
            Err(KeyError::BadField("seats"))
        );
        assert_eq!(
            case(base.replace("\"seats\":3", "")),
            Err(KeyError::Malformed)
        );
    }

    #[test]
    fn major_version_cap_is_enforced() {
        let sk = signer(7);
        let k = good_key(&sk); // max_major 1
        assert!(verify_key(&k, &sk.verifying_key(), 1).is_ok());
        assert_eq!(
            verify_key(&k, &sk.verifying_key(), 2),
            Err(KeyError::VersionNotCovered {
                max_major: 1,
                app_major: 2
            })
        );
    }

    #[test]
    fn legacy_store_detection() {
        assert!(looks_like_legacy_store(
            r#"{"version":2,"indexes":[{"id":"a"}]}"#
        ));
        assert!(looks_like_legacy_store(r#"{"indexes":[{"id":"a"}]}"#)); // v1(버전 키 없음)
        assert!(!looks_like_legacy_store(r#"{"version":2,"indexes":[]}"#));
        assert!(looks_like_legacy_store(
            r#"{"version":3,"indexes":[{"id":"a"}],"trash":[]}"# // v0.4.0
        ));
        assert!(!looks_like_legacy_store(
            r#"{"version":4,"indexes":[{"id":"a"}]}"#
        ));
        assert!(!looks_like_legacy_store(""));
        assert!(!looks_like_legacy_store("{broken"));
    }

    #[test]
    fn first_run_records_legacy_once_and_never_rewrites() {
        let d = tmpdir("first-run");
        assert!(ensure_first_run_in(&d, r#"{"version":2,"indexes":[{"id":"a"}]}"#).unwrap());
        let f = read_file(&license_path_in(&d)).unwrap().unwrap();
        assert!(f.legacy.is_some());
        // 두 번째 실행 — store가 비어도 기록은 그대로
        assert!(!ensure_first_run_in(&d, "").unwrap());
        assert!(read_file(&license_path_in(&d))
            .unwrap()
            .unwrap()
            .legacy
            .is_some());

        let d2 = tmpdir("first-run-new");
        assert!(ensure_first_run_in(&d2, "").unwrap());
        let f2 = read_file(&license_path_in(&d2)).unwrap().unwrap();
        assert!(f2.legacy.is_none());
        // 새 설치 이후 생긴 store로는 legacy가 생기지 않는다
        assert!(!ensure_first_run_in(&d2, r#"{"version":2,"indexes":[{"id":"a"}]}"#).unwrap());
        assert!(read_file(&license_path_in(&d2))
            .unwrap()
            .unwrap()
            .legacy
            .is_none());
        let _ = fs::remove_dir_all(d);
        let _ = fs::remove_dir_all(d2);
    }

    #[test]
    fn resolve_plan_precedence_and_limits() {
        let sk = signer(7);
        let pk = sk.verifying_key();
        let free = resolve(&LicenseFile::default(), &pk, 0);
        assert_eq!((free.plan.as_str(), free.source.as_str()), ("free", "none"));
        assert_eq!(
            (free.snapshots_keep, free.trash_days, free.custom_data_dir),
            (3, 7, false)
        );

        let legacy_file = LicenseFile {
            legacy: Some(LegacyGrant::default()),
            ..Default::default()
        };
        let legacy = resolve(&legacy_file, &pk, 0);
        assert_eq!(
            (legacy.plan.as_str(), legacy.custom_data_dir),
            ("legacy", true)
        );

        let pro_file = LicenseFile {
            key: Some(good_key(&sk)),
            ..legacy_file.clone()
        };
        let pro = resolve(&pro_file, &pk, 0);
        assert_eq!((pro.plan.as_str(), pro.source.as_str()), ("pro", "key"));
        assert_eq!(
            (pro.snapshots_keep, pro.snapshots_daily, pro.trash_days),
            (24, 14, 90)
        );
        assert_eq!(pro.seats, Some(3));
        assert!(pro.legacy_recorded);
        assert_eq!(pro.key_hint.as_deref().map(str::len), Some(6));

        // 저장된 키가 무효(다른 서명자)면 legacy로 떨어지고 안내가 붙는다
        let forged = LicenseFile {
            key: Some(good_key(&signer(9))),
            ..legacy_file
        };
        let fb = resolve(&forged, &pk, 0);
        assert_eq!(fb.plan, "legacy");
        assert!(fb.key_error.is_some());
        assert!(fb.key_hint.is_none());
    }

    #[test]
    fn deactivate_keeps_legacy_record() {
        let d = tmpdir("deactivate");
        let p = license_path_in(&d);
        ensure_first_run_in(&d, r#"{"version":2,"indexes":[{"id":"a"}]}"#).unwrap();
        let mut f = read_file(&p).unwrap().unwrap();
        f.key = Some("GSM1-WHATEVER".into());
        write_file(&p, &f).unwrap();
        let e = deactivate_in(&p).unwrap();
        assert_eq!(e.plan, "legacy");
        let after = read_file(&p).unwrap().unwrap();
        assert!(after.key.is_none() && after.legacy.is_some());
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn activate_rejects_invalid_key_without_touching_file() {
        let d = tmpdir("activate-bad");
        let p = license_path_in(&d);
        ensure_first_run_in(&d, "").unwrap();
        let before = fs::read_to_string(&p).unwrap();
        // 내장 공개 키와 짝이 아닌 키(테스트 서명자) → 거절, 파일 불변
        assert!(activate_in(&p, &good_key(&signer(7))).is_err());
        assert!(activate_in(&p, "garbage").is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), before);
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn corrupt_license_file_is_not_overwritten() {
        let d = tmpdir("corrupt");
        let p = license_path_in(&d);
        fs::write(&p, "{not json").unwrap();
        assert!(!ensure_first_run_in(&d, r#"{"indexes":[{}]}"#).unwrap());
        assert!(deactivate_in(&p).is_err());
        // 유효한 키라도 손상 파일 위에는 쓰지 않는다(legacy 기록을 알 수 없으므로).
        let sk = signer(7);
        assert!(activate_with(&p, &good_key(&sk), &sk.verifying_key(), 0).is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "{not json");
        let e = current_in(&p);
        assert_eq!(e.plan, "free");
        assert!(e.key_error.is_some());
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn activate_persists_canonical_key_and_keeps_legacy() {
        let d = tmpdir("activate-ok");
        let p = license_path_in(&d);
        ensure_first_run_in(&d, r#"{"version":2,"indexes":[{"id":"a"}]}"#).unwrap();
        let sk = signer(7);
        let messy = format!(" {}\n", good_key(&sk).to_ascii_lowercase());
        let e = activate_with(&p, &messy, &sk.verifying_key(), 0).unwrap();
        assert_eq!((e.plan.as_str(), e.source.as_str()), ("pro", "key"));
        let f = read_file(&p).unwrap().unwrap();
        assert_eq!(f.key.as_deref(), Some(good_key(&sk).as_str()));
        assert!(f.activated_at.is_some() && f.legacy.is_some());
        assert!(!p.with_extension("json.tmp").exists());
        // 재시작 = 파일에서 다시 해석해도 같은 결과
        assert_eq!(current_with(&p, &sk.verifying_key(), 0).plan, "pro");
        let _ = fs::remove_dir_all(d);
    }

    #[test]
    fn canonical_key_normalizes() {
        assert_eq!(canonical_key(" gsm1-ab cd\n").as_deref(), Some("GSM1-ABCD"));
        assert_eq!(canonical_key("nope"), None);
    }
}
