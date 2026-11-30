//! 보존 정책 — 스냅샷 보존 개수와 휴지통 보관 일수의 단일 정의.
//!
//! Rust(스냅샷 보존 정리)와 JS(휴지통 30일 정리·표시, retention_policy 커맨드로 읽음)가
//! 같은 값을 쓴다. license 노드가 Free/Pro 값으로 연결할 자리이며, 여기서는 게이팅하지
//! 않는다 — current()가 지금은 상수를 그대로 돌려준다.

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Retention {
    /// snapshots/에 남기는 최신 스냅샷 수
    pub snapshot_keep: usize,
    /// 휴지통 항목을 보관하는 일수 — 지나면 로드 시 영구 삭제
    pub trash_days: u32,
}

pub(crate) const RETENTION: Retention = Retention {
    snapshot_keep: 14,
    trash_days: 30,
};

/// 지금 적용할 정책.
pub(crate) fn current() -> Retention {
    RETENTION
}

#[tauri::command]
pub fn retention_policy() -> Retention {
    current()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_defaults_and_wire_format() {
        assert_eq!(current().snapshot_keep, 14);
        assert_eq!(current().trash_days, 30);
        // JS(store.js)가 읽는 키 이름 — camelCase
        let v = serde_json::to_value(current()).unwrap();
        assert_eq!(v["snapshotKeep"], 14);
        assert_eq!(v["trashDays"], 30);
    }
}
