//! Publishes the collection to the shelf git repo as `ui/movies.json` and
//! pushes it, so the read-only mobile web view (GitHub Pages) picks up
//! whatever's on the desktop without any manual export/import step.

use std::path::Path;
use std::process::Command;

use crate::db;

/// Takes a snapshot of the movies rather than the connection so the DB
/// lock never spans the (slow, networked) git operations below.
pub fn publish(movies: &[db::Movie], repo_path: &str, covers_dir: &Path) -> Result<String, String> {
    let repo = Path::new(repo_path);
    if !repo.is_dir() {
        return Err(format!("'{repo_path}' isn't a folder — set it again in the menu"));
    }
    let ui_dir = repo.join("ui");
    if !ui_dir.is_dir() {
        return Err(format!(
            "no ui/ folder inside '{repo_path}' — pick the repo root (the one with CLAUDE.md, ui/, src-tauri/ in it)"
        ));
    }

    let json = serde_json::to_string_pretty(movies).map_err(|e| e.to_string())?;
    std::fs::write(ui_dir.join("movies.json"), json)
        .map_err(|e| format!("couldn't write movies.json: {e}"))?;

    // mirror the referenced cover images into ui/covers/ so the phone gets
    // them same-origin (and offline via the service worker); prune files no
    // movie references anymore so the repo doesn't accrete dead art
    let dest = ui_dir.join("covers");
    std::fs::create_dir_all(&dest).map_err(|e| format!("couldn't create ui/covers: {e}"))?;
    let referenced: std::collections::HashSet<&str> =
        movies.iter().filter_map(|m| m.cover.as_deref()).collect();
    for name in &referenced {
        let src = covers_dir.join(name);
        let dst = dest.join(name);
        if src.is_file() && !dst.is_file() {
            std::fs::copy(&src, &dst).map_err(|e| format!("couldn't copy {name}: {e}"))?;
        }
    }
    for entry in std::fs::read_dir(&dest).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name();
        if !referenced.contains(name.to_string_lossy().as_ref()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }

    let run = |args: &[&str]| -> Result<(bool, String), String> {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .output()
            .map_err(|e| format!("couldn't run git: {e}"))?;
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        Ok((out.status.success(), text))
    };

    run(&["add", "-A", "--", "ui/movies.json", "ui/covers"])?;

    // Whether there's anything to commit is a question git can answer
    // directly — `diff --cached --quiet` exits non-zero when the pathspec
    // has staged changes. Deciding it by grepping the commit output is how
    // this used to work, and it got it wrong: git says "nothing to commit"
    // when the tree is clean but "no changes added to commit" when other
    // files are dirty, so publishing twice in a row with unrelated edits in
    // the working tree reported a hard failure and skipped the push.
    let (nothing_staged, _) =
        run(&["diff", "--cached", "--quiet", "--", "ui/movies.json", "ui/covers"])?;

    let committed = if nothing_staged {
        false
    } else {
        // pathspec on the commit too, so a publish can never sweep up
        // whatever else the user happened to have staged
        let (ok, out) = run(&[
            "commit",
            "-m",
            &format!("Publish collection ({} titles)", movies.len()),
            "--",
            "ui/movies.json",
            "ui/covers",
        ])?;
        if !ok {
            return Err(format!("git commit failed: {}", out.trim()));
        }
        true
    };

    let (pushed, push_out) = run(&["push"])?;
    if !pushed {
        return Err(format!("git push failed: {}", push_out.trim()));
    }

    Ok(if committed {
        format!("published {} titles", movies.len())
    } else {
        format!("published {} titles (already up to date, pushed anyway)", movies.len())
    })
}
