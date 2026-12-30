use crate::AppData;
use entity::{im_contact, im_message, im_room, im_room_member};
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, TransactionTrait};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;
use tracing::{info, warn};

const BACKUP_FORMAT: &str = "tjg-local-chat-backup";
const BACKUP_VERSION: u32 = 1;
const MAX_BACKUP_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalBackupFile {
    format: String,
    version: u32,
    exported_at: i64,
    uid: String,
    tables: BackupTables,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BackupTables {
    messages: Vec<Value>,
    rooms: Vec<Value>,
    contacts: Vec<Value>,
    room_members: Vec<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub messages: usize,
    pub rooms: usize,
    pub contacts: usize,
    pub room_members: usize,
    pub file_path: String,
}

fn insert_login_uid(mut value: Value, uid: &str) -> Result<Value, String> {
    let obj = value
        .as_object_mut()
        .ok_or_else(|| "Invalid backup record format".to_string())?;
    obj.insert("loginUid".to_string(), Value::String(uid.to_string()));
    Ok(value)
}

fn serialize_records<T: Serialize>(records: Vec<T>, uid: &str) -> Result<Vec<Value>, String> {
    records
        .into_iter()
        .map(|record| {
            let value = serde_json::to_value(record)
                .map_err(|e| format!("Failed to serialize backup data: {e}"))?;
            insert_login_uid(value, uid)
        })
        .collect()
}

fn parse_records<T: for<'de> Deserialize<'de>>(
    records: Vec<Value>,
    uid: &str,
    set_uid: impl Fn(&mut T, String),
) -> Result<Vec<T>, String> {
    records
        .into_iter()
        .map(|value| {
            let mut model: T =
                serde_json::from_value(value).map_err(|e| format!("Invalid backup record: {e}"))?;
            set_uid(&mut model, uid.to_string());
            Ok(model)
        })
        .collect()
}

async fn active_uid(state: &State<'_, AppData>) -> String {
    let user_info = state.user_info.lock().await;
    user_info.uid.clone()
}

/// 导出当前账号的本地聊天数据（消息、会话、联系人、群成员）为 JSON 备份文件。
/// 不包含凭据、token、设备密钥等敏感配置。
#[tauri::command]
pub async fn export_local_chat_backup(
    dest_path: String,
    state: State<'_, AppData>,
) -> Result<BackupSummary, String> {
    let uid = active_uid(&state).await;
    if uid.trim().is_empty() {
        return Err("Not logged in; cannot export local chat data".to_string());
    }
    let dest = Path::new(&dest_path);
    if dest.as_os_str().is_empty() {
        return Err("Export path must not be empty".to_string());
    }
    if let Some(parent) = dest.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create export directory: {e}"))?;
    }

    let db = state.db_conn.read().await.clone();

    let messages = im_message::Entity::find()
        .filter(im_message::Column::LoginUid.eq(&uid))
        .all(&db)
        .await
        .map_err(|e| format!("Failed to read messages: {e}"))?;
    let rooms = im_room::Entity::find()
        .filter(im_room::Column::LoginUid.eq(&uid))
        .all(&db)
        .await
        .map_err(|e| format!("Failed to read rooms: {e}"))?;
    let contacts = im_contact::Entity::find()
        .filter(im_contact::Column::LoginUid.eq(&uid))
        .all(&db)
        .await
        .map_err(|e| format!("Failed to read contacts: {e}"))?;
    let room_members = im_room_member::Entity::find()
        .filter(im_room_member::Column::LoginUid.eq(&uid))
        .all(&db)
        .await
        .map_err(|e| format!("Failed to read room members: {e}"))?;

    let summary = BackupSummary {
        messages: messages.len(),
        rooms: rooms.len(),
        contacts: contacts.len(),
        room_members: room_members.len(),
        file_path: dest_path.clone(),
    };

    let backup = LocalBackupFile {
        format: BACKUP_FORMAT.to_string(),
        version: BACKUP_VERSION,
        exported_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or_default(),
        uid: uid.clone(),
        tables: BackupTables {
            messages: serialize_records(messages, &uid)?,
            rooms: serialize_records(rooms, &uid)?,
            contacts: serialize_records(contacts, &uid)?,
            room_members: serialize_records(room_members, &uid)?,
        },
    };

    let data = serde_json::to_vec_pretty(&backup)
        .map_err(|e| format!("Failed to generate backup data: {e}"))?;
    std::fs::write(dest, data).map_err(|e| format!("Failed to write backup file: {e}"))?;

    info!("Local chat backup exported: {} messages", summary.messages);
    Ok(summary)
}

/// 从 JSON 备份恢复当前账号的本地聊天数据（覆盖当前账号的聊天数据）。
#[tauri::command]
pub async fn import_local_chat_backup(
    source_path: String,
    state: State<'_, AppData>,
) -> Result<BackupSummary, String> {
    let uid = active_uid(&state).await;
    if uid.trim().is_empty() {
        return Err("Not logged in; cannot import local chat data".to_string());
    }
    let source = Path::new(&source_path);
    let metadata =
        std::fs::metadata(source).map_err(|e| format!("Failed to read backup file: {e}"))?;
    if metadata.len() > MAX_BACKUP_BYTES {
        return Err("Backup file exceeds the 200MB limit".to_string());
    }
    let bytes = std::fs::read(source).map_err(|e| format!("Failed to read backup file: {e}"))?;
    let backup: LocalBackupFile =
        serde_json::from_slice(&bytes).map_err(|e| format!("Invalid backup file format: {e}"))?;
    if backup.format != BACKUP_FORMAT || backup.version != BACKUP_VERSION {
        return Err("Unsupported backup format or version".to_string());
    }

    let messages = parse_records::<im_message::Model>(backup.tables.messages, &uid, |m, u| {
        m.login_uid = u;
    })?;
    let rooms = parse_records::<im_room::Model>(backup.tables.rooms, &uid, |m, u| {
        m.login_uid = u;
    })?;
    let contacts = parse_records::<im_contact::Model>(backup.tables.contacts, &uid, |m, u| {
        m.login_uid = u;
    })?;
    let room_members =
        parse_records::<im_room_member::Model>(backup.tables.room_members, &uid, |m, u| {
            m.login_uid = u;
        })?;

    let summary = BackupSummary {
        messages: messages.len(),
        rooms: rooms.len(),
        contacts: contacts.len(),
        room_members: room_members.len(),
        file_path: source_path.clone(),
    };

    let db = state.db_conn.read().await.clone();
    let txn = db
        .begin()
        .await
        .map_err(|e| format!("Failed to start restore transaction: {e}"))?;

    im_message::Entity::delete_many()
        .filter(im_message::Column::LoginUid.eq(&uid))
        .exec(&txn)
        .await
        .map_err(|e| format!("Failed to clear existing messages: {e}"))?;
    im_room::Entity::delete_many()
        .filter(im_room::Column::LoginUid.eq(&uid))
        .exec(&txn)
        .await
        .map_err(|e| format!("Failed to clear existing rooms: {e}"))?;
    im_contact::Entity::delete_many()
        .filter(im_contact::Column::LoginUid.eq(&uid))
        .exec(&txn)
        .await
        .map_err(|e| format!("Failed to clear existing contacts: {e}"))?;
    im_room_member::Entity::delete_many()
        .filter(im_room_member::Column::LoginUid.eq(&uid))
        .exec(&txn)
        .await
        .map_err(|e| format!("Failed to clear existing room members: {e}"))?;

    for model in messages {
        im_message::Entity::insert(im_message::ActiveModel::from(model))
            .exec(&txn)
            .await
            .map_err(|e| format!("Failed to restore messages: {e}"))?;
    }
    for model in rooms {
        im_room::Entity::insert(im_room::ActiveModel::from(model))
            .exec(&txn)
            .await
            .map_err(|e| format!("Failed to restore rooms: {e}"))?;
    }
    for model in contacts {
        im_contact::Entity::insert(im_contact::ActiveModel::from(model))
            .exec(&txn)
            .await
            .map_err(|e| format!("Failed to restore contacts: {e}"))?;
    }
    for model in room_members {
        im_room_member::Entity::insert(im_room_member::ActiveModel::from(model))
            .exec(&txn)
            .await
            .map_err(|e| format!("Failed to restore room members: {e}"))?;
    }

    if let Err(e) = txn.commit().await {
        warn!("Local chat backup import commit failed: {}", e);
        return Err(format!("Failed to commit restore transaction: {e}"));
    }

    info!("Local chat backup imported: {} messages", summary.messages);
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_orm::{ActiveModelTrait, ConnectionTrait, Database, Set};

    async fn setup_db() -> sea_orm::DatabaseConnection {
        let conn = Database::connect("sqlite::memory:").await.unwrap();
        for sql in [
            "CREATE TABLE im_room (id TEXT NOT NULL, room_id TEXT NOT NULL, group_id TEXT, room_name TEXT NOT NULL, avatar TEXT, login_uid TEXT NOT NULL, remark TEXT, PRIMARY KEY (id, login_uid))",
            "CREATE TABLE im_contact (id TEXT NOT NULL, detail_id TEXT NOT NULL, room_id TEXT NOT NULL, type INTEGER, hot_flag INTEGER, top BOOLEAN, account TEXT, operate INTEGER, remark TEXT, my_name TEXT, mute_notification INTEGER, active_time INTEGER, shield BOOLEAN, avatar TEXT, name TEXT, text TEXT, unread_count INTEGER, create_time INTEGER, update_time INTEGER, login_uid TEXT NOT NULL, PRIMARY KEY (id, login_uid))",
            "CREATE TABLE im_room_member (id TEXT NOT NULL, room_id TEXT, uid TEXT, account TEXT, my_name TEXT, active_status INTEGER, group_role INTEGER, loc_place TEXT, last_opt_time INTEGER NOT NULL, create_time INTEGER, name TEXT NOT NULL, avatar TEXT, user_state_id TEXT, login_uid TEXT NOT NULL, PRIMARY KEY (id, login_uid))",
            "CREATE TABLE im_message (id TEXT NOT NULL, uid TEXT NOT NULL, nickname TEXT, room_id TEXT NOT NULL, send_time INTEGER, message_type INTEGER, body TEXT, message_marks TEXT, create_time INTEGER, update_time INTEGER, login_uid TEXT NOT NULL, send_status TEXT NOT NULL DEFAULT 'pending', time_block INTEGER, PRIMARY KEY (id, login_uid))",
        ] {
            conn.execute_unprepared(sql).await.unwrap();
        }
        conn
    }

    #[test]
    fn backup_roundtrip_serializes_and_restores_models() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            let db = setup_db().await;
            let message = im_message::ActiveModel {
                id: Set("m1".to_string()),
                uid: Set("@u:test".to_string()),
                nickname: Set(Some("Alice".to_string())),
                room_id: Set("!r:test".to_string()),
                send_time: Set(Some(1700000000000)),
                message_type: Set(Some(1)),
                body: Set(Some("{\"msgtype\":\"m.text\",\"body\":\"hi\"}".to_string())),
                message_marks: Set(None),
                create_time: Set(Some(1700000000000)),
                update_time: Set(None),
                login_uid: Set("@u:test".to_string()),
                send_status: Set("success".to_string()),
                time_block: Set(Some(1700000000000)),
            };
            message.insert(&db).await.unwrap();

            let uid = "@u:test".to_string();
            let models = im_message::Entity::find()
                .filter(im_message::Column::LoginUid.eq(&uid))
                .all(&db)
                .await
                .unwrap();
            let values = serialize_records(models, &uid).unwrap();
            let parsed =
                parse_records::<im_message::Model>(values, &uid, |m, u| m.login_uid = u).unwrap();
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed[0].id, "m1");
            assert_eq!(parsed[0].login_uid, uid);
            assert_eq!(parsed[0].send_status, "success");
        });
    }
}
