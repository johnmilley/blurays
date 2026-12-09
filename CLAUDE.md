# shelf

A no-frills Blu-ray / DVD / 4K collection catalog, in the spirit of CLZ Movies
but without the clutter. The desktop app is the full catalog manager; the
phone is input (scan a barcode via Shortcuts) and a **search page** over
what's on the shelf ("do I already have this?"). Design language follows
pdf-tools (github.com/johnmilley/pdf-tools): named themes over one token
set with a black/white "system" default, system font, a single 48px toolbar
of SVG icon buttons, a dropdown ⋯ menu, right-hand drawers, a bottom
toast, `?` for shortcuts. The old warm-orange iA Writer look survives as
the "shelf (original)" theme.

**The web page is an afterthought on purpose.** It is a search box, not a
copy of the desktop app — no views, sorting, filters beyond format, or
setup. Desktop features don't get mirrored to it; if something would help
answer "do I own this?" in a store aisle, it can go there, otherwise not.

## Architecture

Two pages over one `ui/` folder, sharing tokens, the storage seam and the
search matcher:

```
ui/                  vanilla HTML/CSS/JS — no build step, no framework
  app.html           THE DESKTOP APP (tauri.conf.json window url). Toolbar,
                     filter sidebar, grid/list/csv, details pane, drawers.
                     Redirects to ./ if opened outside Tauri.
  index.html         THE WEB PAGE (GitHub Pages root): search box + results
                     + details sheet, read-only, fed by movies.json
  movies.json        published snapshot of the collection (see below) —
                     committed, overwritten by the desktop's "publish"
  covers/            published cover *thumbnails* (see cover caching)
  css/
    base.css         every theme's tokens + shared primitives (buttons,
                     icon-btn, seg, menu, dlg, drawer, toast, badge…)
    app.css          desktop layout and components
    search.css       web page
  js/
    main.js          desktop controller: state, filters/sidebar, rendering
                     pipeline, details pane, add/edit drawer, menus, stats
    search.js        web page controller
    store.js         STORAGE ADAPTER — the key seam (see below)
    match.js         forgiving search (case/accents/punctuation-blind, all
                     words must match across title, year, director, cast,
                     writer, composer, cinematographer, genres, notes,
                     studio, format — deliberately NOT barcode) — used by
                     both pages
    links.js         outbound lookups (wikipedia / imdb / web search, title
                     + year prefilled — no stored ids) — both pages
    suggest.js       search-as-you-type for both pages' search box: titles,
                     people (one entry per person across every credit),
                     studios, genres, with counts; a clear ✕; recent
                     searches (localStorage, each removable) on focus
    views.js         pure rendering (grid cards, list rows, csv sheet) —
                     every view delegates its events from one listener set
                     on the container, keyed by data-id, and grid/list
                     nodes are reused across renders (see rendering cost)
    datefield.js     the watch-history date input + calendar popover
    lookup.js        barcode → title (upcitemdb), blu-ray.com box art search
                     (blu-ray/4K *and* DVD sections), TMDB posters/details
                     and full poster sets — used by add/edit
    theme.js         CLASSIC script (not a module), loaded in <head> so the
                     theme applies before first paint; exposes window.Theme
  manifest.webmanifest, sw.js   web page shell (app-shell cache, offline;
                     movies.json itself is fetched network-first — see below)
  fonts/, icons/     vendored — everything is self-contained, relative paths

src-tauri/           Rust backend for the desktop app
  src/lib.rs         Tauri commands + setup
  src/db.rs          SQLite (rusqlite, bundled) — movies + settings tables
  src/lookup.rs      UPC lookup over ureq (bypasses webview CORS)
  src/server.rs      LAN scan server (tiny_http, port 7788) — see below;
                     also serves /covers/ and /thumbs/ to the webview
  src/thumbs.rs      ~400px cover thumbnails (image crate) — see below
  src/publish.rs     writes ui/movies.json + git commit/push — see below
```

**Phone → desktop scanning** (the only way discs get added): the desktop
listens on port 7788, one thread per request (a slow upcitemdb lookup must
not block other scans, or a Shortcut run while one is in flight queues up
and times out). An iOS Shortcut (native barcode scanner — no Safari, no
CORS, no in-app camera decoder) GETs `/scan?token=…&code=…`. The code is
kept exactly as scanned — leading zeros matter to the lookup services
(most US disc UPCs start with 0, and iOS reports the same physical barcode
as 12-digit UPC-A or 13-digit EAN-13 depending on scan conditions, one
leading zero apart). Ownership checks instead compare zero-insensitively
on both sides (SQL `ltrim(barcode,'0')` in server.rs, `normalizeBarcode`
in JS), so either form of a barcode matches either stored form. Rust
checks the DB, else looks the title up (see the lookup chain under
external services), inserts, emits a `phone-scan` Tauri event (UI reloads,
toasts, then chases down box art/details the same as "fetch missing"), and
replies in plain text, which the Shortcut shows as a notification
("added: …" / "you already have: …"). The token is generated once into the
settings table (`scan_token`); the ⋯ menu shows the full URL and Shortcut
setup steps.

The URL address is picked with a preference order (`scan_server_info` in
lib.rs / `tailscale_addr`, `mdns_host`, `lan_ip` in server.rs): a Tailscale
MagicDNS name (`<hostname>.<tailnet>.ts.net`, via shelling out to
`tailscale status --json` — present only if the CLI is installed and
logged in) beats the mDNS name (`<hostname>.local`, via avahi) beats the
raw LAN IP. Tailscale is preferred because it resolves and routes over the
tailnet regardless of which wifi network either device is on (or cell
data), so it survives both DHCP address changes on the desktop and the
phone roaming off the home network — the other two require phone and
desktop on the same local segment, which was the actual cause of
unreliable scans on this network. Using it means the iPhone needs the
Tailscale app installed, on the same tailnet, and connected when
scanning. Unknown barcodes are still inserted as `unknown (<code>)` so
a batch session never drops a disc — and rescanning one of those retries
the lookup and fixes the entry in place ("identified: …") instead of
answering "you already have".

**Desktop → phone publishing**: since the phone is read-only, "do I already
have this" while out and about comes from `ui/movies.json`, a snapshot the
desktop writes and pushes on demand. ⋯ → "publishing setup…" → "choose repo
folder…" (native folder picker, saved as the `repo_path` setting) →
"publish collection now" (also directly in the ⋯ menu) invokes
`publish_to_repo`, which runs `db::list`, writes `ui/movies.json` in that
folder, and shells out to `git add / commit / push` (plain `git`, no Rust
git library). The deployed search page (GitHub Pages, see `.github/workflows/`)
fetches `./movies.json`; `sw.js` treats that one path as network-first
(falls back to its last cached copy offline) while the rest of the shell
stays cache-first.

**The seam:** `ui/js/store.js` detects `window.__TAURI__`. Under Tauri,
every data call invokes a Rust command backed by SQLite in the app data dir
(`~/.local/share/com.johnathan.shelf/shelf.db`) — this is the only runtime
that can write. In a browser, `listMovies()` fetches `./movies.json`; the
search page simply never calls the mutating functions. main.js assumes
Tauri throughout (app.html never runs anywhere else).

**Movie shape** (both runtimes): `{ id, title, year, format ("4K" |
"Blu-ray" | "DVD"), barcode, poster, director, runtime, genres, overview,
cast, writer, composer, cinematographer, studio, notes, last_watched,
watches, rounded, added_at }`. `studio` is TMDB's production companies
(first 3; TV adds networks) — so "disney" or "paramount" find things; TMDB
has no disc label (Criterion, Arrow…), so that's typed in by hand. The
four crew fields are comma-separated name lists
from TMDB credits (`tmdbDetails` in lookup.js: top 8 billed cast, writing
credits, composer, director of photography; all co-directors go in
`director`) — filled when a TMDB title is picked in the edit dialog and by
"fill in missing", which treats a missing `cast` or `studio` as needing
details. The
SQLite column is `"cast"`, always quoted (SQL keyword). IDs are SQLite
rowids; movies.json carries them through as opaque numbers. The three
formats are a closed set (`FORMATS` in main.js — sidebar filter, edit
dialog, and both format guessers agree on them); anything else on an old
row still renders but edits back to Blu-ray. Format guessing always goes
most-specific first (4K → Blu-ray → DVD), because combo packs read "4K
Ultra HD + Blu-ray + DVD + Digital" and the best disc in the box is the
one worth cataloging; text that says nothing about format defaults to
Blu-ray at the call sites.

**Watching is the watch history and nothing else.** There is no `watched`
boolean anywhere: a movie is watched iff `watches` is non-empty. `watches`
is an array of `{ date: "YYYY-MM-DD" | null, note: string | null, images?:
[filename] }`, stored
in SQLite as a JSON TEXT column, sorted newest-first, and `last_watched` is
recomputed from it on every write (in `db::add`/`db::update`, not by the
frontend) so the column can't drift. A `null` date means "seen it, don't
know when" — that's what the retired `watched` flag migrates into
(`retire_watched_flag` in db.rs; it clears the flag afterwards, which is
what makes it idempotent), because a flag flipped while cataloging a shelf
never meant "watched today" and back-dating it would invent history. Old
bare-string histories still deserialize on both sides (`WatchRepr` in
db.rs, `normalizeWatches` in store.js) — snapshots and backup files carry
them. Watches are logged from the context menu ("log a watch today"), from
movie night, or in the edit dialog's watch section, which lists every
viewing with an editable note and a ✕. Notes are auto-growing textareas
(Enter is a newline; Enter in the date field logs), and pictures can be
pasted or dropped into any note or picked with "picture…": `save_note_image`
(lib.rs) takes the raw bytes as the invoke body, sniffs the format, and
writes `note-<FNV-1a of the bytes>.<ext>` into the covers dir, so the
scan server's /covers/ and /thumbs/ serve them with no new route. Watch
pictures are desktop-only — publish doesn't mirror them, and removing a
picture or a watch leaves the file behind (small, harmless). Saving the
drawer with a written-but-unlogged note logs it rather than dropping it. `rounded` clips the art to the blu-ray-case
silhouette — rounded top corners, much slighter at the bottom (kills the
stray white corners baked into some scanned box art) — toggled per movie
from the context menu, applied in every view including movie night.
The rounding rule (`img.rounded-top` in base.css) is `!important` on
purpose: each view's own art rule (`.card-poster img`, `#night-poster img`,
search.css's `.thumb img`…) sets a small radius from a later stylesheet
and silently beat it after the redesign.
`cover` is the filename of a locally cached copy of `poster` (see cover
caching below); `poster` stays the remote source-of-truth URL.

**The add/edit dialog is two activities, and looks like it.** A `look it
up` section (collapsible; open when adding, collapsed when editing) holds
one search box that takes *either* a barcode or a title — `looksLikeBarcode`
routes 8–14 bare digits to the barcode lookup and everything else to the
title search, which is one control instead of the two adjacent fields
nobody could choose between. Under it the results are two numbered steps,
because picking a TMDB title and picking box art fill different fields:
**① pick the title** (TMDB matches → title, year, director, runtime,
genres, overview) and **② pick the cover** (box art + poster sets → cover
art only, plus format for box art). Below that, `the entry` section is
everything that gets saved, and `watch history` is its own section. The
barcode lives in the entry section — it's data — and the search box just
writes into it.

**Finding the right cover**: the exact edition you're holding is often not
among the first few obvious hits, so every candidate strip can be dug
through rather than just glanced at. `runArtSearch` fires blu-ray.com and
TMDB in parallel and fills three strips: **box art** (both blu-ray.com
sections merged, hits matching the format currently in the form floated to
the front, "show all N" opens the strip into a wrapped scrollable block);
**TMDB title matches** ("more results" pulls the next page and appends —
appending, not re-rendering, so the pick you already made stays
highlighted; the first page stays a single sideways strip so step ② is
still on screen under it); and **every poster**, which fills when a TMDB
title is picked and pages through all of that title's art 24 at a time.
Picking box art also sets the format — the section it came from is what
disc that art is for. `art` (in main.js) holds the whole strip state and is
reset by `clearLookupUi`. The last resort is the **search google images ↗**
link: it opens a real image search in the browser (`open_url`) prefilled
with title/year/format, and pasting an image address into the cover url
field is a normal, supported way to finish the job — the preview and the
cover cache take it from there.

**Backup** (⋯ menu): plain JSON export/import, separate from
publishing — import merges (existing entries, matched by barcode else
title+year, are skipped, never overwritten). This is a safety net, not how
the phone gets fed; that's `movies.json`, above. Import drops any `cover`
filename (the file isn't in this machine's cache); "fetch missing"
re-downloads it from the poster URL.

**Cover caching**: art is no longer hotlink-only. The desktop downloads
each movie's `poster` into `~/.local/share/com.johnathan.shelf/covers/`
(`cache_cover` command; filename = FNV-1a hash of the URL + extension, so
caching is idempotent and a changed URL gets a fresh file) and records the
filename in the `cover` column. It happens automatically on add/edit save
and after phone-scan enrichment, and "fetch missing covers & details"
backfills the whole collection — that same pass also upgrades any poster
still pointing at a blu-ray.com `_medium`/`_large` thumbnail to the
full-size `_front` scan (`upgradePoster`; the cache keys on the URL, so
the bigger art lands in a fresh file on its own). The desktop webview loads cached files
from the scan server (`http://127.0.0.1:7788/covers/<file>` — filename
sanitized, no token needed, immutable cache headers).

**Thumbnails are what make the desktop snappy.** The cache averages
~300 KB a file (blu-ray.com `_front` scans run 1000–2000px; pasted Google
images can be 2000×2000 PNGs), and decoding hundreds of those for 150px
cards was the slowness. `thumbs.rs` makes a ≤400×800 copy of each cover in
`covers/thumbs/` (JPEG q82; PNG only if the cover really uses
transparency; named after the cover's stem), eagerly in `cache_cover`, in
a startup backfill thread, and lazily on request at
`/thumbs/<cover filename>`. Decoding sniffs the bytes, not the extension
(plenty of `.jpg` URLs serve PNG/WebP). Grid, list and candidate strips
use thumbnails; the details pane, edit preview and movie night use the
full file (`coverSources(movie, "thumb" | "full")`). Publish ships only
thumbnails: each movie's `cover` in the snapshot is rewritten to its
thumbnail filename and those files are mirrored into `ui/covers/`
(replacing any old full-size file of the same name, pruning the rest),
so the phone loads them same-origin and its service worker caches them.
Rendering always falls back: thumbnail → full cached file → remote
`poster` URL → text tile (`coverSources`, walked by `posterEl`'s error
handler), so a missing/corrupt cache entry never blanks a cover that the
network could still serve.

## External services (all optional, degrade gracefully)

- **upcitemdb trial API** — keyless barcode → product title, ~100 req/day.
  Called from Rust (`server.rs` for phone scans, `lookup.rs` for manual
  desktop entry) so it never hits the webview's CORS wall. `lookup.rs`
  chains fallbacks when it misses: blu-ray.com quicksearch with the
  barcode as the keyword (releases list their UPC/EAN in tech specs), then
  UPCMDB (movie-media-specific, needs a free key from the ⋯ menu, 500
  lookups/month). The text-matching fallbacks are tried with both written
  forms of the barcode (UPC-A and its 0-prefixed EAN-13 twin).
- **blu-ray.com quicksearch** — physical box art, desktop add/edit only.
  POST to `search/quicksearch.php`, response is an autocomplete `<li>` list
  plus a parallel `var urls = new Array(…)`. Each disc type is a separate
  section, searched in parallel and merged (`BLURAY_SECTIONS`, mirrored in
  ui/js/lookup.js and src-tauri/src/lookup.rs) — and the section is what
  tells you the format, since quicksearch titles read "The Matrix (1999)"
  with no format in sight:

  | section | release urls | covers | format |
  | --- | --- | --- | --- |
  | `bluraymovies` | `/movies/…` | `images.static-bluray.com/movies/covers/{id}_…` | Blu-ray (4K when the title says so) |
  | `dvdmovies` | `/dvd/…` | `images.static-bluray.com/movies/dvdcovers/{id}_…` | DVD |

  Ids are **not** shared between sections — `covers/1667` and
  `dvdcovers/1667` are different films — so anything keyed by id (dedupe,
  cache) has to qualify it with its directory. Sizes are
  `_medium` (156px) / `_large` (195px) / `_front` (500px+): thumbnails for
  the candidate strip, `_front` for what gets stored, since the small ones
  look mushy on a grid card. CORS-open (`ACAO: *`) but only reachable from
  the frontend that has the add/edit UI to use it (desktop). Unofficial —
  if it breaks, check the response shape first. (Their full release pages
  are not fetchable without browser-ish headers; quicksearch is the only
  reliable endpoint.)
- **TMDB** — posters + details (year, director, runtime, genres, overview,
  cast & crew via `append_to_response=credits` / `aggregate_credits` for
  TV), desktop-only. Needs an API key (⋯ menu, stored in settings, never
  committed). Key is validated against `/configuration` on save.
  `/search/multi` is paged (20 per page, "more results" pulls the next);
  `/{movie,tv}/{id}/images` is the deep well — every poster on file for one
  title, often 100+ across languages and editions, which is what "every
  poster" digs through. English first, then textless, then the rest.

**Movie shape** gained `genres`, `overview`, `last_watched`, then
`watches` and `rounded`, then lost `watched` again (see the watch history
above); `db::migrate()` ALTERs older SQLite databases, seeds `watches`
from a pre-existing `last_watched` when it adds that column, and finishes
with `retire_watched_flag`. Barcodes are stored as
entered/scanned and compared with leading zeros stripped (`normalizeBarcode()`
in JS, `ltrim(barcode,'0')` in SQL), so a scanned EAN-13 matches a typed or
previously-stored UPC-A. Never strip zeros before a lookup or a store —
that mangles real UPCs (this was a shipped bug).

## Running

```sh
# desktop (needs Rust + Tauri Linux deps: webkit2gtk-4.1, etc.)
cd src-tauri && cargo tauri dev     # or: cargo run
# there is intentionally no npm/vite step; build.rs copies ../ui into
# src-tauri/gen/frontend (frontendDist) minus covers/ and movies.json

# build an installable package (Fedora: rpm; also builds deb)
cd src-tauri && cargo tauri build
# the appimage bundle target fails here (missing linuxdeploy) — ignore it,
# the rpm/deb under target/release/bundle/ are what matter
sudo dnf install -y target/release/bundle/rpm/shelf-0.1.0-1.x86_64.rpm

# web search page — any static file server over ui/, e.g.
python3 -m http.server -d ui 8080
```

The frontend is bundled into the desktop binary at build time — a `ui/`
edit needs `cargo tauri build` + reinstall to reach an already-installed
desktop app, not just a page reload. What gets bundled is `src-tauri/gen/frontend`,
which `build.rs` restages from `ui/` on every build, leaving out the web-only
`ui/covers/` and `ui/movies.json` (`WEB_ONLY`). Embedding those once made the
binary 280 MB and the rpm step take 10+ minutes; without them it's ~18 MB and
the whole package build is ~30s. Anything else web-only that gets big goes
in `WEB_ONLY` too.

## Conventions

- Design tokens only — never hard-code colors; add a token to *every*
  theme in `css/base.css` (the pdf-tools token names: `--bg --surface
  --surface-2 --border --muted --fg --accent --on-accent --green --red
  --heading --brand`). In the default light/dark themes the accent is the
  foreground colour, so "accent" reads as emphasis, not orange. Accent is
  used sparingly: 4K badges, primary buttons, step numbers, selection,
  focus. Native `<select>`s get `appearance: none` and must be wrapped in
  `.select-wrap` for their chevron (WebKitGTK draws them as grey slabs).
- Layout (desktop): one toolbar that is also the window's drag region
  (`data-tauri-drag-region` on the bar and its groups; window buttons at
  its right end, double-click maximizes; no native decorations) → filter
  sidebar (F4) | collection | details pane. Click selects a movie and
  shows it in the details pane; double-click / `e` / Enter edits; `c`
  opens edit with the lookup already searching ("find cover" / "identify"
  for unknown scans, which search by barcode). Add/edit and the tools
  screens (stats, phone scanning, api keys, publishing setup) are
  right-hand `dialog.drawer`s; movie night and shortcuts are centred
  `.dlg`s; messages go to the bottom `#toast`, long work shows in the
  2px `#progress` bar under the toolbar.
- The filter sidebar shows counts over the whole shelf (not the current
  filter). "needs attention" = unknown scans + no poster + no year — the
  clean-up queue after a scanning session. Format and seen/unseen persist
  in prefs; genre and decade are session-only on purpose.
- Grid view is about the art: no box/border behind the covers, art is
  bottom-aligned in a 2:3 cell (`.card-art` shrink-wraps the image so the
  format badge anchors to the art, not the empty cell above it), and a
  toolbar slider scales the whole thing via the `--card-min` token — card
  title/year/badge font sizes derive from it with `clamp(calc(...))`.
  Cover art uses `object-fit: contain` (not `cover`) everywhere — box
  art/posters aren't all exactly 2:3, and cropping loses spine/edge
  detail. List view is tight grid-template rows (thumb, title, year,
  format, director, runtime, last watched). Csv view is the data instead: no art, a sticky header, and rows that keep
  a fixed grid template so the columns line up without a `<table>` (which
  is also what lets each row carry its own `content-visibility`).
- Every view has a context menu — right-click (views.js `delegate` also
  translates a long press into the same `onContext`). Items: details,
  edit…, find a better cover… / identify…, log a watch today, watch
  history…, mark as seen (no date) / mark as not seen (see below), round/
  square the art's corners, open wikipedia / open imdb / search the web (title+year search
  URL — we don't store IMDb IDs, opened via `xdg-open` / `open_url`),
  delete…. The details pane has the same three as buttons, and the web
  page's sheet has them as pills (`links.js`).
- **Rendering cost is the thing to watch.** At ~400 titles every filter
  keystroke used to rebuild the whole view, so: views delegate events from
  one listener set per container instead of 3+ per card (`delegate` in
  views.js, nodes carry `data-id`), rows/cards/csv-rows get
  `content-visibility: auto` with an `auto` intrinsic size, appends go
  through a DocumentFragment, and search input is debounced 120ms.
  Measured at 380 titles, render + forced layout: grid 41→20ms, list
  44→34ms, csv 112→35ms. Grid cards and list rows are additionally
  *reused* between renders (`reuse` in views.js, keyed by id + a
  signature of every field the node shows), so a keystroke re-orders
  existing nodes and never re-creates/re-requests/re-decodes an `<img>`;
  selection is a class toggle (`markSelected`), not a re-render. Search
  text is folded once per movie object (WeakMap in match.js). Measured at
  468 titles: full grid render + layout 15–20ms. The csv view also skips
  re-rendering after a cell edit on purpose — the cell already shows the
  new value, and a rebuild would throw away your place in the sheet.
- The csv view is the whole record as a spreadsheet: click a cell to edit
  it in place (one live editor at a time — 400 rows of form controls is
  not a thing to build), Enter commits and steps down the column, Tab
  steps across, Escape backs out. `CSV_COLUMNS` in views.js defines the
  sheet's columns; `toCsv` (⋯ → export as csv) exports `EXPORT_COLUMNS`,
  which is those plus the rest of the record — cast & crew, overview,
  added, and the watch summary split into times watched / last watched /
  watch history (each watch as "date — note", newest first) so a
  spreadsheet can sort and sum them.
- All asset/URL paths relative (`./…`) so GitHub Pages hosting of `ui/`
  works from a subpath.
- Bump the `CACHE` name in `sw.js` when shipping changes to the web page's
  files (index.html, css/base.css, css/search.css, js/search.js,
  js/match.js, js/store.js, js/theme.js), or the installed PWA keeps
  serving the old shell. app.html and its scripts aren't in the SW shell. `movies.json` itself bypasses
  this (network-first, see above) so publishing doesn't need a cache bump.
- Lowercase UI text; terse labels; no loans. The watch history powers the
  movie night picker (honours the format/genre/decade filters, with an
  "include films you've already seen" toggle), the seen/unseen filters,
  "recently watched" sort and the stats drawer, and is shown read-only on
  the phone. No watched dot or checkbox. The one quick path is `w` /
  "mark as seen (no date)" (`toggleSeen` in main.js), for working through
  a shelf of things seen at some point: it adds a single undated watch to
  an unseen movie, and pressing it again removes that — but it never
  touches a movie with real (dated or noted) history. Dated watches are
  still a deliberate act: "log a watch today", movie night, the edit
  dialog.
- No native `<select>` inside a `.menu`: WebKitGTK opens the select's popup
  as a separate window, which blurs ours, and `hideMenus` (on window blur)
  closed the menu mid-pick. The theme picker is an inline list of buttons
  (`#theme-list`) that stays open while you click through themes.
- The window has no native decorations, so `body.tauri::after` draws a
  1px frame (muted; the accent while the window has focus; hidden when
  maximized) — without it a dark window over a dark browser had no edge.
- The toolbar fits down to the 760px minimum window width: the start and
  end groups won't shrink past their content (the search box gives way
  first), and below 1120 / 980 / 880px the count, the cover-size slider
  and the add button's label drop out.
- The ⋯ menu is a pdf-tools dropdown (`.menu`, `data-cmd` buttons →
  `COMMANDS` in main.js) naming actions by what they do ("publish
  collection now", "save a backup…", "fill in missing covers & details");
  "…" items open a drawer section. Setup screens keep their instructions
  generic enough for someone else to follow and hide every multi-step
  guide behind a `<details>` (`.menu-help`).
- Search suggestions (`attachSuggest` in suggest.js, on both pages): ↑/↓
  walk the list, Enter/Tab pick (a title jumps straight to that movie /
  opens its sheet; a person, studio or genre fills the box, so the
  results become everything with them), the first Esc closes the list
  and the next clears. Its keydown listener is registered before the
  page's own and pre-empts it only while the list is open. Code that sets
  the search box's value from outside must call `searchUi.sync()` (keeps
  the ✕ in step). Titles are capped so up to 3 people/studios/genres
  always get rows. On the phone, picking drops the keyboard, touching the
  results drops it too, and a new query scrolls to the top.
- Keyboard: `/` or ctrl+f search (Enter selects the first hit, Esc
  clears), ←/→ step the selection, ↑/↓ step a row in covers view
  (`stepRow`: reads the cards' real positions — the column count changes
  with the window, the slider, the details pane opening and genre
  groups' short rows, so it is never stored) or one item in list/sheet,
  i wikipedia, e/Enter edit, c find cover, w mark
  seen (no date) / unseen, n add,
  1/2/3 or g views, F4 sidebar, m movie night, ctrl+Enter saves the edit
  drawer, ? lists them all (`#dlg-keys` — keep it in step).
- A modal `<dialog>` renders in the top layer, so anything positioned
  over it (the calendar popover) has to be moved *inside* the dialog or it
  opens invisibly behind the backdrop — see `attachCalendar`. Native
  `<input type="date">` is deliberately not used: its webview picker is
  cramped, and it can't hold the blank value an undated watch needs.
- Sorting: title / year / recently added / recently watched / runtime,
  plus a ↓/↑ toolbar button that reverses whichever is active (each sort's
  "normal" direction: title A→Z, year/added/watched newest-first with
  never-watched last, runtime shortest-first).
  "genres" in that same dropdown isn't a sort — it's a grouping
  (`buildGroups` in main.js; labelled "by genre"): movies bucket under their first listed genre
  ("Action, Sci-Fi" groups under "Action" only — first genre wins, no
  duplicate entries), buckets sort A→Z (reversed by the same toolbar
  button), title-sorted within each bucket, and a "(no genre)" catch-all
  always sits last regardless of direction. Every view (grid/list/csv)
  renders a `.group-header` between buckets — `renderGrid`/`renderList`/
  `renderCsv` in views.js all take `groups: [{ label, movies }]`
  instead of a flat array; pass a single `{ label: null, movies }` for the
  ungrouped case (every non-genres sort) and no header renders.
- No in-app camera barcode scanning (removed — iOS Safari never had a
  reliable path here). All barcode input goes through the phone-scan
  Shortcut → LAN server flow described above.
