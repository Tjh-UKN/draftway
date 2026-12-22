use crate::store::{error, Result};
use rusqlite::{params, Connection};

// A business-only archive preserves the existing workspace and its saved tool data.
pub(super) fn retain_for_legacy_restore(current: &Connection, staged: &Connection) -> Result<()> {
    let mut stmt = current
        .prepare("SELECT key,value FROM metadata WHERE key GLOB 'builtin-tool-v1/*'")
        .map_err(error)?;
    let mut rows = stmt.query([]).map_err(error)?;
    while let Some(row) = rows.next().map_err(error)? {
        let key: String = row.get(0).map_err(error)?;
        let value: String = row.get(1).map_err(error)?;
        staged
            .execute(
                "INSERT OR IGNORE INTO metadata(key,value) VALUES(?1,?2)",
                params![key, value],
            )
            .map_err(error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup, store::Store};
    use serde_json::json;

    const HEAD_KEY: &str = "builtin-tool-v1/rsi/head/study";
    const DATA_KEY: &str = "builtin-tool-v1/rsi/data/study";
    const HEAD: &str = r#"{"revision":1,"dueAt":91}"#;
    const DATA: &str = r#"{"drafts":{"example":{"pick":3}}}"#;

    fn fixture() -> Store {
        Store::open(
            std::env::temp_dir().join(format!("draftway-tool-backup-{}", uuid::Uuid::new_v4())),
        )
        .unwrap()
    }

    fn write_tool_metadata(store: &Store, head: &str, data: &str) {
        let db = store.db.lock().unwrap();
        for (key, value) in [(HEAD_KEY, head), (DATA_KEY, data)] {
            db.execute(
                "INSERT OR REPLACE INTO metadata(key,value) VALUES(?1,?2)",
                params![key, value],
            )
            .unwrap();
        }
    }

    fn assert_original_tool_metadata(store: &Store) {
        let db = store.db.lock().unwrap();
        for (key, expected) in [(HEAD_KEY, HEAD), (DATA_KEY, DATA)] {
            let value: String = db
                .query_row("SELECT value FROM metadata WHERE key=?1", [key], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(value, expected);
        }
    }

    #[test]
    fn legacy_business_backup_preserves_existing_tool_metadata() {
        let source = fixture();
        let legacy = backup::create(&source, "old").unwrap();
        let dest = fixture();
        write_tool_metadata(&dest, HEAD, DATA);
        backup::restore(
            &dest,
            &backup::resolve_backup(&source, &legacy.name).unwrap(),
        )
        .unwrap();

        assert_original_tool_metadata(&dest);
    }

    #[test]
    fn complete_workspace_backup_restores_tool_metadata() {
        let store = fixture();
        crate::workspace_state::save(
            &store,
            &json!({
                "version":2,"activeId":"study","spaces":[
                    {"id":"study","name":"学习","nodes":[{"id":"root"}],"dock":{}}
                ],"sessions":[],"runs":[],"artifacts":[],"notices":[]
            }),
        )
        .unwrap();
        write_tool_metadata(&store, HEAD, DATA);
        let snapshot = backup::create(&store, "tool-test").unwrap();
        write_tool_metadata(&store, r#"{"revision":2,"dueAt":null}"#, "{}");
        backup::restore(
            &store,
            &backup::resolve_backup(&store, &snapshot.name).unwrap(),
        )
        .unwrap();

        assert_original_tool_metadata(&store);
    }
}
