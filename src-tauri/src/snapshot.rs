//! 스냅샷 백업 — store.json을 저장 폴더 옆 snapshots/에 복사해 두고, 설정 › 저장에서
//! 골라 되돌린다.
//!
//! - 언제: 앱 시작 시 1회 + 실행 중 24시간마다. 직전 스냅샷과 내용이 같으면 새로 만들지
//!   않는다 — 재시작이 잦아도 보존 14칸이 같은 내용으로 채워져 오래된 이력이 밀려나지 않게.
//! - 무엇을: 현재 store.json의 바이트 그대로. JSON 객체로 파싱되지 않는 저장본(손상·쓰는
//!   중)은 스냅샷하지 않는다 — 손상본이 정상 스냅샷을 보존 범위 밖으로 밀어내지 않게.
//! - 어디에: store_path()의 부모 폴더/snapshots — 저장 폴더 지정(TD-05)을 따른다. 폴더를
//!   바꾸면 이전 폴더의 스냅샷은 그 자리에 남는다(충돌본과 같은 콜드 백업 정책).
//! - 보존: 이름 패턴 store-YYYY-MM-DDTHH-MM-SS[-n].json에 맞는 파일 중 최신 14개.
//!   패턴 밖의 파일은 건드리지 않는다.
//! - 복원: 대상 검증 → 현재 상태 스냅샷(실패하면 중단) → write_store(save_store와 같은
//!   원자적 쓰기·브로드캐스트·스케줄 갱신, src "restore") → 모든 창이 migrate 경유로 다시 그린다.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime};
use tauri::AppHandle;

use crate::diag;
use crate::retention;
use crate::scheduler::{format_local_iso, now_local_secs};
use crate::store_io::{is_valid_store, refresh_health, store_path, write_file_atomic, write_store};

const SNAPSHOT_DIR: &str = "snapshots";
const SNAPSHOT_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// 주기 판정 간격 — 절전 복귀 후에도 10분 안에 밀린 스냅샷을 찍는다.
const SNAPSHOT_CHECK_EVERY: Duration = Duration::from_secs(10 * 60);
/// 복원 브로드캐스트의 src — 창 라벨이 아니라 모든 창(설정 창 포함)이 적용한다.
const RESTORE_SRC: &str = "restore";

fn snapshots_dir(store_file: &Path) -> PathBuf {
    store_file
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(SNAPSHOT_DIR)
}

/// 파일명 스탬프 — 충돌본과 같은 로컬 벽시계 "YYYY-MM-DDTHH-MM-SS".
fn snapshot_stamp() -> String {
    format_local_iso(now_local_secs()).replace(':', "-")
}

fn snapshot_file_name(stamp: &str, seq: u32) -> String {
    if seq <= 1 {
        format!("store-{stamp}.json")
    } else {
        format!("store-{stamp}-{seq}.json")
    }
}

fn is_stamp(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 19
        && b.iter().enumerate().all(|(i, &c)| match i {
            4 | 7 | 13 | 16 => c == b'-',
            10 => c == b'T',
            _ => c.is_ascii_digit(),
        })
}

/// 파일명 → (스탬프, 순번). 정규 이름(snapshot_file_name이 만드는 그대로)만 인정한다 —
/// 경로 구분자·상대 경로가 섞인 이름도 여기서 걸러져 복원 대상이 될 수 없다.
fn parse_snapshot_name(name: &str) -> Option<(&str, u32)> {
    let rest = name.strip_prefix("store-")?.strip_suffix(".json")?;
    let stamp = rest.get(..19)?;
    if !is_stamp(stamp) {
        return None;
    }
    let seq = match rest.get(19..)? {
        "" => 1,
        tail => {
            let digits = tail.strip_prefix('-')?;
            if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            digits.parse::<u32>().ok()?
        }
    };
    (snapshot_file_name(stamp, seq) == name).then_some((stamp, seq))
}

/// "2026-11-29T09-30-15" → "2026-11-29T09:30:15" (UI 표시용 로컬 ISO).
fn stamp_to_iso(stamp: &str) -> String {
    format!("{}:{}:{}", &stamp[..13], &stamp[14..16], &stamp[17..19])
}

#[derive(Debug)]
struct SnapshotFile {
    stamp: String,
    seq: u32,
    name: String,
    path: PathBuf,
}

/// snapshots/ 안의 패턴 일치 파일 — 오래된 것부터 (스탬프, 순번) 순.
fn list_snapshot_files(dir: &Path) -> Vec<SnapshotFile> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut v: Vec<SnapshotFile> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let (stamp, seq) = parse_snapshot_name(&name).map(|(s, n)| (s.to_string(), n))?;
            Some(SnapshotFile {
                stamp,
                seq,
                path: e.path(),
                name,
            })
        })
        .collect();
    v.sort_by(|a, b| (a.stamp.as_str(), a.seq).cmp(&(b.stamp.as_str(), b.seq)));
    v
}

/// 스냅샷·복원 대상이 될 수 있는 저장본인지 — JSON 객체로 파싱돼야 한다.
fn parse_store(bytes: &[u8]) -> Option<serde_json::Value> {
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    v.is_object().then_some(v)
}

fn index_count(v: &serde_json::Value) -> usize {
    v.get("indexes")
        .and_then(|a| a.as_array())
        .map_or(0, |a| a.len())
}

/// 같은 초에 여러 번 찍히면 -2, -3… 순번으로 비켜 간다.
fn pick_snapshot_path(dir: &Path, stamp: &str) -> PathBuf {
    (1..1000u32)
        .map(|n| dir.join(snapshot_file_name(stamp, n)))
        .find(|p| !p.exists())
        .unwrap_or_else(|| dir.join(snapshot_file_name(stamp, 1000)))
}

/// 최신 keep개만 남기고 오래된 패턴 일치 파일을 지운다. protect는 이번만 제외한다 —
/// 복원 중인 가장 오래된 스냅샷이 복원 직전 스냅샷 때문에 밀려나지 않게.
fn prune_snapshots(dir: &Path, keep: usize, protect: Option<&Path>) -> usize {
    let files = list_snapshot_files(dir);
    let excess = files.len().saturating_sub(keep);
    files
        .iter()
        .take(excess)
        .filter(|f| protect != Some(f.path.as_path()))
        .filter(|f| fs::remove_file(&f.path).is_ok())
        .count()
}

#[derive(Debug, PartialEq, Eq)]
enum SnapshotOutcome {
    Written(PathBuf),
    /// 직전 스냅샷과 내용이 같다 — 그 스냅샷이 이미 현재 상태를 보관하고 있다.
    Unchanged,
    /// store.json이 아직 없다(첫 실행 등).
    Missing,
    /// JSON 객체로 파싱되지 않는다 — 스냅샷하지 않는다.
    Invalid,
}

/// store_file의 현재 내용을 snapshots/에 남긴다 — 파일 연산만(AppHandle 없이 테스트).
fn take_snapshot_in(
    store_file: &Path,
    stamp: &str,
    keep: usize,
    protect: Option<&Path>,
) -> Result<SnapshotOutcome, String> {
    let bytes = match fs::read(store_file) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(SnapshotOutcome::Missing),
        Err(e) => return Err(format!("store.json 읽기 실패: {e}")),
    };
    if !is_valid_store(&bytes) {
        return Ok(SnapshotOutcome::Invalid);
    }
    let dir = snapshots_dir(store_file);
    fs::create_dir_all(&dir).map_err(|e| format!("snapshots 폴더를 만들지 못했습니다: {e}"))?;
    if let Some(last) = list_snapshot_files(&dir).last() {
        if fs::read(&last.path).is_ok_and(|b| b == bytes) {
            return Ok(SnapshotOutcome::Unchanged);
        }
    }
    let dst = pick_snapshot_path(&dir, stamp);
    // tmp(fsync) → rename — 절반 쓰인 스냅샷이 목록에 보이지 않게. tmp(.tmp)는 패턴 밖이다.
    write_file_atomic(&dst, &bytes).map_err(|e| format!("스냅샷 쓰기 실패: {e}"))?;
    prune_snapshots(&dir, keep, protect);
    Ok(SnapshotOutcome::Written(dst))
}

/// 복원 준비 — 대상 이름·내용 검증 → 현재 상태 스냅샷(대상은 보존 정리에서 보호).
/// 현재 상태를 남기지 못하면(쓰기 실패) Err로 복원을 막는다. 반환한 문자열을
/// 호출자가 store.json에 그대로 쓴다.
fn prepare_restore(
    store_file: &Path,
    name: &str,
    stamp: &str,
    keep: usize,
) -> Result<(String, SnapshotOutcome), String> {
    if parse_snapshot_name(name).is_none() {
        return Err("스냅샷 이름이 올바르지 않습니다".into());
    }
    let path = snapshots_dir(store_file).join(name);
    let bytes = fs::read(&path).map_err(|e| format!("스냅샷을 읽지 못했습니다: {e}"))?;
    if !is_valid_store(&bytes) {
        return Err("스냅샷 파일이 손상되어 복원할 수 없습니다".into());
    }
    let json = String::from_utf8(bytes).map_err(|_| "스냅샷 파일이 손상되어 복원할 수 없습니다")?;
    let pre = take_snapshot_in(store_file, stamp, keep, Some(&path))?;
    Ok((json, pre))
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    name: String,
    /// 로컬 시각 "YYYY-MM-DDTHH:MM:SS"
    created_at: String,
    /// 손상돼 읽을 수 없는 스냅샷은 None
    index_count: Option<usize>,
    bytes: u64,
}

/// 목록 — 최신 먼저.
fn snapshot_infos(store_file: &Path) -> Vec<SnapshotInfo> {
    let mut v: Vec<SnapshotInfo> = list_snapshot_files(&snapshots_dir(store_file))
        .into_iter()
        .map(|f| {
            let bytes = fs::read(&f.path).ok();
            SnapshotInfo {
                created_at: stamp_to_iso(&f.stamp),
                index_count: bytes
                    .as_deref()
                    .and_then(parse_store)
                    .map(|v| index_count(&v)),
                bytes: bytes.map_or(0, |b| b.len() as u64),
                name: f.name,
            }
        })
        .collect();
    v.reverse();
    v
}

/// 스냅샷 쓰기 직렬화 — 시작·주기 스레드와 복원 커맨드가 같은 폴더를 다룬다.
static SNAPSHOT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_snapshots() -> MutexGuard<'static, ()> {
    SNAPSHOT_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 스냅샷 1회 + 진단 로그 — 새로 쓴 파일명(Written일 때)을 돌려준다.
/// 로그에는 파일명만 남긴다(경로의 사용자명은 diag가 가린다).
fn snapshot_logged(app: &AppHandle, reason: &str) -> Result<Option<String>, String> {
    let p = store_path(app).inspect_err(|e| {
        diag::error("snapshot", &format!("{reason} FAIL store path: {e}"));
    })?;
    let _guard = lock_snapshots();
    match take_snapshot_in(
        &p,
        &snapshot_stamp(),
        retention::current().snapshot_keep,
        None,
    ) {
        Ok(SnapshotOutcome::Written(dst)) => {
            let name = dst
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            diag::info("snapshot", &format!("{reason} wrote {name}"));
            Ok(Some(name))
        }
        Ok(SnapshotOutcome::Unchanged) => {
            diag::info("snapshot", &format!("{reason} skip unchanged"));
            Ok(None)
        }
        Ok(SnapshotOutcome::Missing) => {
            diag::info("snapshot", &format!("{reason} skip no store"));
            Ok(None)
        }
        Ok(SnapshotOutcome::Invalid) => {
            diag::warn("snapshot", &format!("{reason} skip invalid store.json"));
            Ok(None)
        }
        Err(e) => {
            diag::error("snapshot", &format!("{reason} FAIL {e}"));
            Err(e)
        }
    }
}

/// 시작·주기 스냅샷 — 실패해도 앱 동작은 계속된다(진단 로그에만 남는다).
pub(crate) fn take_snapshot(app: &AppHandle, reason: &str) {
    let _ = snapshot_logged(app, reason);
}

/// 손상 복구 후보 — 최신 스냅샷부터 (파일명, 경로). store_io의 부팅 복구가 .bak 다음에 쓴다.
pub(crate) fn recovery_candidates(store_file: &Path) -> Vec<(String, PathBuf)> {
    list_snapshot_files(&snapshots_dir(store_file))
        .into_iter()
        .rev()
        .map(|f| (f.name, f.path))
        .collect()
}

/// 백업 JSON 파일 복원 (T-6) — 스냅샷 복원과 같은 경로: 내용 검증 → 현재 상태 스냅샷
/// (남기지 못하면 중단) → write_store 원자 교체(src "restore", 모든 창이 다시 그림) →
/// 교체가 성공한 뒤에만 손상 차단을 재평가해 푼다. json은 설정 창이 migrate한 결과다.
#[tauri::command]
pub fn restore_backup(app: AppHandle, json: String) -> Result<RestoreResult, String> {
    if !is_valid_store(json.as_bytes()) {
        return Err("백업 파일 형식이 올바르지 않습니다".into());
    }
    let p = store_path(&app)?;
    let _guard = lock_snapshots();
    let pre = take_snapshot_in(
        &p,
        &snapshot_stamp(),
        retention::current().snapshot_keep,
        None,
    )
    .inspect_err(|e| {
        diag::error(
            "snapshot",
            &format!("backup-restore FAIL pre-snapshot: {e}"),
        )
    })?;
    write_store(&app, &p, &json, RESTORE_SRC)?;
    refresh_health(&p);
    let pre_snapshot = written_name(&pre);
    diag::info(
        "snapshot",
        &format!(
            "restored backup file bytes={} pre={}",
            json.len(),
            pre_snapshot.as_deref().unwrap_or("-")
        ),
    );
    Ok(RestoreResult {
        restored: "backup".into(),
        pre_snapshot,
    })
}

fn written_name(o: &SnapshotOutcome) -> Option<String> {
    match o {
        SnapshotOutcome::Written(dst) => dst.file_name().map(|n| n.to_string_lossy().into_owned()),
        _ => None,
    }
}

/// 주기 판정 — 마지막 시도 후 interval이 지났으면 (true, now). 벽시계가 뒤로 가면
/// (시간대 변경·수동 조정) 기준을 지금으로 다시 잡는다 — 그동안 영영 안 찍히지 않게.
fn next_due(last: SystemTime, now: SystemTime, interval: Duration) -> (bool, SystemTime) {
    match now.duration_since(last) {
        Ok(d) if d >= interval => (true, now),
        Ok(_) => (false, last),
        Err(_) => (false, now),
    }
}

/// 주기 간격 — debug 빌드에서만 GUSEOK_QA_SNAPSHOT_SECS로 줄일 수 있다(격리 후보 앱 QA용).
fn snapshot_interval() -> Duration {
    if cfg!(debug_assertions) {
        if let Some(secs) = std::env::var("GUSEOK_QA_SNAPSHOT_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|s| *s > 0)
        {
            return Duration::from_secs(secs);
        }
    }
    SNAPSHOT_INTERVAL
}

/// 실행 중 하루 1회 — 시작 스냅샷(setup)이 기준점이다. 앱 수명과 동일(detached).
pub(crate) fn snapshot_loop(app: AppHandle) {
    let interval = snapshot_interval();
    let check = SNAPSHOT_CHECK_EVERY.min(interval);
    let mut last = SystemTime::now();
    loop {
        std::thread::sleep(check);
        let (due, next) = next_due(last, SystemTime::now(), interval);
        // 쓰기가 실패하면(점유·디스크) 기준을 옮기지 않아 다음 판정(최대 10분 뒤)에 다시 시도한다.
        if !due || snapshot_logged(&app, "daily").is_ok() {
            last = next;
        }
    }
}

#[tauri::command]
pub async fn list_snapshots(app: AppHandle) -> Result<Vec<SnapshotInfo>, String> {
    let p = store_path(&app)?;
    Ok(snapshot_infos(&p))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    restored: String,
    /// 복원 직전 상태를 새로 남긴 스냅샷 이름 — 직전 스냅샷과 같아 생략했으면 None
    pre_snapshot: Option<String>,
}

/// 설정 › 저장의 스냅샷 복원 — 동기 커맨드라 메인 스레드에서 save_store와 직렬화된다.
#[tauri::command]
pub fn restore_snapshot(app: AppHandle, name: String) -> Result<RestoreResult, String> {
    let p = store_path(&app)?;
    let _guard = lock_snapshots();
    let (json, pre) = match prepare_restore(
        &p,
        &name,
        &snapshot_stamp(),
        retention::current().snapshot_keep,
    ) {
        Ok(v) => v,
        Err(e) => {
            diag::error("snapshot", &format!("restore FAIL {name}: {e}"));
            return Err(e);
        }
    };
    if pre == SnapshotOutcome::Invalid {
        diag::warn(
            "snapshot",
            "restore: current store.json is corrupt — write_store keeps it as store.corrupt-*.json",
        );
    }
    write_store(&app, &p, &json, RESTORE_SRC)?;
    refresh_health(&p);
    let pre_snapshot = written_name(&pre);
    diag::info(
        "snapshot",
        &format!(
            "restored {name} bytes={} pre={}",
            json.len(),
            pre_snapshot.as_deref().unwrap_or("-")
        ),
    );
    Ok(RestoreResult {
        restored: name,
        pre_snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store_io::replace_store_file;

    const SNAPSHOT_KEEP: usize = crate::retention::RETENTION.snapshot_keep;
    const V1_FIXTURE: &str = include_str!("../../plan_setup/fixtures/store-v1.json");

    /// 테스트 격리용 임시 저장 폴더 — store.json 경로를 돌려준다.
    fn store_fixture(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "guseok-snap-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&d).unwrap();
        d.join("store.json")
    }

    fn cleanup(store: &Path) {
        let _ = fs::remove_dir_all(store.parent().unwrap());
    }

    fn names(store: &Path) -> Vec<String> {
        list_snapshot_files(&snapshots_dir(store))
            .into_iter()
            .map(|f| f.name)
            .collect()
    }

    fn stamp_n(i: u32) -> String {
        format!("2026-11-{:02}T09-00-00", i + 1)
    }

    #[test]
    fn snapshot_names_parse_strictly() {
        assert_eq!(
            parse_snapshot_name("store-2026-11-29T09-30-15.json"),
            Some(("2026-11-29T09-30-15", 1))
        );
        assert_eq!(
            parse_snapshot_name("store-2026-11-29T09-30-15-3.json"),
            Some(("2026-11-29T09-30-15", 3))
        );
        for bad in [
            "store-2026-11-29T09-30-15-1.json",  // 순번 1은 접미 없는 정규명뿐
            "store-2026-11-29T09-30-15-02.json", // 0 채움 비정규
            "store-2026-11-29T09-30-15-+2.json",
            "store-2026-11-29T09-30-15.tmp",
            "store-2026-11-29 09-30-15.json",
            "store.conflict-2026-11-29T09-30-15.json",
            "store.json",
            "store.bak.json",
            "..\\store-2026-11-29T09-30-15.json",
            "sub/store-2026-11-29T09-30-15.json",
            "store-2026-11-29T09-30-15한.json",
        ] {
            assert_eq!(parse_snapshot_name(bad), None, "{bad}");
        }
        assert_eq!(stamp_to_iso("2026-11-29T09-30-15"), "2026-11-29T09:30:15");
    }

    #[test]
    fn snapshot_copies_exact_bytes_and_skips_unchanged() {
        let store = store_fixture("exact");
        assert_eq!(
            take_snapshot_in(&store, &stamp_n(0), 14, None),
            Ok(SnapshotOutcome::Missing)
        );
        fs::write(&store, V1_FIXTURE).unwrap();
        let SnapshotOutcome::Written(dst) =
            take_snapshot_in(&store, &stamp_n(0), 14, None).unwrap()
        else {
            panic!("expected Written");
        };
        assert_eq!(fs::read(&dst).unwrap(), V1_FIXTURE.as_bytes());
        // 내용이 같으면 같은 날·다음 날 모두 새로 만들지 않는다
        assert_eq!(
            take_snapshot_in(&store, &stamp_n(1), 14, None),
            Ok(SnapshotOutcome::Unchanged)
        );
        // 같은 초에 내용이 바뀌면 순번으로 비켜 간다
        fs::write(&store, "{\"version\":3,\"indexes\":[]}").unwrap();
        take_snapshot_in(&store, &stamp_n(0), 14, None).unwrap();
        assert_eq!(
            names(&store),
            vec![
                "store-2026-11-01T09-00-00.json",
                "store-2026-11-01T09-00-00-2.json"
            ]
        );
        cleanup(&store);
    }

    #[test]
    fn snapshot_never_copies_unparsable_store() {
        let store = store_fixture("invalid");
        for body in ["", "   ", "{\"version\":3,", "[1,2]", "\"text\"", "null"] {
            fs::write(&store, body).unwrap();
            assert_eq!(
                take_snapshot_in(&store, &stamp_n(0), 14, None),
                Ok(SnapshotOutcome::Invalid),
                "{body:?}"
            );
        }
        assert!(names(&store).is_empty());
        cleanup(&store);
    }

    #[test]
    fn retention_keeps_newest_14_and_ignores_foreign_files() {
        let store = store_fixture("retention");
        let dir = snapshots_dir(&store);
        fs::create_dir_all(&dir).unwrap();
        // 패턴 밖 파일은 보존 정리 대상이 아니다
        fs::write(dir.join("notes.txt"), b"keep").unwrap();
        fs::write(dir.join("store.conflict-2026-01-01T00-00-00.json"), b"{}").unwrap();
        for i in 0..20u32 {
            fs::write(
                &store,
                format!("{{\"version\":3,\"n\":{i},\"indexes\":[]}}"),
            )
            .unwrap();
            take_snapshot_in(&store, &stamp_n(i), SNAPSHOT_KEEP, None).unwrap();
        }
        let got = names(&store);
        assert_eq!(got.len(), SNAPSHOT_KEEP);
        assert_eq!(got.first().unwrap(), &snapshot_file_name(&stamp_n(6), 1));
        assert_eq!(got.last().unwrap(), &snapshot_file_name(&stamp_n(19), 1));
        assert!(dir.join("notes.txt").exists());
        assert!(dir.join("store.conflict-2026-01-01T00-00-00.json").exists());
        // 목록은 최신 먼저, 각 스냅샷의 인덱스 수·크기를 담는다
        let infos = snapshot_infos(&store);
        assert_eq!(infos.len(), SNAPSHOT_KEEP);
        assert_eq!(infos[0].created_at, "2026-11-20T09:00:00");
        assert_eq!(infos[0].index_count, Some(0));
        assert!(infos[0].bytes > 0);
        cleanup(&store);
    }

    #[test]
    fn restore_returns_exact_snapshot_and_keeps_current_first() {
        let store = store_fixture("restore");
        // A(구버전 fixture) 스냅샷 → 편집 B → A 복원
        fs::write(&store, V1_FIXTURE).unwrap();
        take_snapshot_in(&store, &stamp_n(0), 14, None).unwrap();
        let b =
            "{\"version\":3,\"indexes\":[{\"id\":\"b1\",\"content\":\"<p>B</p>\"}],\"trash\":[]}";
        fs::write(&store, b).unwrap();
        let a_name = snapshot_file_name(&stamp_n(0), 1);
        let (json, pre) = prepare_restore(&store, &a_name, &stamp_n(1), 14).unwrap();
        assert_eq!(json, V1_FIXTURE);
        // 복원 직전 상태(B)가 먼저 스냅샷으로 남는다
        let SnapshotOutcome::Written(pre_path) = pre else {
            panic!("expected pre-restore snapshot, got {pre:?}");
        };
        assert_eq!(fs::read_to_string(&pre_path).unwrap(), b);
        // save_store와 같은 파일 교체 경로 → store.json이 A와 바이트 단위로 같다, B는 .bak
        replace_store_file(&store, &json).unwrap();
        assert_eq!(fs::read_to_string(&store).unwrap(), V1_FIXTURE);
        assert_eq!(
            fs::read_to_string(store.with_file_name("store.bak.json")).unwrap(),
            b
        );
        assert!(!store.with_file_name("store.tmp.json").exists());
        // 구버전 store도 목록에서 인덱스 수를 읽는다
        let v1_indexes = parse_store(V1_FIXTURE.as_bytes()).map(|v| index_count(&v));
        assert!(v1_indexes.is_some_and(|n| n > 0));
        let infos = snapshot_infos(&store);
        assert_eq!(infos.last().unwrap().index_count, v1_indexes);
        cleanup(&store);
    }

    #[test]
    fn restore_of_oldest_snapshot_is_not_pruned_by_pre_snapshot() {
        let store = store_fixture("protect");
        for i in 0..SNAPSHOT_KEEP as u32 {
            fs::write(&store, format!("{{\"n\":{i}}}")).unwrap();
            take_snapshot_in(&store, &stamp_n(i), SNAPSHOT_KEEP, None).unwrap();
        }
        fs::write(&store, "{\"n\":\"current\"}").unwrap();
        let oldest = snapshot_file_name(&stamp_n(0), 1);
        let (json, pre) = prepare_restore(&store, &oldest, &stamp_n(20), SNAPSHOT_KEEP).unwrap();
        assert_eq!(json, "{\"n\":0}");
        assert!(matches!(pre, SnapshotOutcome::Written(_)));
        // 복원 대상은 이번 정리에서 보호돼 남고(15개), 다음 정리에서 14개로 돌아간다
        let got = names(&store);
        assert_eq!(got.len(), SNAPSHOT_KEEP + 1);
        assert!(got.contains(&oldest));
        cleanup(&store);
    }

    #[test]
    fn restore_rejects_bad_name_and_corrupt_snapshot() {
        let store = store_fixture("reject");
        fs::write(&store, "{\"n\":1}").unwrap();
        let dir = snapshots_dir(&store);
        fs::create_dir_all(&dir).unwrap();
        let corrupt = snapshot_file_name(&stamp_n(0), 1);
        fs::write(dir.join(&corrupt), "{\"n\":").unwrap();
        assert!(prepare_restore(&store, &corrupt, &stamp_n(1), 14).is_err());
        assert!(prepare_restore(&store, "..\\store.json", &stamp_n(1), 14).is_err());
        assert!(
            prepare_restore(&store, &snapshot_file_name(&stamp_n(5), 1), &stamp_n(1), 14).is_err()
        );
        // 거절된 복원은 현재 상태 스냅샷도 만들지 않는다
        assert_eq!(names(&store), vec![corrupt.clone()]);
        assert_eq!(fs::read_to_string(&store).unwrap(), "{\"n\":1}");
        // 손상된 스냅샷은 목록에서 인덱스 수가 비어 있다
        assert_eq!(snapshot_infos(&store)[0].index_count, None);
        cleanup(&store);
    }

    #[test]
    fn next_due_once_per_interval_and_rebases_on_clock_back() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let day = SNAPSHOT_INTERVAL;
        assert_eq!(
            next_due(t0, t0 + Duration::from_secs(3600), day),
            (false, t0)
        );
        assert_eq!(next_due(t0, t0 + day, day), (true, t0 + day));
        let later = t0 + day * 3;
        assert_eq!(next_due(t0, later, day), (true, later));
        // 벽시계가 뒤로 가면 지금으로 재기준 — 다음 판정은 그 시점부터 하루
        let back = t0 - Duration::from_secs(7200);
        assert_eq!(next_due(t0, back, day), (false, back));
        assert_eq!(SNAPSHOT_KEEP, crate::retention::current().snapshot_keep);
        assert_eq!(SNAPSHOT_INTERVAL, Duration::from_secs(86_400));
    }
}
