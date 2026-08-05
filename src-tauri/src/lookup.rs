//! UPC lookup through Rust so the webview never fights CORS.
//!
//! Three sources, tried in order:
//!   - upcitemdb trial endpoint — keyless, ~100 requests/day, general
//!     product database (title text only, no year/format).
//!   - blu-ray.com's quicksearch — keyless. Every release lists its UPC/EAN
//!     in its tech specs, and quicksearch matches on that, so a raw
//!     barcode as the keyword often hits directly — same endpoint the
//!     frontend already uses for manual box-art search (ui/js/lookup.js),
//!     and it hands back a cover image and release date for free. Their
//!     blu-ray/4K and DVD catalogs are separate sections, searched in turn.
//!   - UPCMDB — purpose-built for physical movie media, needs a free API
//!     key (500 lookups/month) and returns format directly, but in
//!     practice has the thinnest coverage of the three, so it's the last
//!     resort rather than the first.
//! upcitemdb goes first since it needs no key and covers most common
//! titles. blu-ray.com is tried next (also keyless) before finally trying
//! UPCMDB if a key is configured — a hobby user who never signs up for one
//! still gets the first two.

use std::time::Duration;

use serde::Serialize;

#[derive(Serialize)]
pub struct LookupResult {
    pub title: String,
    pub year: Option<i32>,
    pub format: Option<String>,
    pub images: Vec<String>,
}

/// Cache filename for a poster URL: FNV-1a hash of the URL (deterministic
/// forever, unlike std's DefaultHasher) plus the URL's image extension.
/// Same URL → same file, so re-caching is a cheap no-op and a changed
/// poster URL naturally gets a fresh file.
pub fn cover_filename(url: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in url.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let ext = url
        .rsplit('.')
        .next()
        .and_then(|e| e.split(['?', '#']).next())
        .map(str::to_lowercase)
        .filter(|e| ["jpg", "jpeg", "png", "webp", "gif"].contains(&e.as_str()))
        .unwrap_or_else(|| "jpg".into());
    format!("{h:016x}.{ext}")
}

/// Download an image (capped at 20 MB so a misbehaving host can't fill
/// the disk).
pub fn download_image(url: &str) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let response = ureq::get(url)
        .timeout(Duration::from_secs(20))
        .call()
        .map_err(|e| format!("cover download failed: {e}"))?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(20 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cover download failed: {e}"))?;
    if bytes.is_empty() {
        return Err("cover download came back empty".into());
    }
    Ok(bytes)
}

fn validate_code(code: &str) -> Result<(), String> {
    if !code.chars().all(|c| c.is_ascii_digit()) || code.len() < 8 || code.len() > 14 {
        return Err("that doesn't look like a UPC/EAN barcode".into());
    }
    Ok(())
}

fn lookup_upcitemdb(code: &str) -> Result<LookupResult, String> {
    let url = format!("https://api.upcitemdb.com/prod/trial/lookup?upc={code}");
    let response = ureq::get(&url)
        .timeout(Duration::from_secs(10))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(429, _) => "upcitemdb rate limit hit".to_string(),
            other => format!("upcitemdb lookup failed: {other}"),
        })?;
    let data: serde_json::Value = response
        .into_json()
        .map_err(|e| format!("upcitemdb returned bad JSON: {e}"))?;
    let item = &data["items"][0];
    let title = item["title"]
        .as_str()
        .ok_or("upcitemdb has no match for this barcode")?
        .to_string();
    let images = item["images"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).take(4).collect())
        .unwrap_or_default();
    Ok(LookupResult { title, year: None, format: None, images })
}

/// One disc section of blu-ray.com's catalog. Each is a separate search
/// with its own release-URL shape and its own image directory (ids are not
/// shared — `covers/1667` and `dvdcovers/1667` are different films), and
/// the section is the format of last resort, since quicksearch titles
/// rarely mention one. Twin of BLURAY_SECTIONS in ui/js/lookup.js.
struct BluraySection {
    name: &'static str,
    format: &'static str,
    path: &'static str,
    covers: &'static str,
}

const BLURAY_SECTIONS: [BluraySection; 2] = [
    BluraySection { name: "bluraymovies", format: "Blu-ray", path: "/movies/", covers: "covers" },
    BluraySection { name: "dvdmovies", format: "DVD", path: "/dvd/", covers: "dvdcovers" },
];

/// Try blu-ray.com's quicksearch with the barcode itself as the keyword,
/// disc section by disc section — first hit wins.
fn lookup_bluray(code: &str) -> Result<LookupResult, String> {
    for section in &BLURAY_SECTIONS {
        if let Some(found) = bluray_section_search(code, section)? {
            return Ok(found);
        }
    }
    Err("blu-ray.com has no match for this barcode".into())
}

fn bluray_section_search(
    code: &str,
    section: &BluraySection,
) -> Result<Option<LookupResult>, String> {
    let response = ureq::post("https://www.blu-ray.com/search/quicksearch.php")
        .timeout(Duration::from_secs(10))
        .send_form(&[
            ("section", section.name),
            ("userid", "-1"),
            ("country", "all"),
            ("keyword", code),
        ])
        .map_err(|e| format!("blu-ray.com search failed: {e}"))?;
    let html = response
        .into_string()
        .map_err(|e| format!("blu-ray.com returned unreadable response: {e}"))?;

    // response is an autocomplete <li id="match0"> holding
    // "<span>release date</span><img flag>&nbsp;Title", plus a parallel
    // `var urls = new Array('.../movies/Slug/12345/', …)` — same shape
    // ui/js/lookup.js's searchBluray() already parses with regex.
    let Some(url) = extract_between(&html, "var urls = new Array(", ");")
        .and_then(|block| block.split('\'').nth(1))
    else {
        return Ok(None);
    };
    if !url.contains(section.path) {
        return Ok(None);
    }
    let id = url.trim_end_matches('/').rsplit('/').next().unwrap_or("");

    let li = extract_between(&html, "id=\"match0\"", "</li>").unwrap_or("");
    let (date, rest) = li.split_once("</span>").unwrap_or(("", li));
    let year = date.rsplit(|c: char| !c.is_ascii_digit()).find(|s| s.len() == 4);
    let title = strip_bluray_title(rest);
    if title.is_empty() {
        return Ok(None);
    }

    let format = guess_bluray_format(&title).unwrap_or_else(|| section.format.to_string());
    // `_front` is the full-size scan; `_large` is a 195px thumbnail
    let images = if id.is_empty() {
        Vec::new()
    } else {
        vec![format!(
            "https://images.static-bluray.com/movies/{}/{id}_front.jpg",
            section.covers
        )]
    };
    Ok(Some(LookupResult { title, year: year.and_then(|y| y.parse().ok()), format: Some(format), images }))
}

fn extract_between<'a>(text: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let after = text.split_once(start)?.1;
    Some(after.split_once(end)?.0)
}

/// Strip an autocomplete `<li>` entry (minus its leading date span) down
/// to plain title text. blu-ray.com's widget truncates long titles with
/// "&hellip;", often mid-parenthetical ("... (1080p Cor…") — drop a
/// trailing unclosed "(" rather than keep the truncation artifact.
fn strip_bluray_title(fragment: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in fragment.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&hellip;", "…")
        .replace("&amp;", "&")
        .replace("&#39;", "'")
        .replace("&#039;", "'");
    let trimmed = decoded.trim();
    match trimmed.rfind('(') {
        Some(pos) if !trimmed[pos..].contains(')') => trimmed[..pos].trim_end().to_string(),
        _ => trimmed.to_string(),
    }
}

fn guess_bluray_format(title: &str) -> Option<String> {
    let t = title.to_lowercase();
    if t.contains("4k") || t.contains("uhd") {
        Some("4K".to_string())
    } else if t.contains("blu-ray") || t.contains("bluray") {
        Some("Blu-ray".to_string())
    } else if t.contains("dvd") {
        Some("DVD".to_string())
    } else {
        None
    }
}

/// UPCMDB gives year/format/title already split out, unlike upcitemdb's
/// single free-text product title. Note: the API lives on its Cloud
/// Functions host, not upcmdb.com itself (that domain just serves the
/// marketing SPA and 200s with its HTML shell for any path).
fn lookup_upcmdb(code: &str, api_key: &str) -> Result<LookupResult, String> {
    let url = format!("https://us-central1-upcmdb-cbae5.cloudfunctions.net/api/v1/lookup/{code}");
    let response = ureq::get(&url)
        .set("x-api-key", api_key)
        .timeout(Duration::from_secs(10))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(404, _) => "upcmdb has no match for this barcode".to_string(),
            other => format!("upcmdb lookup failed: {other}"),
        })?;
    let data: serde_json::Value = response
        .into_json()
        .map_err(|e| format!("upcmdb returned bad JSON: {e}"))?;
    let title = data["title"]
        .as_str()
        .ok_or("upcmdb has no match for this barcode")?
        .to_string();
    let year = data["year"].as_str().and_then(|y| y.parse().ok());
    let format = data["format"].as_str().and_then(|f| {
        let f = f.to_lowercase();
        if f.contains("4k") || f.contains("uhd") {
            Some("4K".to_string())
        } else if f.contains("blu") {
            Some("Blu-ray".to_string())
        } else if f.contains("dvd") {
            Some("DVD".to_string())
        } else {
            None
        }
    });
    let images = data["productImageUrl"]
        .as_str()
        .map(|u| vec![u.to_string()])
        .unwrap_or_default();
    Ok(LookupResult { title, year, format, images })
}

/// The other written form of the same physical barcode: a 13-digit EAN-13
/// starting with 0 is a 12-digit UPC-A with a zero prepended, and vice
/// versa. iOS scans report either form depending on conditions, and the
/// fallback sources match on whichever form the distributor filed.
fn twin_form(code: &str) -> Option<String> {
    if code.len() == 13 && code.starts_with('0') {
        Some(code[1..].to_string())
    } else if code.len() == 12 {
        Some(format!("0{code}"))
    } else {
        None
    }
}

/// Look a barcode up: upcitemdb, then blu-ray.com, then UPCMDB (if a key
/// is configured) — first hit wins. upcitemdb normalizes UPC-A/EAN-13
/// itself, so it gets one call (the trial quota is tight); the other two
/// match the code as text, so they're tried with both written forms.
pub fn lookup_upc(code: &str, upcmdb_key: Option<&str>) -> Result<LookupResult, String> {
    validate_code(code)?;
    let mut forms = vec![code.to_string()];
    forms.extend(twin_form(code));

    let primary_err = match lookup_upcitemdb(code) {
        Ok(result) => return Ok(result),
        Err(e) => e,
    };
    for form in &forms {
        if let Ok(result) = lookup_bluray(form) {
            return Ok(result);
        }
    }
    let Some(key) = upcmdb_key.filter(|k| !k.is_empty()) else {
        return Err(primary_err);
    };
    let mut upcmdb_err = String::new();
    for form in &forms {
        match lookup_upcmdb(form, key) {
            Ok(result) => return Ok(result),
            Err(e) => upcmdb_err = e,
        }
    }
    Err(format!("{primary_err}; {upcmdb_err}"))
}
