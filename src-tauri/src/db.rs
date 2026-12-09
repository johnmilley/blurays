use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};

/// One viewing. `date` is a bare YYYY-MM-DD, or None for the "watched at
/// some point, don't know when" entries the old watched-flag migration
/// produces — the app never invents a date it wasn't told.
#[derive(Serialize, Deserialize, Clone)]
#[serde(from = "WatchRepr")]
pub struct Watch {
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    /// Pictures pasted into the note: filenames in the app-data covers
    /// dir (`note-<hash>.<ext>`, see `save_note_image`). Desktop-only —
    /// publish doesn't ship them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
}

/// Watch history used to be a plain array of date strings; snapshots,
/// backups and older `movies.json` files still hold that shape, so both
/// forms deserialize.
#[derive(Deserialize)]
#[serde(untagged)]
enum WatchRepr {
    Bare(String),
    Full {
        #[serde(default)]
        date: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        images: Vec<String>,
    },
}

impl From<WatchRepr> for Watch {
    fn from(repr: WatchRepr) -> Self {
        match repr {
            WatchRepr::Bare(date) => Watch {
                date: Some(date).filter(|d| !d.is_empty()),
                note: None,
                images: Vec::new(),
            },
            WatchRepr::Full { date, note, images } => Watch {
                date: date.filter(|d| !d.is_empty()),
                note: note.filter(|n| !n.is_empty()),
                images,
            },
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Movie {
    #[serde(default)]
    pub id: Option<i64>,
    pub title: String,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default = "default_format")]
    pub format: String,
    #[serde(default)]
    pub barcode: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub director: Option<String>,
    #[serde(default)]
    pub runtime: Option<i32>,
    #[serde(default)]
    pub genres: Option<String>,
    #[serde(default)]
    pub overview: Option<String>,
    /// Top-billed cast, comma-separated, billing order.
    #[serde(default)]
    pub cast: Option<String>,
    /// Credited writers (screenplay/story/novel…), comma-separated.
    #[serde(default)]
    pub writer: Option<String>,
    #[serde(default)]
    pub composer: Option<String>,
    #[serde(default)]
    pub cinematographer: Option<String>,
    /// Production companies / studios (Disney, Paramount…), comma-separated.
    #[serde(default)]
    pub studio: Option<String>,
    #[serde(default)]
    pub notes: String,
    /// Derived, never stored as its own truth: the date of the most recent
    /// dated watch. Kept in the row (and in movies.json) so older
    /// snapshots and backups keep reading.
    #[serde(default)]
    pub last_watched: Option<String>,
    #[serde(default)]
    pub watches: Vec<Watch>,
    #[serde(default)]
    pub rounded: bool,
    /// Filename of the locally cached copy of `poster` (in the app data
    /// covers dir on desktop, ui/covers/ in the published repo). The
    /// frontend tries this first and falls back to the remote URL.
    #[serde(default)]
    pub cover: Option<String>,
    #[serde(default)]
    pub added_at: String,
}

fn default_format() -> String {
    "Blu-ray".into()
}

/// Watch history is stored as a JSON array in one TEXT column — it's tiny,
/// always read/written whole, and never queried.
fn watches_json(watches: &[Watch]) -> String {
    serde_json::to_string(watches).unwrap_or_else(|_| "[]".into())
}

/// The most recent dated watch. Recomputed on every write so the column
/// can't drift from the history it summarises.
fn last_watched(watches: &[Watch]) -> Option<String> {
    watches.iter().filter_map(|w| w.date.clone()).max()
}

pub fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS movies (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            title    TEXT NOT NULL,
            year     INTEGER,
            format   TEXT NOT NULL DEFAULT 'Blu-ray',
            barcode  TEXT,
            poster   TEXT,
            director TEXT,
            runtime  INTEGER,
            notes    TEXT NOT NULL DEFAULT '',
            watched  INTEGER NOT NULL DEFAULT 0,
            last_watched TEXT,
            watches  TEXT NOT NULL DEFAULT '[]',
            rounded  INTEGER NOT NULL DEFAULT 0,
            cover    TEXT,
            added_at TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_movies_barcode ON movies(barcode);
        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );",
    )?;
    migrate(conn)
}

/// Add columns introduced after the first release to existing databases.
fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let existing: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('movies')")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for (name, ddl) in [
        ("genres", "ALTER TABLE movies ADD COLUMN genres TEXT"),
        ("overview", "ALTER TABLE movies ADD COLUMN overview TEXT"),
        ("last_watched", "ALTER TABLE movies ADD COLUMN last_watched TEXT"),
        ("watches", "ALTER TABLE movies ADD COLUMN watches TEXT NOT NULL DEFAULT '[]'"),
        ("rounded", "ALTER TABLE movies ADD COLUMN rounded INTEGER NOT NULL DEFAULT 0"),
        ("cover", "ALTER TABLE movies ADD COLUMN cover TEXT"),
        // "cast" is an SQL keyword — always quoted
        ("cast", "ALTER TABLE movies ADD COLUMN \"cast\" TEXT"),
        ("writer", "ALTER TABLE movies ADD COLUMN writer TEXT"),
        ("composer", "ALTER TABLE movies ADD COLUMN composer TEXT"),
        ("cinematographer", "ALTER TABLE movies ADD COLUMN cinematographer TEXT"),
        ("studio", "ALTER TABLE movies ADD COLUMN studio TEXT"),
    ] {
        if !existing.iter().any(|c| c == name) {
            conn.execute(ddl, [])?;
            if name == "watches" {
                // one-time seed: a legacy last-watched date becomes the
                // first entry of the watch history (dates are YYYY-MM-DD,
                // safe to splice into a JSON literal)
                conn.execute(
                    "UPDATE movies SET watches = '[\"' || last_watched || '\"]'
                     WHERE last_watched IS NOT NULL AND last_watched != ''",
                    [],
                )?;
            }
        }
    }
    retire_watched_flag(conn)
}

/// The `watched` boolean is gone — a movie is watched when it has watch
/// history, full stop. Rows still carrying the flag with an empty history
/// become one entry: dated from `last_watched` if there was one, otherwise
/// dateless, because a flag flipped while cataloging a shelf never meant
/// "watched today" and shouldn't be back-dated into one.
///
/// Clearing the flag afterwards is what makes this idempotent — once every
/// row reads 0, removing a watch can't resurrect the old state.
fn retire_watched_flag(conn: &Connection) -> rusqlite::Result<()> {
    let flagged: i64 =
        conn.query_row("SELECT count(*) FROM movies WHERE watched = 1", [], |r| {
            r.get(0)
        })?;
    if flagged == 0 {
        return Ok(());
    }
    conn.execute(
        "UPDATE movies
            SET watches = '[{\"date\":' ||
                CASE WHEN last_watched IS NOT NULL AND last_watched != ''
                     THEN '\"' || last_watched || '\"' ELSE 'null' END ||
                ',\"note\":null}]'
          WHERE watched = 1 AND (watches IS NULL OR watches = '' OR watches = '[]')",
        [],
    )?;
    conn.execute("UPDATE movies SET watched = 0", [])?;
    Ok(())
}

pub(crate) fn from_row(row: &Row) -> rusqlite::Result<Movie> {
    Ok(Movie {
        id: row.get(0)?,
        title: row.get(1)?,
        year: row.get(2)?,
        format: row.get(3)?,
        barcode: row.get(4)?,
        poster: row.get(5)?,
        director: row.get(6)?,
        runtime: row.get(7)?,
        genres: row.get(8)?,
        overview: row.get(9)?,
        notes: row.get(10)?,
        last_watched: row.get(11)?,
        watches: row
            .get::<_, Option<String>>(12)?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
        rounded: row.get::<_, i64>(13)? != 0,
        cover: row.get(14)?,
        added_at: row.get(15)?,
        cast: row.get(16)?,
        writer: row.get(17)?,
        composer: row.get(18)?,
        cinematographer: row.get(19)?,
        studio: row.get(20)?,
    })
}

/// Column list every `from_row` caller must select, in order.
pub(crate) const COLUMNS: &str = "id, title, year, format, barcode, poster, director, runtime,
     genres, overview, notes, last_watched, watches, rounded, cover, added_at,
     \"cast\", writer, composer, cinematographer, studio";

pub fn list(conn: &Connection) -> rusqlite::Result<Vec<Movie>> {
    conn.prepare(&format!(
        "SELECT {COLUMNS} FROM movies ORDER BY title COLLATE NOCASE"
    ))?
    .query_map([], from_row)?
    .collect()
}

pub fn add(conn: &Connection, mut movie: Movie) -> rusqlite::Result<Movie> {
    movie.last_watched = last_watched(&movie.watches);
    conn.execute(
        "INSERT INTO movies (title, year, format, barcode, poster, director,
                             runtime, genres, overview, notes,
                             last_watched, watches, rounded, cover, added_at,
                             \"cast\", writer, composer, cinematographer, studio)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                 ?15, ?16, ?17, ?18, ?19, ?20)",
        params![
            movie.title,
            movie.year,
            movie.format,
            movie.barcode,
            movie.poster,
            movie.director,
            movie.runtime,
            movie.genres,
            movie.overview,
            movie.notes,
            movie.last_watched,
            watches_json(&movie.watches),
            movie.rounded as i64,
            movie.cover,
            movie.added_at,
            movie.cast,
            movie.writer,
            movie.composer,
            movie.cinematographer,
            movie.studio,
        ],
    )?;
    movie.id = Some(conn.last_insert_rowid());
    Ok(movie)
}

pub fn update(conn: &Connection, movie: &Movie) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE movies SET title = ?1, year = ?2, format = ?3, barcode = ?4,
                           poster = ?5, director = ?6, runtime = ?7,
                           genres = ?8, overview = ?9, notes = ?10,
                           last_watched = ?11, watches = ?12,
                           rounded = ?13, cover = ?14, \"cast\" = ?15,
                           writer = ?16, composer = ?17, cinematographer = ?18,
                           studio = ?19
         WHERE id = ?20",
        params![
            movie.title,
            movie.year,
            movie.format,
            movie.barcode,
            movie.poster,
            movie.director,
            movie.runtime,
            movie.genres,
            movie.overview,
            movie.notes,
            last_watched(&movie.watches),
            watches_json(&movie.watches),
            movie.rounded as i64,
            movie.cover,
            movie.cast,
            movie.writer,
            movie.composer,
            movie.cinematographer,
            movie.studio,
            movie.id,
        ],
    )?;
    Ok(())
}

pub fn delete(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM movies WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |row| row.get(0),
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        other => Err(other),
    })
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}
