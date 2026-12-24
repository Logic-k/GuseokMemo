//! 진단 로그 — panic·오류·주요 저장 이벤트를 로컬 회전 로그 파일에 남긴다.
//!
//! - 위치: 앱 로그 폴더(app_log_dir = %LOCALAPPDATA%\<identifier>\logs)의 guseok-memo.log.
//!   1MB를 넘기면 .1 → .2로 밀어 최대 3개(약 3MB)만 보관한다.
//! - 네트워크 전송은 없다. 밖으로 나가는 길은 사용자가 설정 › 저장의 '진단 정보 복사'로
//!   클립보드에 복사하는 것뿐이다.
//! - 메모 본문은 기록하지 않는다 — 경로·바이트 수·오류 문구만 남긴다.
//! - 모든 줄은 QA 로그(qa_write)에도 같은 "tag :: msg" 형식으로 남는다. selftest/CDP가
//!   기존 줄(save-store ::, store-watch :: …)을 그대로 관찰할 수 있게 하기 위해서다.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, TryLockError};
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};

use crate::qa_write;
use crate::scheduler::{format_local_iso, now_local_secs};
use crate::store_io::store_path;
use crate::win32;

pub(crate) const LOG_FILE: &str = "guseok-memo.log";
/// 회전 기준 — 현재 파일이 이 크기를 넘기기 직전에 밀어낸다.
const LOG_MAX_BYTES: u64 = 1024 * 1024;
/// 보관 파일 수 — guseok-memo.log + .1.log + .2.log.
const LOG_KEEP_FILES: usize = 3;
/// '진단 정보 복사'에 담는 최근 로그 줄 수.
const TAIL_LINES: usize = 100;
/// JS에서 온 한 줄의 상한 — 폭주하는 스택이 로그를 밀어내지 않게.
const JS_MSG_MAX_CHARS: usize = 2000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }
}

/// 로그 폴더 — init 전(None)에는 QA 로그에만 남는다. 쓰기 직렬화도 이 뮤텍스가 맡는다.
static LOG_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn log_state() -> &'static Mutex<Option<PathBuf>> {
    LOG_DIR.get_or_init(|| Mutex::new(None))
}

fn lock_log() -> MutexGuard<'static, Option<PathBuf>> {
    // poison돼도 로그 폴더 경로는 그대로 유효하다 — 계속 진행(다른 OnceLock들과 같은 정책)
    log_state().lock().unwrap_or_else(|e| e.into_inner())
}

/// 로그 폴더 지정 — main() 초기(식별자 기반 추정)와 setup(app_log_dir 확정)에서 호출.
pub(crate) fn init(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    *lock_log() = Some(dir);
}

/// Tauri 앱이 서기 전의 추정 로그 폴더 — app_log_dir와 같은 규칙
/// (%LOCALAPPDATA%\<identifier>\logs). 플러그인 초기화 중의 panic도 잡기 위해 쓴다.
pub(crate) fn early_log_dir(identifier: &str) -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join(identifier).join("logs"))
}

pub(crate) fn log_dir() -> Option<PathBuf> {
    lock_log().clone()
}

/// i번째 보관 파일 — 0=현재(guseok-memo.log), 1=guseok-memo.1.log, …
fn rotated_path(dir: &Path, i: usize) -> PathBuf {
    if i == 0 {
        dir.join(LOG_FILE)
    } else {
        dir.join(format!("guseok-memo.{i}.log"))
    }
}

/// 현재 파일에 incoming 바이트를 더하면 max_bytes를 넘을 때 회전한다 — 가장 오래된
/// 파일을 지우고 하나씩 뒤로 민다. 빈 파일은 회전하지 않는다(한 줄이 상한보다 길어도
/// 무한 회전하지 않게). rename 실패(다른 프로그램이 점유)는 다음 줄에서 다시 시도된다.
fn rotate_if_needed(dir: &Path, incoming: u64, max_bytes: u64, keep: usize) {
    let len = fs::metadata(rotated_path(dir, 0))
        .map(|m| m.len())
        .unwrap_or(0);
    if len == 0 || len + incoming <= max_bytes || keep == 0 {
        return;
    }
    let _ = fs::remove_file(rotated_path(dir, keep - 1));
    for i in (0..keep - 1).rev() {
        let _ = fs::rename(rotated_path(dir, i), rotated_path(dir, i + 1));
    }
}

/// 한 줄 추가(필요하면 회전 먼저) — 경로·상한을 주입받아 실제 로그 폴더 없이 검증한다.
fn append_line(dir: &Path, line: &str, max_bytes: u64, keep: usize) -> std::io::Result<()> {
    rotate_if_needed(dir, line.len() as u64 + 1, max_bytes, keep);
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(rotated_path(dir, 0))?;
    f.write_all(line.as_bytes())?;
    f.write_all(b"\n")
}

/// haystack에서 needle을 ASCII 대소문자 무시로 찾아 바꾼다(Windows 경로는 대소문자 무관).
/// after가 있으면 일치 바로 뒤 문자가 그 조건을 만족할 때만 바꾼다(경로 조각 경계 확인).
fn replace_ci(
    haystack: &str,
    needle: &str,
    with: &str,
    after: impl Fn(Option<char>) -> bool,
) -> String {
    if needle.is_empty() {
        return haystack.to_string();
    }
    let (h, n) = (haystack.as_bytes(), needle.as_bytes());
    let mut out = String::with_capacity(haystack.len());
    let mut i = 0;
    let mut last = 0;
    while i + n.len() <= h.len() {
        if haystack.is_char_boundary(i)
            && haystack.is_char_boundary(i + n.len())
            && h[i..i + n.len()].eq_ignore_ascii_case(n)
            && after(haystack[i + n.len()..].chars().next())
        {
            out.push_str(&haystack[last..i]);
            out.push_str(with);
            i += n.len();
            last = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&haystack[last..]);
    out
}

/// 경로의 사용자명 가리기 — 진단 로그·진단 복사에 사용자 프로필 경로와 사용자명이
/// 그대로 남지 않게 한다. 프로필 경로(\·/·Debug의 \\ 표기 모두, 경로 조각 경계에서만)는
/// %USERPROFILE%로, 그 밖의 경로 조각으로 나온 사용자명(D:\<이름>\메모 등)은 <user>로
/// 바꾼다. 사용자명은 USERNAME과 프로필 폴더 이름 둘 다 본다 — Microsoft 계정·이름을 바꾼
/// 계정은 두 값이 다르다.
fn mask_with(text: &str, profile: Option<&str>, user: Option<&str>) -> String {
    let boundary = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric() && c != '_');
    let mut s = text.to_string();
    let profile = profile
        .map(|p| p.trim_end_matches(['\\', '/']))
        .filter(|p| p.len() > 3);
    if let Some(p) = profile {
        for variant in [p.replace('\\', "\\\\"), p.to_string(), p.replace('\\', "/")] {
            s = replace_ci(&s, &variant, "%USERPROFILE%", boundary);
        }
    }
    let leaf = profile.and_then(|p| p.rsplit(['\\', '/']).next());
    for u in [user.map(str::trim), leaf].into_iter().flatten() {
        if u.is_empty() {
            continue;
        }
        for sep in ['\\', '/'] {
            s = replace_ci(&s, &format!("{sep}{u}"), &format!("{sep}<user>"), boundary);
        }
    }
    s
}

pub(crate) fn mask(text: &str) -> String {
    let profile = std::env::var("USERPROFILE").ok();
    let user = std::env::var("USERNAME").ok();
    mask_with(text, profile.as_deref(), user.as_deref())
}

fn format_line(level: Level, tag: &str, msg: &str) -> String {
    format!(
        "{} {} {tag} :: {}",
        format_local_iso(now_local_secs()),
        level.as_str(),
        mask(msg)
    )
}

pub(crate) fn log(level: Level, tag: &str, msg: &str) {
    // cargo test는 공용 %TEMP%\guseok-qa.log(다른 e2e 실행이 읽는다)를 건드리지 않는다.
    if !cfg!(test) {
        qa_write(&format!("{tag} :: {msg}"));
    }
    let line = format_line(level, tag, msg);
    let guard = lock_log();
    if let Some(dir) = guard.as_ref() {
        let _ = append_line(dir, &line, LOG_MAX_BYTES, LOG_KEEP_FILES);
    }
}

pub(crate) fn info(tag: &str, msg: &str) {
    log(Level::Info, tag, msg);
}

pub(crate) fn warn(tag: &str, msg: &str) {
    log(Level::Warn, tag, msg);
}

pub(crate) fn error(tag: &str, msg: &str) {
    log(Level::Error, tag, msg);
}

/// panic 경로의 기록 — 같은 스레드가 로그 뮤텍스를 쥔 채 panic했을 수 있으므로
/// lock 대신 try_lock을 잠깐 재시도하고, 끝내 못 잡으면 포기한다(교착보다 유실이 낫다).
fn log_panic(text: &str) {
    let line = format_line(Level::Error, "panic", text);
    for _ in 0..20 {
        let guard = match log_state().try_lock() {
            Ok(g) => g,
            Err(TryLockError::Poisoned(p)) => p.into_inner(),
            Err(TryLockError::WouldBlock) => {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
        };
        if let Some(dir) = guard.as_ref() {
            let _ = append_line(dir, &line, LOG_MAX_BYTES, LOG_KEEP_FILES);
        }
        return;
    }
}

/// panic hook — 스레드 이름·위치·메시지·백트레이스를 로그에 남긴 뒤 기본 hook에 넘긴다.
/// release 프로필은 panic = "abort"라 hook이 프로세스 종료 직전의 유일한 기록이다.
pub(crate) fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log_panic(&panic_text(info));
        default_hook(info);
    }));
}

/// panic 한 건의 기록 문구 — 스레드 이름·위치·메시지 + 백트레이스 앞 30줄(한 번의 panic이
/// '진단 정보 복사'의 최근 100줄을 다 차지하지 않게).
fn panic_text(info: &std::panic::PanicHookInfo<'_>) -> String {
    let thread = std::thread::current();
    let name = thread.name().unwrap_or("<unnamed>");
    let loc = info
        .location()
        .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
        .unwrap_or_else(|| "?".into());
    // payload_as_str()는 1.91부터라 MSRV(1.90)에 맞춰 직접 꺼낸다.
    let payload = info.payload();
    let msg = payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("<non-string panic payload>");
    let bt = std::backtrace::Backtrace::force_capture().to_string();
    let bt: Vec<&str> = bt.lines().take(30).collect();
    format!(
        "thread '{name}' panicked at {loc}: {msg}\n{}",
        bt.join("\n")
    )
}

/// 최근 n줄 — 현재 파일부터 거슬러 올라가며(.1, .2) 모자란 줄을 앞에 채운다.
fn tail_lines(dir: &Path, n: usize, keep: usize) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for i in 0..keep {
        if lines.len() >= n {
            break;
        }
        let Ok(bytes) = fs::read(rotated_path(dir, i)) else {
            continue;
        };
        let mut older: Vec<String> = String::from_utf8_lossy(&bytes)
            .lines()
            .map(str::to_owned)
            .collect();
        older.append(&mut lines);
        lines = older;
    }
    let start = lines.len().saturating_sub(n);
    lines.split_off(start)
}

/// '진단 정보 복사' 머리말 — 지원 문의에 필요한 환경 정보.
struct DiagHeader {
    version: String,
    identifier: String,
    os: String,
    data_dir: String,
    log_dir: String,
    generated_at: String,
}

fn diagnostics_body(h: &DiagHeader, lines: &[String]) -> String {
    let mut out = String::new();
    out.push_str("구석메모 진단 정보\n");
    out.push_str(&format!("앱 버전: {} ({})\n", h.version, h.identifier));
    out.push_str(&format!("Windows: {}\n", h.os));
    out.push_str(&format!("데이터 폴더: {}\n", h.data_dir));
    out.push_str(&format!("로그 폴더: {}\n", h.log_dir));
    out.push_str(&format!("생성 시각: {}\n", h.generated_at));
    out.push_str(&format!("--- 최근 로그 {}줄 ---\n", lines.len()));
    for l in lines {
        out.push_str(l);
        out.push('\n');
    }
    out
}

fn build_diagnostics(app: &AppHandle) -> Result<String, String> {
    let data_dir = store_path(app)?
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default();
    let dir = log_dir();
    let lines = dir
        .as_deref()
        .map(|d| tail_lines(d, TAIL_LINES, LOG_KEEP_FILES))
        .unwrap_or_default();
    let header = DiagHeader {
        version: app.package_info().version.to_string(),
        identifier: app.config().identifier.clone(),
        os: win32::windows_version(),
        data_dir,
        log_dir: dir
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_else(|| "(없음)".into()),
        generated_at: format_local_iso(now_local_secs()),
    };
    // 경로의 사용자명은 가려서 내보낸다 — 로그 줄은 쓸 때 이미 가렸지만 머리말의
    // 데이터·로그 폴더 경로도 같은 규칙을 따른다.
    Ok(mask(&diagnostics_body(&header, &lines)))
}

/// JS 창의 오류 기록 — 태그는 호출한 창 라벨(js:<label>)로 Rust가 붙인다.
#[tauri::command]
pub fn diag_log(webview: WebviewWindow, level: String, msg: String) {
    let lvl = match level.as_str() {
        "error" => Level::Error,
        "warn" => Level::Warn,
        _ => Level::Info,
    };
    let msg: String = msg.chars().take(JS_MSG_MAX_CHARS).collect();
    log(lvl, &format!("js:{}", webview.label()), &msg);
}

/// 진단 정보 문자열만 반환 — selftest가 클립보드를 건드리지 않고 내용을 검증하는 경로.
#[tauri::command]
pub fn diagnostics_text(app: AppHandle) -> Result<String, String> {
    build_diagnostics(&app)
}

/// '진단 정보 복사' — 진단 정보를 만들어 클립보드에 넣고, 같은 문자열을 반환한다.
#[tauri::command]
pub fn copy_diagnostics(app: AppHandle) -> Result<String, String> {
    let text = build_diagnostics(&app)?;
    if let Err(e) = win32::set_clipboard_text(&text) {
        error("diag", &format!("clipboard FAIL {e}"));
        return Err(e);
    }
    info(
        "diag",
        &format!("copied diagnostics chars={}", text.chars().count()),
    );
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "guseok-diag-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn log_files(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn append_rotates_at_limit_and_keeps_three_files() {
        let dir = tmp_dir("rotate");
        // 상한 100바이트, 한 줄 20바이트(개행 포함) — 5줄마다 회전.
        for i in 0..40 {
            append_line(&dir, &format!("line-{i:03}-xxxxxxxxx"), 100, 3).unwrap();
        }
        assert_eq!(
            log_files(&dir),
            vec!["guseok-memo.1.log", "guseok-memo.2.log", "guseok-memo.log"]
        );
        for f in ["guseok-memo.log", "guseok-memo.1.log", "guseok-memo.2.log"] {
            let len = fs::metadata(dir.join(f)).unwrap().len();
            assert!(len <= 100, "{f} = {len} bytes");
        }
        // 가장 최근 줄은 현재 파일 끝, 가장 오래된 줄들은 회전으로 사라졌다.
        let cur = fs::read_to_string(dir.join("guseok-memo.log")).unwrap();
        assert!(cur.trim_end().ends_with("line-039-xxxxxxxxx"));
        let all: String = ["guseok-memo.2.log", "guseok-memo.1.log", "guseok-memo.log"]
            .iter()
            .map(|f| fs::read_to_string(dir.join(f)).unwrap())
            .collect();
        assert!(!all.contains("line-000-"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversize_line_does_not_loop_rotation() {
        let dir = tmp_dir("oversize");
        let big = "x".repeat(300);
        append_line(&dir, &big, 100, 3).unwrap();
        // 빈 파일에는 회전 없이 그대로 들어간다 — 다음 줄에서 한 번만 밀린다.
        assert_eq!(log_files(&dir), vec!["guseok-memo.log"]);
        append_line(&dir, "after", 100, 3).unwrap();
        assert_eq!(
            log_files(&dir),
            vec!["guseok-memo.1.log", "guseok-memo.log"]
        );
        assert_eq!(
            fs::read_to_string(dir.join("guseok-memo.log")).unwrap(),
            "after\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_spans_rotated_files_in_order() {
        let dir = tmp_dir("tail");
        for i in 0..40 {
            append_line(&dir, &format!("line-{i:03}-xxxxxxxxx"), 100, 3).unwrap();
        }
        let t = tail_lines(&dir, 7, 3);
        let want: Vec<String> = (33..40).map(|i| format!("line-{i:03}-xxxxxxxxx")).collect();
        assert_eq!(t, want);
        // 보관된 줄보다 많이 요청하면 있는 만큼 — 오래된 것부터 순서대로.
        let all = tail_lines(&dir, 1000, 3);
        assert_eq!(all.last().unwrap(), "line-039-xxxxxxxxx");
        assert!(all.windows(2).all(|w| w[0] < w[1]));
        // 파일이 없으면 빈 목록
        let empty = tmp_dir("tail-empty");
        assert!(tail_lines(&empty, 100, 3).is_empty());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty);
    }

    #[test]
    fn diagnostics_body_has_header_and_lines() {
        let h = DiagHeader {
            version: "0.3.2".into(),
            identifier: "com.guseok.memo".into(),
            os: "Windows 10 Pro 22H2 (빌드 19045.1)".into(),
            data_dir: "C:\\data".into(),
            log_dir: "C:\\logs".into(),
            generated_at: "2026-11-29T09:30:15".into(),
        };
        let body = diagnostics_body(&h, &["a".into(), "b".into()]);
        for want in [
            "앱 버전: 0.3.2 (com.guseok.memo)",
            "Windows: Windows 10 Pro 22H2 (빌드 19045.1)",
            "데이터 폴더: C:\\data",
            "로그 폴더: C:\\logs",
            "--- 최근 로그 2줄 ---\na\nb\n",
        ] {
            assert!(body.contains(want), "missing {want:?} in {body}");
        }
    }

    #[test]
    fn mask_hides_profile_and_user_segments() {
        let profile = Some("C:\\Users\\김민오");
        let user = Some("김민오");
        assert_eq!(
            mask_with("C:\\Users\\김민오\\AppData\\Local\\x\\logs", profile, user),
            "%USERPROFILE%\\AppData\\Local\\x\\logs"
        );
        // 대소문자·슬래시 표기가 달라도 같은 프로필
        assert_eq!(
            mask_with(
                "c:/users/KIM/a and C:\\USERS\\kim\\b",
                Some("C:\\Users\\kim"),
                Some("kim")
            ),
            "%USERPROFILE%/a and %USERPROFILE%\\b"
        );
        // 프로필 밖 경로의 사용자명 조각
        assert_eq!(
            mask_with("D:\\김민오\\메모 and D:/김민오", profile, user),
            "D:\\<user>\\메모 and D:/<user>"
        );
        // 경로 조각이 아닌 부분 일치는 그대로
        assert_eq!(
            mask_with("D:\\kimchi\\x skim", Some("C:\\Users\\kim"), Some("kim")),
            "D:\\kimchi\\x skim"
        );
        assert_eq!(mask_with("no path", None, None), "no path");
        // 프로필 경계 — C:\Users\kim은 C:\Users\kimchi를 가리지 않는다
        assert_eq!(
            mask_with("C:\\Users\\kimchi\\x", Some("C:\\Users\\kim"), None),
            "C:\\Users\\kimchi\\x"
        );
        // Debug 표기(\\ 두 겹)와, 사용자명과 다른 프로필 폴더 이름(Microsoft 계정 등)
        assert_eq!(
            mask_with(
                "path=\"C:\\\\Users\\\\kimmi\\\\Sync\" and D:\\kimmi\\memo",
                Some("C:\\Users\\kimmi"),
                Some("김민오")
            ),
            "path=\"%USERPROFILE%\\\\Sync\" and D:\\<user>\\memo"
        );
    }

    #[test]
    fn panic_text_records_thread_location_and_message() {
        // 전역 상태(LOG_DIR)는 건드리지 않는다 — 이 스레드의 panic만 임시 폴더에 쓰는 hook을
        // 잠깐 끼우고, 다른 테스트 스레드의 panic은 원래 hook으로 넘긴 뒤 되돌린다.
        let dir = tmp_dir("panic");
        let me = std::thread::current().id();
        let prev: std::sync::Arc<dyn Fn(&std::panic::PanicHookInfo<'_>) + Send + Sync> =
            std::sync::Arc::from(std::panic::take_hook());
        let (d2, p2) = (dir.clone(), prev.clone());
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().id() == me {
                let line = format_line(Level::Error, "panic", &panic_text(info));
                let _ = append_line(&d2, &line, LOG_MAX_BYTES, LOG_KEEP_FILES);
            } else {
                p2(info);
            }
        }));
        let r = std::panic::catch_unwind(|| panic!("diag-panic-probe"));
        let _ = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| prev(info)));
        assert!(r.is_err());
        let text = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        assert!(text.contains("ERROR panic :: thread '"), "{text}");
        assert!(text.contains("panicked at"), "{text}");
        assert!(text.contains("diag.rs"), "{text}");
        assert!(text.contains("diag-panic-probe"), "{text}");
        let _ = fs::remove_dir_all(&dir);
    }
}
