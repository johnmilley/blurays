use std::{fs, io, path::Path};

/// Paths under ui/ that belong to the web page only and must not be
/// embedded in the desktop binary. ui/covers/ is the published cover set
/// (hundreds of MB before thumbnails, still tens after); the desktop reads
/// its own cache over the scan server instead. movies.json is the published
/// snapshot; the desktop reads SQLite.
const WEB_ONLY: &[&str] = &["covers", "movies.json"];

fn main() {
    stage_frontend().expect("staging ui/ into gen/frontend failed");
    tauri_build::build()
}

/// Copies ../ui into gen/frontend (tauri.conf.json's frontendDist) minus
/// the web-only files, so they are not embedded in the binary.
fn stage_frontend() -> io::Result<()> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src = manifest.join("../ui");
    let dst = manifest.join("gen/frontend");
    println!("cargo:rerun-if-changed=../ui");

    if dst.exists() {
        fs::remove_dir_all(&dst)?;
    }
    fs::create_dir_all(&dst)?;
    for entry in fs::read_dir(&src)? {
        let entry = entry?;
        let name = entry.file_name();
        if WEB_ONLY.iter().any(|w| name == *w) {
            continue;
        }
        copy(&entry.path(), &dst.join(&name))?;
    }
    Ok(())
}

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    if fs::metadata(from)?.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else {
        fs::copy(from, to)?;
    }
    Ok(())
}
