//! 법적 고지 문서 — 설치 폴더의 `legal/` 리소스(tauri.conf.json `bundle.resources`)를
//! 설정 > 정보 화면에 보여 준다. 이름은 허용 목록으로만 받아 임의 경로를 읽지 않는다.

use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// 정보 화면에서 여는 문서 — (id, 번들 안 파일 이름, 저장소 안 원본 경로).
const DOCS: &[(&str, &str, &str)] = &[
    ("eula", "EULA.md", "docs/legal/EULA.md"),
    ("privacy", "PRIVACY.md", "docs/legal/PRIVACY.md"),
    ("refund", "REFUND.md", "docs/legal/REFUND.md"),
    (
        "notices",
        "THIRD-PARTY-NOTICES.txt",
        "THIRD-PARTY-NOTICES.txt",
    ),
];

fn lookup(name: &str) -> Result<(&'static str, &'static str), String> {
    DOCS.iter()
        .find(|(id, _, _)| *id == name)
        .map(|(_, file, src)| (*file, *src))
        .ok_or_else(|| format!("unknown legal doc: {name}"))
}

/// 번들 리소스 경로. 개발 빌드에서 리소스가 아직 복사되지 않았으면 저장소 원본을 쓴다.
fn doc_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let (file, src) = lookup(name)?;
    let bundled = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("legal")
        .join(file);
    if bundled.is_file() || !cfg!(debug_assertions) {
        return Ok(bundled);
    }
    Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(src))
}

#[tauri::command]
pub fn read_legal_doc(app: AppHandle, name: String) -> Result<String, String> {
    let path = doc_path(&app, &name)?;
    std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))
}

/// 탐색기에서 문서 파일을 선택한 상태로 연다(파일로 저장·인쇄하려는 사용자용).
#[tauri::command]
pub fn reveal_legal_doc(app: AppHandle, name: String) -> Result<(), String> {
    let path = doc_path(&app, &name)?;
    if !path.is_file() {
        return Err(format!("not found: {}", path.display()));
    }
    let path = dunce_like(&path);
    std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// explorer 는 `\\?\` 접두사와 `/` 구분자를 이해하지 못한다.
fn dunce_like(p: &std::path::Path) -> String {
    let s = p.display().to_string().replace('/', "\\");
    s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legal_docs_allowlist_only() {
        assert_eq!(lookup("eula").unwrap().0, "EULA.md");
        assert_eq!(lookup("notices").unwrap().0, "THIRD-PARTY-NOTICES.txt");
        assert!(lookup("../store.json").is_err());
        assert!(lookup("").is_err());
    }

    #[test]
    fn legal_docs_exist_in_repo() {
        // 번들 리소스의 원본이 저장소에 있어야 설치 파일·정보 화면이 비지 않는다.
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        for (_, _, src) in DOCS {
            let text = std::fs::read_to_string(root.join(src)).unwrap_or_default();
            assert!(text.len() > 200, "{src}");
        }
    }

    #[test]
    fn explorer_path_has_no_verbatim_prefix() {
        let p = std::path::Path::new(r"\\?\C:\App/legal/EULA.md");
        assert_eq!(dunce_like(p), r"C:\App\legal\EULA.md");
    }
}
