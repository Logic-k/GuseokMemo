use tauri::AppHandle;

use crate::qa_write;

#[derive(serde::Serialize, Clone)]
pub struct WorkArea {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) w: f64,
    pub(crate) h: f64,
    pub(crate) scale: f64,
    pub(crate) index: i32,
    pub(crate) name: String,
}

#[tauri::command]
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey_with_flags(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            winreg::enums::KEY_SET_VALUE,
        )
        .map_err(|e| e.to_string())?;
    if enabled {
        let value = format!("\"{}\"", exe.display());
        key.set_value("GuseokMemo", &value)
            .map_err(|e| e.to_string())?;
    } else {
        let _ = key.delete_value("GuseokMemo");
    }
    Ok(())
}

#[tauri::command]
pub fn monitors(app: AppHandle) -> Result<Vec<WorkArea>, String> {
    let monitors: Vec<_> = app.available_monitors().map_err(|e| e.to_string())?;
    if monitors.is_empty() {
        return Err("no monitor".into());
    }
    Ok(monitors
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let p = m.position();
            let s = m.size();
            let scale = m.scale_factor();
            let (wl, wt, wr, wb) = monitor_work_area(p.x, p.y, s.width as i32, s.height as i32);
            WorkArea {
                x: wl as f64 / scale,
                y: wt as f64 / scale,
                w: (wr - wl) as f64 / scale,
                h: (wb - wt) as f64 / scale,
                scale,
                index: i as i32,
                name: m
                    .name()
                    .cloned()
                    .unwrap_or_else(|| format!("모니터 {}", i + 1)),
            }
        })
        .collect())
}

#[tauri::command]
pub fn work_area(app: AppHandle, which: String) -> Result<WorkArea, String> {
    let monitors: Vec<_> = app.available_monitors().map_err(|e| e.to_string())?;
    if monitors.is_empty() {
        return Err("no monitor".into());
    }
    let mut chosen = 0usize;
    if which == "auto" {
        let cursor = cursor_point();
        for (i, m) in monitors.iter().enumerate() {
            let p = m.position();
            let s = m.size();
            if cursor.0 >= p.x
                && cursor.0 < p.x + s.width as i32
                && cursor.1 >= p.y
                && cursor.1 < p.y + s.height as i32
            {
                chosen = i;
                break;
            }
        }
    } else if let Ok(n) = which.parse::<usize>() {
        if n < monitors.len() {
            chosen = n;
        }
    }
    let m = &monitors[chosen];
    let p = m.position();
    let s = m.size();
    let scale = m.scale_factor();
    let (wl, wt, wr, wb) = monitor_work_area(p.x, p.y, s.width as i32, s.height as i32);
    Ok(WorkArea {
        x: wl as f64 / scale,
        y: wt as f64 / scale,
        w: (wr - wl) as f64 / scale,
        h: (wb - wt) as f64 / scale,
        scale,
        index: chosen as i32,
        name: m
            .name()
            .cloned()
            .unwrap_or_else(|| format!("모니터 {}", chosen + 1)),
    })
}

#[cfg(target_os = "windows")]
fn cursor_point() -> (i32, i32) {
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
    }
    let mut p = Point { x: 0, y: 0 };
    unsafe {
        GetCursorPos(&mut p);
    }
    (p.x, p.y)
}

#[cfg(not(target_os = "windows"))]
fn cursor_point() -> (i32, i32) {
    (0, 0)
}

#[cfg(target_os = "windows")]
fn monitor_work_area(x: i32, y: i32, w: i32, h: i32) -> (i32, i32, i32, i32) {
    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }
    #[repr(C)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    extern "system" {
        fn MonitorFromPoint(pt: Point, flags: u32) -> isize;
        fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
    }
    let pt = Point { x, y };
    unsafe {
        let hmon = MonitorFromPoint(pt, 2);
        if hmon != 0 {
            let mut info = MonitorInfo {
                cb_size: std::mem::size_of::<MonitorInfo>() as u32,
                rc_monitor: Rect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                rc_work: Rect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                dw_flags: 0,
            };
            if GetMonitorInfoW(hmon, &mut info) != 0 {
                return (
                    info.rc_work.left,
                    info.rc_work.top,
                    info.rc_work.right,
                    info.rc_work.bottom,
                );
            }
        }
    }
    (x, y, x + w, y + h)
}

#[cfg(not(target_os = "windows"))]
fn monitor_work_area(x: i32, y: i32, w: i32, h: i32) -> (i32, i32, i32, i32) {
    (x, y, x + w, y + h)
}

pub(crate) fn autostart_qa() {
    let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let prev = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
        .and_then(|k| k.get_value::<String, _>("GuseokMemo"))
        .ok();
    let enable = set_autostart(true);
    let present = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
        .and_then(|k| k.get_value::<String, _>("GuseokMemo"))
        .is_ok();
    let restored = match prev {
        Some(v) => hkcu
            .open_subkey_with_flags(
                "Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                winreg::enums::KEY_SET_VALUE,
            )
            .and_then(|k| k.set_value("GuseokMemo", &v)),
        None => set_autostart(false).map_err(std::io::Error::other),
    };
    let ok = enable.is_ok() && present && restored.is_ok();
    qa_write(&format!(
        "{} autostart :: enable={:?} present={} restored={:?}",
        if ok { "PASS" } else { "FAIL" },
        enable.err(),
        present,
        restored.err()
    ));
}

// ==================== 진단 정보 — OS 버전·클립보드 ====================

/// 레지스트리 값 → 사람이 읽는 Windows 버전. ProductName은 Windows 11에서도
/// "Windows 10 …"으로 남아 있어 빌드 22000 이상이면 11로 고쳐 쓴다.
fn format_windows_version(product: &str, display: &str, build: &str, ubr: u32) -> String {
    let product = if product.trim().is_empty() {
        "Windows"
    } else {
        product.trim()
    };
    let is_11 = build.parse::<u32>().is_ok_and(|b| b >= 22000);
    let name = match (is_11, product.strip_prefix("Windows 10")) {
        (true, Some(rest)) => format!("Windows 11{rest}"),
        _ => product.to_string(),
    };
    let mut out = name;
    if !display.trim().is_empty() {
        out.push(' ');
        out.push_str(display.trim());
    }
    if !build.is_empty() {
        out.push_str(&format!(" (빌드 {build}.{ubr})"));
    }
    out
}

/// 현재 Windows 버전 — HKLM\…\CurrentVersion 읽기 전용 조회. 실패하면 "Windows (알 수 없음)".
pub(crate) fn windows_version() -> String {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    let Ok(k) = hklm.open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") else {
        return "Windows (알 수 없음)".into();
    };
    let s = |name: &str| k.get_value::<String, _>(name).unwrap_or_default();
    let display = Some(s("DisplayVersion"))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| s("ReleaseId"));
    let build = Some(s("CurrentBuildNumber"))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| s("CurrentBuild"));
    let ubr = k.get_value::<u32, _>("UBR").unwrap_or(0);
    format_windows_version(&s("ProductName"), &display, &build, ubr)
}

/// 클립보드에 텍스트(CF_UNICODETEXT)를 넣는다. 웹뷰 Clipboard API는 창 포커스·사용자
/// 활성화 조건에 걸릴 수 있어 Win32로 직접 쓴다. 다른 프로그램이 클립보드를 잠깐
/// 열고 있으면 OpenClipboard가 실패하므로 짧게 재시도한다.
#[cfg(target_os = "windows")]
pub(crate) fn set_clipboard_text(text: &str) -> Result<(), String> {
    extern "system" {
        fn OpenClipboard(hwnd: isize) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: isize) -> isize;
        fn CloseClipboard() -> i32;
        fn GlobalAlloc(flags: u32, bytes: usize) -> isize;
        fn GlobalLock(mem: isize) -> *mut u16;
        fn GlobalUnlock(mem: isize) -> i32;
        fn GlobalFree(mem: isize) -> isize;
    }
    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let mut opened = false;
    for _ in 0..10 {
        if unsafe { OpenClipboard(0) } != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    if !opened {
        return Err("클립보드를 열 수 없습니다 — 다른 프로그램이 사용 중입니다".into());
    }
    let result = unsafe {
        let mem = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2);
        if mem == 0 {
            Err("클립보드 메모리 할당 실패".to_string())
        } else {
            let ptr = GlobalLock(mem);
            if ptr.is_null() {
                GlobalFree(mem);
                Err("클립보드 메모리 잠금 실패".to_string())
            } else {
                std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
                GlobalUnlock(mem);
                EmptyClipboard();
                // 성공하면 메모리 소유권이 시스템으로 넘어간다 — 실패할 때만 해제한다.
                if SetClipboardData(CF_UNICODETEXT, mem) == 0 {
                    GlobalFree(mem);
                    Err("클립보드에 쓰지 못했습니다".to_string())
                } else {
                    Ok(())
                }
            }
        }
    };
    unsafe { CloseClipboard() };
    result
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn set_clipboard_text(_text: &str) -> Result<(), String> {
    Err("클립보드 복사는 Windows에서만 지원합니다".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_version_format_corrects_11() {
        assert_eq!(
            format_windows_version("Windows 10 Pro", "23H2", "22631", 4460),
            "Windows 11 Pro 23H2 (빌드 22631.4460)"
        );
        assert_eq!(
            format_windows_version("Windows 10 Education", "22H2", "19045", 5131),
            "Windows 10 Education 22H2 (빌드 19045.5131)"
        );
        // 값이 비어 있어도 문자열은 만들어진다
        assert_eq!(format_windows_version("", "", "", 0), "Windows");
        assert_eq!(
            format_windows_version("Windows Server 2022", "", "20348", 1),
            "Windows Server 2022 (빌드 20348.1)"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_version_reads_registry() {
        let v = windows_version();
        assert!(v.starts_with("Windows"), "{v}");
        assert!(v.contains("빌드"), "{v}");
    }
}
