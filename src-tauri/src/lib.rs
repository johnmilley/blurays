mod db;
mod lookup;
mod publish;
mod server;
mod thumbs;

use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};
use tauri::Manager;

struct Db(Arc<Mutex<Connection>>);

/// App-data directory holding locally cached cover images (see
/// `cache_cover`); served to the webview by the scan server and copied
/// into the repo's ui/covers/ on publish.
struct Covers(std::path::PathBuf);

// Every command is async + spawn_blocking: sync Tauri commands run on the
// main thread, and the DB mutex is shared with the scan-server threads —
// a batch of phone scans mid-write would otherwise stall the UI while it
// waits for the lock (and publish would freeze it for a whole git push).

/// Run `f` against the shared connection on a blocking-work thread.
async fn with_db<T, F>(state: tauri::State<'_, Db>, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
{
    let db = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || f(&db.lock().unwrap()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_movies(state: tauri::State<'_, Db>) -> Result<Vec<db::Movie>, String> {
    with_db(state, |conn| db::list(conn).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn add_movie(state: tauri::State<'_, Db>, movie: db::Movie) -> Result<db::Movie, String> {
    with_db(state, move |conn| db::add(conn, movie).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn update_movie(state: tauri::State<'_, Db>, movie: db::Movie) -> Result<(), String> {
    with_db(state, move |conn| db::update(conn, &movie).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn delete_movie(state: tauri::State<'_, Db>, id: i64) -> Result<(), String> {
    with_db(state, move |conn| db::delete(conn, id).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn get_setting(state: tauri::State<'_, Db>, key: String) -> Result<Option<String>, String> {
    with_db(state, move |conn| db::get_setting(conn, &key).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn set_setting(state: tauri::State<'_, Db>, key: String, value: String) -> Result<(), String> {
    with_db(state, move |conn| {
        db::set_setting(conn, &key, &value).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn lookup_barcode(
    code: String,
    upcmdb_key: Option<String>,
) -> Result<lookup::LookupResult, String> {
    tauri::async_runtime::spawn_blocking(move || lookup::lookup_upc(&code, upcmdb_key.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// A picture pasted into a watch note, sent as the raw request body. Saved
/// beside the cached covers as `note-<FNV-1a of the bytes>.<ext>` (so the
/// scan server's /covers/ and /thumbs/ routes serve it, and pasting the
/// same image twice is one file); returns the filename. The extension
/// comes from sniffing the bytes, never from the clipboard's say-so.
#[tauri::command]
async fn save_note_image(
    covers: tauri::State<'_, Covers>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw image bytes".into());
    };
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("that picture is over 25 MB".into());
    }
    let bytes = bytes.clone();
    let dir = covers.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ext = match image::guess_format(&bytes) {
            Ok(image::ImageFormat::Png) => "png",
            Ok(image::ImageFormat::Jpeg) => "jpg",
            Ok(image::ImageFormat::WebP) => "webp",
            Ok(image::ImageFormat::Gif) => "gif",
            _ => return Err("not a picture shelf can show (png, jpeg, webp, gif)".to_string()),
        };
        let mut hash: u64 = 0xcbf29ce484222325;
        for b in &bytes {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        let name = format!("note-{hash:016x}.{ext}");
        let path = dir.join(&name);
        if !path.is_file() {
            std::fs::write(&path, &bytes).map_err(|e| format!("couldn't save the picture: {e}"))?;
        }
        if let Err(e) = thumbs::ensure(&dir, &name) {
            eprintln!("shelf: {e}");
        }
        Ok(name)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Download the movie's poster into the local cover cache (idempotent —
/// the filename is a hash of the URL, so an already-cached poster is a
/// file-exists check). Updates the movie's `cover` column and returns the
/// filename, or None when the movie has no poster URL.
#[tauri::command]
async fn cache_cover(
    state: tauri::State<'_, Db>,
    covers: tauri::State<'_, Covers>,
    id: i64,
) -> Result<Option<String>, String> {
    let db = state.0.clone();
    let dir = covers.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // snapshot under the lock, download without it — a slow image host
        // must not block scans or the UI
        let (poster, old_cover): (Option<String>, Option<String>) = {
            let conn = db.lock().unwrap();
            conn.query_row(
                "SELECT poster, cover FROM movies WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|e| e.to_string())?
        };

        let Some(url) = poster.filter(|u| u.starts_with("http")) else {
            if old_cover.is_some() {
                let conn = db.lock().unwrap();
                conn.execute("UPDATE movies SET cover = NULL WHERE id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
            }
            return Ok(None);
        };

        let name = lookup::cover_filename(&url);
        let path = dir.join(&name);
        if !path.is_file() {
            let bytes = lookup::download_image(&url)?;
            std::fs::write(&path, bytes).map_err(|e| format!("couldn't write cover: {e}"))?;
        }
        // the grid paints the thumbnail, so have it ready before the UI asks
        if let Err(e) = thumbs::ensure(&dir, &name) {
            eprintln!("shelf: {e}");
        }
        if old_cover.as_deref() != Some(name.as_str()) {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE movies SET cover = ?1 WHERE id = ?2",
                params![name, id],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(Some(name))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Everything the "phone scanning" setup panel needs to show the user.
#[tauri::command]
async fn scan_server_info(state: tauri::State<'_, Db>) -> Result<serde_json::Value, String> {
    with_db(state, |conn| {
        let token = server::ensure_token(conn).map_err(|e| e.to_string())?;
        let (tailscale_host, tailscale_ip) = match server::tailscale_addr() {
            Some((h, i)) => (Some(h), Some(i)),
            None => (None, None),
        };
        Ok(serde_json::json!({
            "ip": server::lan_ip(),
            "host": server::mdns_host(),
            "tailscaleHost": tailscale_host,
            "tailscaleIp": tailscale_ip,
            "port": server::PORT,
            "token": token,
        }))
    })
    .await
}

#[tauri::command]
async fn publish_to_repo(
    state: tauri::State<'_, Db>,
    covers: tauri::State<'_, Covers>,
) -> Result<String, String> {
    let db = state.0.clone();
    let covers_dir = covers.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // hold the lock only long enough to snapshot — the git push that
        // follows can take seconds and must not block phone scans
        let (movies, repo_path) = {
            let conn = db.lock().unwrap();
            let repo_path = db::get_setting(&conn, "repo_path")
                .map_err(|e| e.to_string())?
                .ok_or("no repo folder set — use \"set repo folder\" first")?;
            let movies = db::list(&conn).map_err(|e| e.to_string())?;
            (movies, repo_path)
        };
        publish::publish(&movies, &repo_path, &covers_dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&path, contents).map_err(|e| format!("couldn't write {path}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open a web page in the system browser (context menu → "open imdb").
/// http(s) only — this hands the string to xdg-open.
#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http(s) urls can be opened".into());
    }
    std::process::Command::new("xdg-open")
        .arg(&url)
        .spawn()
        .map_err(|e| format!("couldn't open browser: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn read_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::read_to_string(&path).map_err(|e| format!("couldn't read {path}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let conn = Connection::open(dir.join("shelf.db"))?;
            db::init(&conn)?;
            let token = server::ensure_token(&conn)?;
            let covers_dir = dir.join("covers");
            std::fs::create_dir_all(&covers_dir)?;
            let conn = Arc::new(Mutex::new(conn));
            server::spawn(app.handle().clone(), conn.clone(), token, covers_dir.clone());
            app.manage(Db(conn));
            thumbs::backfill(covers_dir.clone());
            app.manage(Covers(covers_dir));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_movies,
            save_note_image,
            add_movie,
            update_movie,
            delete_movie,
            get_setting,
            set_setting,
            lookup_barcode,
            cache_cover,
            scan_server_info,
            publish_to_repo,
            write_file,
            read_file,
            open_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running shelf");
}
