//! Small copies of the cached covers, for everything that shows art at
//! card/row size.
//!
//! The cover cache holds whatever the poster URL served: blu-ray.com
//! `_front` scans are 1000–2000px, a pasted Google image can be a 2000×2000
//! PNG, and the cache averages ~300 KB a file. Decoding a few hundred of
//! those to paint 150px grid cards was most of what made the desktop feel
//! slow (and the phone was downloading every one of them). Thumbnails are
//! ~400px wide and ~30 KB, generated once per cover and kept beside it in
//! `covers/thumbs/`.
//!
//! A thumbnail is a JPEG unless the cover actually uses transparency, in
//! which case it stays a PNG (flattening a cut-out case onto a fixed colour
//! would put a box around it on every theme but one). Either way it's named
//! after the cover's stem, so `ensure` can find it without a lookup table.

use std::path::{Path, PathBuf};

use image::{DynamicImage, GenericImageView, ImageFormat};

/// Longest edge budget: wide enough for the biggest grid-slider setting on
/// a 1x screen and a phone's detail sheet on a 3x one.
const THUMB_W: u32 = 400;
const THUMB_H: u32 = 800;

pub fn dir(covers_dir: &Path) -> PathBuf {
    covers_dir.join("thumbs")
}

fn stem(cover: &str) -> &str {
    cover.rsplit_once('.').map_or(cover, |(s, _)| s)
}

/// The thumbnail already on disk for this cover, if any.
pub fn existing(covers_dir: &Path, cover: &str) -> Option<String> {
    let d = dir(covers_dir);
    ["jpg", "png"]
        .iter()
        .map(|ext| format!("{}.{ext}", stem(cover)))
        .find(|name| d.join(name).is_file())
}

/// Make sure `cover` has a thumbnail and return its filename (inside
/// `dir()`). Idempotent and safe to race: the file is written under a
/// temporary name and renamed into place.
pub fn ensure(covers_dir: &Path, cover: &str) -> Result<String, String> {
    if let Some(name) = existing(covers_dir, cover) {
        return Ok(name);
    }
    let src = covers_dir.join(cover);
    // sniff the format from the bytes, not the extension: the cache names
    // files after the URL, and plenty of ".jpg" URLs serve PNG or WebP
    let img = image::ImageReader::open(&src)
        .and_then(|r| r.with_guessed_format())
        .map_err(|e| format!("can't read {cover}: {e}"))?
        .decode()
        .map_err(|e| format!("can't decode {cover}: {e}"))?;
    let (w, h) = img.dimensions();
    // never upscale — a 156px blu-ray.com thumbnail stays 156px
    let small = if w > THUMB_W || h > THUMB_H {
        img.thumbnail(THUMB_W, THUMB_H)
    } else {
        img
    };

    let transparent = uses_alpha(&small);
    let (name, format) = if transparent {
        (format!("{}.png", stem(cover)), ImageFormat::Png)
    } else {
        (format!("{}.jpg", stem(cover)), ImageFormat::Jpeg)
    };

    let d = dir(covers_dir);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let tmp = d.join(format!(".{name}.{}.tmp", std::process::id()));
    let result = if transparent {
        small.save_with_format(&tmp, format)
    } else {
        let rgb = DynamicImage::ImageRgb8(small.to_rgb8());
        let mut out = std::io::BufWriter::new(std::fs::File::create(&tmp).map_err(|e| e.to_string())?);
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82)
            .encode_image(&rgb)
    };
    result.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("can't write thumbnail for {cover}: {e}")
    })?;
    std::fs::rename(&tmp, d.join(&name)).map_err(|e| e.to_string())?;
    Ok(name)
}

fn uses_alpha(img: &DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    img.to_rgba8().pixels().any(|p| p.0[3] < 250)
}

/// Background pass at startup: thumbnail every cached cover that doesn't
/// have one yet, so the first scroll through the grid isn't the thing that
/// pays for it. Requests for a missing thumbnail generate it on the spot
/// anyway; this just gets ahead of them.
pub fn backfill(covers_dir: PathBuf) {
    std::thread::spawn(move || {
        let Ok(entries) = std::fs::read_dir(&covers_dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || existing(&covers_dir, &name).is_some() {
                continue;
            }
            if let Err(e) = ensure(&covers_dir, &name) {
                eprintln!("shelf: {e}");
            }
        }
    });
}
