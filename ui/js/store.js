// Storage adapter. Under Tauri every call goes to the Rust/SQLite backend —
// the only runtime that can write. The browser/PWA side is read-only: it's
// a static page fed by ui/movies.json, which the desktop app publishes (see
// the "phone / web view" menu section and src-tauri/src/publish.rs). Both
// sides expose the same movie shape:
//   { id, title, year, format, barcode, poster, director, runtime,
//     genres, overview, cast, writer, composer, cinematographer, studio, notes, last_watched, watches, rounded,
//     cover, added_at }
// `watches` is the whole story on watching: an array of
// { date: "YYYY-MM-DD" | null, note: string | null, images?: [filename] }. A movie is watched
// when that array isn't empty — there is no separate flag. `last_watched`
// is the newest date in it, kept for older snapshots/backups.
// `rounded` clips the art's corners to the blu-ray case shape.
// `cover` is the filename of the locally cached copy of `poster` —
// downloaded by the desktop (cache_cover), served to its webview by the
// scan server, and copied into ui/covers/ on publish for the phone.

export const isTauri = !!window.__TAURI__;

const invoke = isTauri ? window.__TAURI__.core.invoke : null;

// ------------------------------------------------------------ watches

/** Watch history used to be an array of bare date strings, and before that
 * a `watched` boolean. Published snapshots and backup files still carry
 * those shapes, so everything that comes in from outside gets coerced to
 * the { date, note } form once, here, and the rest of the app only ever
 * sees the current shape. */
export function normalizeWatches(movie) {
  const raw = Array.isArray(movie.watches) ? movie.watches : [];
  let out = raw.map((w) =>
    typeof w === "string"
      ? { date: w || null, note: null, images: [] }
      : {
          date: w?.date || null,
          note: w?.note || null,
          images: Array.isArray(w?.images) ? w.images.filter((s) => typeof s === "string") : [],
        },
  );
  // a bare dateless entry only says "seen it, don't know when" — once a
  // real date turns up alongside it, it's saying nothing
  if (out.some((w) => w.date)) out = out.filter((w) => w.date || w.note || w.images.length);
  if (!out.length && (movie.watched || movie.last_watched)) {
    out = [{ date: movie.last_watched || null, note: null }];
  }
  return sortWatches(out);
}

/** Newest first, undated last — the order every view and the editor use. */
export function sortWatches(watches) {
  return watches
    .slice()
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || 0);
}

/** Watched means "has been watched at least once" — nothing else. */
export const isWatched = (movie) => (movie.watches?.length ?? 0) > 0;

/** The most recent dated watch, or null when every entry is undated. */
export const lastWatched = (movie) =>
  movie.watches?.map((w) => w.date).filter(Boolean).sort().pop() ?? null;

export async function listMovies() {
  const movies = isTauri
    ? await invoke("list_movies")
    : await (async () => {
        try {
          const res = await fetch("./movies.json", { cache: "no-store" });
          return res.ok ? await res.json() : [];
        } catch {
          return [];
        }
      })();
  for (const m of movies) m.watches = normalizeWatches(m);
  return movies;
}

export async function addMovie(movie) {
  movie.added_at = new Date().toISOString();
  return invoke("add_movie", { movie });
}

export async function updateMovie(movie) {
  return invoke("update_movie", { movie });
}

export async function deleteMovie(id) {
  return invoke("delete_movie", { id });
}

export async function getSetting(key) {
  return invoke("get_setting", { key });
}

export async function setSetting(key, value) {
  return invoke("set_setting", { key, value });
}

/** Open a web page: system browser on desktop, a new tab in the PWA. */
export function openUrl(url) {
  if (isTauri) return invoke("open_url", { url });
  window.open(url, "_blank", "noopener");
}

// ------------------------------------------------------------ cover cache

// Desktop reads cached covers off the scan server (same app, loopback),
// in two sizes: /thumbs/ is a ~400px copy made by the Rust side
// (src-tauri/src/thumbs.rs) for card- and row-sized art, /covers/ is the
// file as downloaded. The web page gets only the thumbnails, same-origin
// from ui/covers/ — publish rewrites `cover` to the thumbnail's filename.
const SERVER = "http://127.0.0.1:7788";

/** Image sources for a movie, best first. `size` is "thumb" for anything
 * card-sized (grid, list, candidate strips) or "full" for the big art in
 * the details pane and movie night. The <img> error handler walks the
 * list: thumbnail → full cached file → remote poster URL → text tile. */
export function coverSources(movie, size = "thumb") {
  const out = [];
  if (movie.cover) {
    if (!isTauri) out.push(`./covers/${movie.cover}`);
    else {
      if (size === "thumb") out.push(`${SERVER}/thumbs/${movie.cover}`);
      out.push(`${SERVER}/covers/${movie.cover}`);
    }
  }
  if (movie.poster) out.push(movie.poster);
  return out;
}

/** Desktop only: save a picture pasted into a watch note (a Blob/File) and
 * return its filename. Sent as the raw request body — a JSON array of
 * bytes would be several times the size of the picture. */
export async function saveNoteImage(blob) {
  return invoke("save_note_image", new Uint8Array(await blob.arrayBuffer()));
}

/** URLs for a watch-note picture: the small copy and the original. */
export const noteImageUrl = (name, size = "full") =>
  `${SERVER}/${size === "thumb" ? "thumbs" : "covers"}/${name}`;

/** Desktop only: download the movie's poster into the local cover cache.
 * Idempotent; returns the cached filename (or null if no poster). */
export async function cacheCover(id) {
  return invoke("cache_cover", { id });
}

// ------------------------------------------------------- publish to phone

/** Desktop only: opens a native folder picker and saves the choice as the
 * repo path used by publish(). */
export async function pickRepoFolder() {
  const path = await window.__TAURI__.dialog.open({ directory: true, multiple: false });
  if (!path) return null;
  await setSetting("repo_path", path);
  return path;
}

/** Desktop only: writes ui/movies.json in the repo and git push'es it. */
export async function publish() {
  return invoke("publish_to_repo");
}

// ---------------------------------------------------------- phone scanning

/** Desktop only: { ip, host, tailscaleHost, tailscaleIp, port, token } for
 * the scan endpoint. `host` is the mDNS name (e.g. fedora.local); the
 * tailscale fields are this device's MagicDNS name / tailnet IP, present
 * only if the `tailscale` CLI is installed and logged in. All besides
 * `ip` may be null. */
export async function scanServerInfo() {
  if (!isTauri) return null;
  return invoke("scan_server_info");
}

/** Desktop only: `cb(movie)` fires when a phone scan adds a movie. */
export function onPhoneScan(cb) {
  if (!isTauri) return;
  window.__TAURI__.event.listen("phone-scan", (e) => cb(e.payload));
}

// ---------------------------------------------------------- import/export

export async function exportJson() {
  const movies = await listMovies();
  return JSON.stringify(
    { app: "shelf", version: 1, exported_at: new Date().toISOString(), movies },
    null,
    2,
  );
}

/** Merge exported JSON into the collection. Existing entries (matched by
 * barcode, falling back to title+year) are left alone. */
export async function importJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  const incoming = Array.isArray(data) ? data : data.movies;
  if (!Array.isArray(incoming)) throw new Error("no movies found in file");

  const existing = await listMovies();
  const keyOf = (m) =>
    m.barcode ? `b:${m.barcode}` : `t:${(m.title || "").toLowerCase()}|${m.year ?? ""}`;
  const have = new Set(existing.map(keyOf));

  let added = 0;
  let skipped = 0;
  for (const raw of incoming) {
    if (!raw || !raw.title) continue;
    if (have.has(keyOf(raw))) {
      skipped++;
      continue;
    }
    const movie = {
      title: String(raw.title),
      year: raw.year ?? null,
      format: raw.format || "Blu-ray",
      barcode: raw.barcode ?? null,
      poster: raw.poster ?? null,
      director: raw.director ?? null,
      runtime: raw.runtime ?? null,
      genres: raw.genres ?? null,
      overview: raw.overview ?? null,
      cast: raw.cast ?? null,
      writer: raw.writer ?? null,
      composer: raw.composer ?? null,
      cinematographer: raw.cinematographer ?? null,
      studio: raw.studio ?? null,
      notes: raw.notes || "",
      // handles every historical shape, including a bare `watched` flag
      watches: normalizeWatches(raw),
      rounded: !!raw.rounded,
      // never trust an imported cover filename — the file likely isn't in
      // this machine's cache; "fetch missing" re-downloads it from poster
      cover: null,
    };
    await addMovie(movie);
    have.add(keyOf(movie));
    added++;
  }
  return { added, skipped };
}
