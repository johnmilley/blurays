//! LAN scan server: lets an iPhone feed barcodes to the desktop app.
//!
//! iOS Safari can't do barcode lookups (CORS) and its camera decoding is
//! unreliable, but the built-in Shortcuts app has a native barcode scanner
//! and can GET any LAN URL. So the desktop listens on a port; a one-time
//! Shortcut does scan → GET /scan?code=…&token=… → we look the title up
//! (no CORS on this side), insert into SQLite, tell the UI, and answer in
//! plain text for the Shortcut to show as a notification.

use std::net::UdpSocket;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection};
use tauri::{AppHandle, Emitter};

use crate::{db, lookup};

pub const PORT: u16 = 7788;

/// Random hex token, created once and kept in settings. Guards the endpoint
/// so only devices that saw the setup panel can write to the shelf.
pub fn ensure_token(conn: &Connection) -> rusqlite::Result<String> {
    if let Some(token) = db::get_setting(conn, "scan_token")? {
        return Ok(token);
    }
    let token: String =
        conn.query_row("SELECT lower(hex(randomblob(8)))", [], |row| row.get(0))?;
    db::set_setting(conn, "scan_token", &token)?;
    Ok(token)
}

/// mDNS name (`<hostname>.local`) — avahi publishes it on Linux desktops
/// and iOS resolves it natively. Preferred over the raw LAN IP in the
/// Shortcut URL: DHCP can hand the desktop a new address any day and the
/// URL baked into the phone Shortcut doesn't follow it; the .local name
/// does.
pub fn mdns_host() -> Option<String> {
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").ok()?;
    let short = name.trim().split('.').next()?;
    (!short.is_empty()).then(|| format!("{short}.local"))
}

/// Tailscale MagicDNS name + tailnet IP for this device, if the `tailscale`
/// CLI is installed and logged into a tailnet. Preferred over mDNS/LAN IP
/// when available: a tailnet address resolves and routes from the phone
/// over the internet, so it survives both DHCP renewals on the desktop and
/// the phone being on a different wifi network (or cell data) entirely —
/// mDNS and the raw LAN IP both require phone and desktop on the same
/// local segment, which is exactly the case that's been unreliable.
pub fn tailscale_addr() -> Option<(String, String)> {
    let output = std::process::Command::new("tailscale")
        .args(["status", "--json"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let me = &data["Self"];
    let host = me["DNSName"].as_str()?.trim_end_matches('.').to_string();
    let ip = me["TailscaleIPs"].as_array()?.iter().find_map(|v| v.as_str())?.to_string();
    Some((host, ip))
}

/// Best-effort LAN IP: a UDP "connect" (no packets sent) makes the OS pick
/// the outbound interface. Falls back to localhost if there's no network.
pub fn lan_ip() -> String {
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("192.168.255.255:80")?;
            Ok(s.local_addr()?.ip().to_string())
        })
        .unwrap_or_else(|_| "127.0.0.1".into())
}

pub fn spawn(
    app: AppHandle,
    conn: Arc<Mutex<Connection>>,
    token: String,
    covers_dir: std::path::PathBuf,
) {
    std::thread::spawn(move || {
        let server = match tiny_http::Server::http(("0.0.0.0", PORT)) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("shelf: scan server failed to bind port {PORT}: {e}");
                return;
            }
        };
        // One thread per request: a slow upcitemdb lookup (the trial API is
        // not fast, and rate-limits) must not block the accept loop, or a
        // second scan fired while the first is still resolving queues up
        // behind it and the Shortcut sits there until it times out.
        for request in server.incoming_requests() {
            let app = app.clone();
            let conn = conn.clone();
            let token = token.clone();
            let covers_dir = covers_dir.clone();
            std::thread::spawn(move || {
                // the webview loads locally cached box art from here
                // (http://127.0.0.1:7788/covers/<file>) — binary response,
                // so it's answered before the plain-text scan handling
                let url = request.url().to_string();
                if let Some(name) = url.strip_prefix("/covers/") {
                    let _ = respond_cover(request, &covers_dir, name);
                    return;
                }
                // grid/list art: a ~400px copy of the same cover, made on
                // first request if the startup backfill hasn't got to it
                // (see thumbs.rs). A cover that won't decode 404s here, and
                // the webview falls back to the full-size file.
                if let Some(name) = url.strip_prefix("/thumbs/") {
                    let name = name.split('?').next().unwrap_or("");
                    let thumb = safe_name(name)
                        .then(|| crate::thumbs::ensure(&covers_dir, name).ok())
                        .flatten();
                    let _ = match thumb {
                        Some(t) => respond_cover(request, &crate::thumbs::dir(&covers_dir), &t),
                        None => request
                            .respond(tiny_http::Response::from_string("not found").with_status_code(404)),
                    };
                    return;
                }
                let reply = handle(&app, &conn, &token, &url);
                let (status, body) = match reply {
                    Ok(body) => (200, body),
                    Err((status, body)) => (status, body),
                };
                let response = tiny_http::Response::from_string(body)
                    .with_status_code(status)
                    .with_header(
                        tiny_http::Header::from_bytes("Content-Type", "text/plain; charset=utf-8")
                            .unwrap(),
                    );
                let _ = request.respond(response);
            });
        }
    });
}

/// Plain filenames only — no separators, no traversal.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
        && !name.contains("..")
        && !name.starts_with('.')
}

fn respond_cover(
    request: tiny_http::Request,
    covers_dir: &std::path::Path,
    name: &str,
) -> Result<(), std::io::Error> {
    let name = name.split('?').next().unwrap_or("");
    let bytes = safe_name(name).then(|| std::fs::read(covers_dir.join(name)).ok()).flatten();
    match bytes {
        Some(bytes) => {
            let mime = match name.rsplit('.').next() {
                Some("png") => "image/png",
                Some("webp") => "image/webp",
                Some("gif") => "image/gif",
                _ => "image/jpeg",
            };
            request.respond(
                tiny_http::Response::from_data(bytes)
                    .with_header(tiny_http::Header::from_bytes("Content-Type", mime).unwrap())
                    .with_header(
                        // filenames are content-addressed (hash of the URL),
                        // so a cached copy never goes stale
                        tiny_http::Header::from_bytes("Cache-Control", "max-age=31536000").unwrap(),
                    ),
            )
        }
        None => request.respond(tiny_http::Response::from_string("not found").with_status_code(404)),
    }
}

fn handle(
    app: &AppHandle,
    conn: &Arc<Mutex<Connection>>,
    token: &str,
    url: &str,
) -> Result<String, (u16, String)> {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    if path == "/" {
        return Ok("shelf is listening. scan endpoint: /scan?code=BARCODE&token=TOKEN".into());
    }
    if path != "/scan" {
        return Err((404, "not found".into()));
    }

    let mut code = None;
    let mut got_token = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("code", v)) => code = Some(v.trim().to_string()),
            Some(("token", v)) => got_token = Some(v.to_string()),
            _ => {}
        }
    }
    if got_token.as_deref() != Some(token) {
        return Err((403, "bad token — re-check the URL in your shortcut".into()));
    }
    let code = code.filter(|c| !c.is_empty()).ok_or((
        400,
        "no barcode — the shortcut should send ?code=<scanned barcode>".into(),
    ))?;
    if !code.chars().all(|c| c.is_ascii_digit()) || code.len() < 8 || code.len() > 14 {
        return Err((400, format!("'{code}' doesn't look like a UPC/EAN barcode")));
    }
    // Keep the code exactly as it was scanned — leading zeros matter to the
    // lookup services (most US disc UPCs start with 0, and iOS often reports
    // them as EAN-13 with one more in front). Ownership checks strip zeros
    // on both sides instead (find_by_barcode here, normalizeBarcode in JS),
    // so the UPC-A and EAN-13 forms of one barcode still compare equal.

    // already on the shelf?
    let owned = find_by_barcode(conn, &code).map_err(internal)?;
    if let Some(m) = &owned {
        if !m.title.starts_with("unknown (") {
            let year = m.year.map(|y| format!(" ({y})")).unwrap_or_default();
            return Ok(format!("you already have: {}{} [{}]", m.title, year, m.format));
        }
        // an "unknown (…)" placeholder from an earlier failed lookup:
        // rescanning is the retry — fall through and try to identify it.
    }

    // look the title up (may fail — still add a placeholder so a batch
    // scanning session never silently drops a disc)
    let upcmdb_key = {
        let locked = conn.lock().unwrap();
        db::get_setting(&locked, "upcmdb_key").map_err(internal)?
    };
    let looked_up = lookup::lookup_upc(&code, upcmdb_key.as_deref()).ok();

    if let Some(mut m) = owned {
        let Some(result) = looked_up else {
            return Ok(format!(
                "still can't identify: {} — fix the title on the desktop",
                m.title
            ));
        };
        m.title = clean_title(&result.title);
        m.year = result.year;
        m.format = result.format.unwrap_or_else(|| {
            guess_format(&result.title).unwrap_or("Blu-ray").to_string()
        });
        if m.poster.is_none() {
            m.poster = result.images.first().cloned();
        }
        m.barcode = Some(code);
        {
            let conn = conn.lock().unwrap();
            db::update(&conn, &m).map_err(internal)?;
        }
        let _ = app.emit("phone-scan", &m);
        return Ok(format!("identified: {} [{}]", m.title, m.format));
    }

    let (title, year, format, poster, note) = match looked_up {
        Some(result) => {
            let format = result.format.unwrap_or_else(|| {
                guess_format(&result.title).unwrap_or("Blu-ray").to_string()
            });
            let poster = result.images.first().cloned();
            (clean_title(&result.title), result.year, format, poster, None)
        }
        None => (
            format!("unknown ({code})"),
            None,
            "Blu-ray".to_string(),
            None,
            Some(" — couldn't identify, fix the title on the desktop"),
        ),
    };

    let movie = {
        let conn = conn.lock().unwrap();
        let added_at: String = conn
            .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))
            .map_err(internal)?;
        db::add(
            &conn,
            db::Movie {
                id: None,
                title,
                year,
                format,
                barcode: Some(code),
                poster,
                director: None,
                runtime: None,
                genres: None,
                overview: None,
                cast: None,
                writer: None,
                composer: None,
                cinematographer: None,
                studio: None,
                notes: String::new(),
                last_watched: None,
                watches: Vec::new(),
                rounded: false,
                cover: None,
                added_at,
            },
        )
        .map_err(internal)?
    };

    let _ = app.emit("phone-scan", &movie);
    Ok(format!(
        "added: {} [{}]{}",
        movie.title,
        movie.format,
        note.unwrap_or("")
    ))
}

fn find_by_barcode(
    conn: &Arc<Mutex<Connection>>,
    code: &str,
) -> rusqlite::Result<Option<db::Movie>> {
    let normalized = code.trim_start_matches('0');
    let conn = conn.lock().unwrap();
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM movies WHERE ltrim(barcode, '0') = ?1 LIMIT 1",
        db::COLUMNS
    ))?;
    let mut rows = stmt.query_map(params![normalized], db::from_row)?;
    rows.next().transpose()
}

fn internal<E: std::fmt::Display>(e: E) -> (u16, String) {
    (500, format!("shelf error: {e}"))
}

// Rust twins of guessFormat/cleanTitle in ui/js/lookup.js — keep in step.

fn guess_format(text: &str) -> Option<&'static str> {
    let t = text.to_lowercase();
    // most-specific first: combo packs read "4K Ultra HD + Blu-ray + DVD"
    if t.contains("4k") || t.contains("uhd") || t.contains("ultra hd") {
        Some("4K")
    } else if t.contains("blu-ray") || t.contains("bluray") || t.contains("blu ray") {
        Some("Blu-ray")
    } else if t.contains("dvd") {
        Some("DVD")
    } else {
        // says nothing about format — the call sites default to Blu-ray
        None
    }
}

fn clean_title(text: &str) -> String {
    // strip bracketed junk
    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    for ch in text.chars() {
        match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    // strip format/packaging noise words
    const NOISE: &[&str] = &[
        "4k", "uhd", "ultra hd", "blu-ray", "bluray", "blu ray", "dvd", "digital",
        "steelbook", "widescreen", "full screen", "special edition",
        "collector's edition", "collectors edition", "anniversary edition",
        "combo pack", "region free", "new", "sealed",
    ];
    let cleaned = out
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut lower = cleaned.to_lowercase();
    let mut result = cleaned.clone();
    for word in NOISE {
        while let Some(pos) = lower.find(word) {
            // only strip whole words
            let end = pos + word.len();
            let before_ok = pos == 0 || !lower.as_bytes()[pos - 1].is_ascii_alphanumeric();
            let after_ok =
                end == lower.len() || !lower.as_bytes()[end].is_ascii_alphanumeric();
            if before_ok && after_ok {
                result.replace_range(pos..end, &" ".repeat(word.len()));
                lower.replace_range(pos..end, &" ".repeat(word.len()));
            } else {
                break;
            }
        }
    }
    result
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c: char| "+/|·-".contains(c) || c.is_whitespace())
        .to_string()
}
