// shelf desktop controller: state, wiring, the rendering pipeline. This is
// the Tauri app only — the published web page is its own small search page
// (index.html + js/search.js), not a copy of this one.
import * as store from "./store.js";
import {
  lookupBarcode,
  searchBluray,
  searchTmdb,
  tmdbPosters,
  tmdbDetails,
  tmdbKey,
  testTmdbKey,
  cleanTitle,
  blurayCover,
  normalizeBarcode,
} from "./lookup.js";
import { renderGrid, renderList, renderCsv, toCsv, posterEl, markSelected } from "./views.js";
import { attachCalendar, parseDate, todayIso } from "./datefield.js";
import { matcher } from "./match.js";
import { attachSuggest } from "./suggest.js";
import { imdbUrl, wikipediaUrl, webUrl } from "./links.js";

const $ = (sel) => document.querySelector(sel);
const Theme = window.Theme;

const PREFS_KEY = "shelf.prefs.v1";

const VIEWS = ["grid", "list", "csv"];
const SORTS = ["title", "year", "added", "watched", "runtime", "genres"];

let movies = [];
const prefs = Object.assign(
  {
    view: "grid",
    format: "all",
    show: "all", // all | unseen | seen | attention
    sort: "title",
    sortDir: "normal",
    gridSize: 150,
    sidebar: true,
  },
  JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"),
);
// the old "text" view is now "csv" — don't strand anyone on a saved pref
// that no longer names a view
if (!VIEWS.includes(prefs.view)) prefs.view = prefs.view === "text" ? "csv" : "grid";
// the seen filter used to be `watched: watched | unwatched`
if (prefs.watched) {
  prefs.show = { watched: "seen", unwatched: "unseen" }[prefs.watched] ?? "all";
  delete prefs.watched;
}
if (!SORTS.includes(prefs.sort)) prefs.sort = "title";

// genre/decade filters are for the session — coming back next week to a
// grid silently narrowed to "Horror, 1980s" would read as missing discs
const filter = { genre: null, decade: null };
let query = "";
let selectedId = null; // movie shown in the details pane
let visible = []; // the movies on screen, in on-screen order (← / → walk it)
let editing = null; // movie being edited, or null when adding
let editWatches = []; // working copy of the watch history in the dialog

// ------------------------------------------------------------ helpers

function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

let toastTimer = 0;
function toast(text, isError = false, ms = 4500) {
  const node = $("#toast");
  node.textContent = text;
  node.classList.toggle("error", isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), isError ? Math.max(ms, 7000) : ms);
}

/** The thin bar under the toolbar: `null` hides it, `true` is "busy",
 * a 0–1 number is a determinate fraction. */
function progress(value) {
  const bar = $("#progress");
  bar.hidden = value == null || value === false;
  bar.classList.toggle("indeterminate", value === true);
  bar.firstElementChild.style.width = typeof value === "number" ? `${Math.round(value * 100)}%` : "";
}

function closeDialog(node) {
  node.closest("dialog")?.close();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const svg = (paths) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const ICON = {
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  watch: svg('<path d="M5 12l5 5L20 7"/>'),
  cover: svg('<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="M20 15l-5-5L5 20"/>'),
  out: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
};

function findByBarcode(code, excludeId) {
  const norm = normalizeBarcode(code);
  if (!norm) return null;
  return (
    movies.find((m) => normalizeBarcode(m.barcode) === norm && m.id !== excludeId) ?? null
  );
}

async function reload() {
  movies = await store.listMovies();
  render();
}

// ------------------------------------------------------------ filtering

/** Phone scans that no lookup service recognised land as "unknown (<code>)". */
const isUnknown = (m) => /^unknown \(/i.test(m.title ?? "");

/** The fix-it queue: entries a scan couldn't identify, or that are still
 * missing cover art or a year — what "needs attention" in the sidebar
 * lists, so a scanning session can be cleaned up in one pass. */
const needsAttention = (m) => isUnknown(m) || !m.poster || !m.year;

const genresOf = (m) =>
  (m.genres ?? "")
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);

const decadeOf = (m) => (m.year ? `${Math.floor(m.year / 10) * 10}s` : "no year");

/** Every filter but the search box and the seen/unseen switch — the pool
 * movie night draws from. */
function passesShelfFilters(m) {
  if (prefs.format !== "all" && m.format !== prefs.format) return false;
  if (filter.genre && !genresOf(m).includes(filter.genre)) return false;
  if (filter.decade && decadeOf(m) !== filter.decade) return false;
  return true;
}

function visibleMovies() {
  const score = matcher(query);
  let out = movies.filter((m) => {
    if (!passesShelfFilters(m)) return false;
    if (prefs.show === "seen" && !store.isWatched(m)) return false;
    if (prefs.show === "unseen" && store.isWatched(m)) return false;
    if (prefs.show === "attention" && !needsAttention(m)) return false;
    return score(m) > 0;
  });
  const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  const seenKey = (m) => store.lastWatched(m) ?? (store.isWatched(m) ? "0" : "");
  const cmp = {
    title: byTitle,
    year: (a, b) => (b.year ?? 0) - (a.year ?? 0) || byTitle(a, b),
    added: (a, b) => (b.added_at ?? "").localeCompare(a.added_at ?? "") || byTitle(a, b),
    // most recently watched first, never-watched last
    watched: (a, b) => seenKey(b).localeCompare(seenKey(a)) || byTitle(a, b),
    // shortest first — "what fits in tonight" is the usual question
    runtime: (a, b) => (a.runtime ?? 1e9) - (b.runtime ?? 1e9) || byTitle(a, b),
    // "genres" isn't a sort — it's a grouping (see buildGroups); within
    // each group, order by title same as everything else
    genres: byTitle,
  }[prefs.sort] ?? byTitle;
  const dir = prefs.sortDir === "reversed" ? -1 : 1;
  return out.sort((a, b) => dir * cmp(a, b));
}

const NO_GENRE = "(no genre)";

/** Split an already-sorted list into genre buckets, keyed by each movie's
 * first listed genre ("Action, Sci-Fi" groups under "Action") — a movie
 * with multiple genres only shows once, under the first. Groups sort
 * alphabetically (following the same reverse toggle as every other sort);
 * the no-genre bucket always sits last so it doesn't jump to the top when
 * reversed. Every other sort mode is "ungrouped": one bucket, no header. */
function buildGroups(list) {
  if (prefs.sort !== "genres") return [{ label: null, movies: list }];

  const groups = new Map();
  for (const m of list) {
    const key = genresOf(m)[0] || NO_GENRE;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const keys = [...groups.keys()]
    .filter((k) => k !== NO_GENRE)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  if (prefs.sortDir === "reversed") keys.reverse();
  if (groups.has(NO_GENRE)) keys.push(NO_GENRE);
  return keys.map((label) => ({ label, movies: groups.get(label) }));
}

const anyFilter = () =>
  prefs.format !== "all" || prefs.show !== "all" || filter.genre || filter.decade;

function clearFilters() {
  prefs.format = "all";
  prefs.show = "all";
  filter.genre = filter.decade = null;
  savePrefs();
  render();
}

// ------------------------------------------------------------ sidebar

let showAllGenres = false;

/** The filter sidebar, CLZ-style: every facet with its count. Counts are
 * over the whole shelf, not the current filter, so they read as facts
 * about the collection rather than shifting as you click. */
function renderSidebar() {
  const box = $("#filters");
  const frag = document.createDocumentFragment();

  const head = (label, clear) => {
    const h = el("div", "f-head", label);
    if (clear) {
      const b = el("button", null, "clear");
      b.addEventListener("click", clear);
      h.append(b);
    }
    frag.append(h);
  };
  const item = (label, n, pressed, onClick, cls) => {
    const b = el("button", `f-item${cls ? ` ${cls}` : ""}`);
    b.setAttribute("aria-pressed", String(pressed));
    b.append(el("span", null, label), el("span", "n", n === "" ? "" : String(n)));
    b.addEventListener("click", onClick);
    frag.append(b);
  };
  const setShow = (v) => () => {
    prefs.show = prefs.show === v ? "all" : v;
    savePrefs();
    render();
  };

  const seen = movies.filter(store.isWatched).length;
  const attention = movies.filter(needsAttention).length;
  head("shelf", anyFilter() ? clearFilters : null);
  item("everything", movies.length, prefs.show === "all" && !anyFilter(), clearFilters);
  item("unseen", movies.length - seen, prefs.show === "unseen", setShow("unseen"));
  item("seen", seen, prefs.show === "seen", setShow("seen"));
  item("needs attention", attention || "", prefs.show === "attention", setShow("attention"), "attention");

  head("format");
  for (const f of FORMATS_ORDER) {
    const n = movies.filter((m) => m.format === f).length;
    if (!n && prefs.format !== f) continue;
    item(f.toLowerCase(), n, prefs.format === f, () => {
      prefs.format = prefs.format === f ? "all" : f;
      savePrefs();
      render();
    });
  }

  const genres = new Map();
  for (const m of movies) for (const g of genresOf(m)) genres.set(g, (genres.get(g) ?? 0) + 1);
  if (genres.size) {
    head("genre");
    const sorted = [...genres].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const TOP = 10;
    const shown = showAllGenres ? sorted : sorted.slice(0, TOP);
    if (filter.genre && !shown.some(([g]) => g === filter.genre)) {
      shown.push(sorted.find(([g]) => g === filter.genre) ?? [filter.genre, 0]);
    }
    for (const [g, n] of shown) {
      item(g.toLowerCase(), n, filter.genre === g, () => {
        filter.genre = filter.genre === g ? null : g;
        render();
      });
    }
    if (sorted.length > TOP) {
      const more = el("button", "f-more", showAllGenres ? "fewer" : `all ${sorted.length} genres…`);
      more.addEventListener("click", () => {
        showAllGenres = !showAllGenres;
        renderSidebar();
      });
      frag.append(more);
    }
  }

  const decades = new Map();
  for (const m of movies) decades.set(decadeOf(m), (decades.get(decadeOf(m)) ?? 0) + 1);
  if (decades.size > 1) {
    head("decade");
    const keys = [...decades.keys()].sort((a, b) => (a === "no year") - (b === "no year") || b.localeCompare(a));
    for (const d of keys) {
      item(d, decades.get(d), filter.decade === d, () => {
        filter.decade = filter.decade === d ? null : d;
        render();
      });
    }
  }

  box.replaceChildren(frag);
}

const FORMATS_ORDER = ["4K", "Blu-ray", "DVD"];

// ------------------------------------------------------------ rendering

function render() {
  const list = visibleMovies();
  const grid = $("#grid");
  const rows = $("#list");
  const csv = $("#csv");
  const empty = $("#empty");

  grid.hidden = prefs.view !== "grid" || !list.length;
  rows.hidden = prefs.view !== "list" || !list.length;
  csv.hidden = prefs.view !== "csv" || !list.length;
  empty.hidden = !!list.length;
  if (!list.length) renderEmpty();

  const groups = buildGroups(list);
  visible = groups.flatMap((g) => g.movies);
  const callbacks = {
    onOpen: (m) => selectMovie(m),
    onDouble: (m) => openEdit(m),
    onContext: showContextMenu,
    selectedId,
  };
  if (prefs.view === "grid") renderGrid(grid, groups, callbacks);
  else if (prefs.view === "list") renderList(rows, groups, callbacks);
  else {
    renderCsv(csv, groups, {
      onContext: showContextMenu,
      // editing writes straight through
      onEdit: saveCell,
      onOpenRow: selectMovie,
      onOpenWatches: (m) => openEdit(m, { focus: "watches" }),
    });
  }

  for (const b of document.querySelectorAll("[data-view]")) {
    b.setAttribute("aria-pressed", String(b.dataset.view === prefs.view));
  }
  $("#grid-size").hidden = prefs.view !== "grid";

  $("#count").textContent =
    list.length === movies.length
      ? `${movies.length} title${movies.length === 1 ? "" : "s"}`
      : `${list.length} of ${movies.length}`;

  renderSidebar();
  // the pane follows the data (an edit, a phone scan's enrichment) but not
  // the filters — narrowing the grid shouldn't throw away what you're reading
  if (selectedId != null) {
    const m = movies.find((mv) => mv.id === selectedId);
    if (m) renderDetail(m);
    else closeDetail();
  }
}

function renderEmpty() {
  const actions = $("#empty-actions");
  actions.replaceChildren();
  const button = (label, fn, primary) => {
    const b = el("button", primary ? "primary" : null, label);
    b.addEventListener("click", fn);
    actions.append(b);
  };
  if (!movies.length) {
    $("#empty-message").textContent =
      "nothing here yet. scan a disc with your phone, or add one by hand.";
    button("add a movie", () => openAdd(), true);
    button("phone scanning…", () => openPanel("scan"));
  } else {
    $("#empty-message").textContent = query
      ? `nothing on the shelf matches “${query}”.`
      : "nothing matches these filters.";
    if (anyFilter()) button("clear filters", clearFilters, true);
    if (query) {
      button(`add “${query}”…`, () => openAdd({ title: query }), !anyFilter());
    }
  }
}

/** Commit one csv-view cell edit. Numeric columns take a blank as "unset"
 * rather than 0, and a junk number is dropped instead of stored. */
async function saveCell(movie, col, value) {
  if (col.type === "number") {
    const n = Number(value);
    movie[col.field] = value && Number.isFinite(n) ? n : null;
  } else if (col.field === "notes") {
    movie.notes = value;
  } else {
    movie[col.field] = value || null;
  }
  await store.updateMovie(movie);
  // no re-render on purpose: the cell already shows the new text, and
  // rebuilding the sheet would throw away your place in it
  toast(`saved ${col.label} — ${movie.title}`);
}

/** Add a viewing to a movie's history, newest first. A blank date means
 * "seen it, don't know when" and is only ever kept on its own. */
function addWatch(movie, date, note, images = []) {
  const watches = (movie.watches ?? []).filter((w) => w.date || w.note || w.images?.length);
  const same = date && watches.find((w) => w.date === date);
  if (same) {
    // logging the same day twice adds to that day's entry, not a duplicate
    if (note) same.note = same.note ? `${same.note}\n${note}` : note;
    if (images.length) same.images = [...(same.images ?? []), ...images];
  } else {
    watches.push({ date: date || null, note: note || null, images });
  }
  movie.watches = store.sortWatches(watches);
  movie.last_watched = store.lastWatched(movie);
}

async function logWatchToday(movie) {
  addWatch(movie, todayIso(), null);
  await store.updateMovie(movie);
  toast(`logged a watch of “${movie.title}”`);
  render();
}

/** A watch with no date and no note — "seen it, don't know when". */
const onlyUndated = (movie) =>
  movie.watches?.length === 1 &&
  !movie.watches[0].date &&
  !movie.watches[0].note &&
  !movie.watches[0].images?.length;

/** The quick way through a shelf of things you've seen at some point:
 * `w` (or the context menu) marks an unseen movie seen without inventing a
 * date, and pressing it again takes that back. A movie with real dated
 * history is left alone — removing those is the edit dialog's job. */
async function toggleSeen(movie) {
  if (!movie.watches?.length) {
    addWatch(movie, null, null);
    toast(`marked “${movie.title}” as seen — w again to undo`);
  } else if (onlyUndated(movie)) {
    movie.watches = [];
    movie.last_watched = null;
    toast(`marked “${movie.title}” as not seen`);
  } else {
    toast("already has a watch history — edit it from watch history…");
    return;
  }
  await store.updateMovie(movie);
  render();
}

// ------------------------------------------------------------ details pane

function currentContainer() {
  return $(`#${prefs.view}`);
}

/** Select a movie: mark it in the view and show it in the details pane. */
function selectMovie(movie, { scroll = false } = {}) {
  selectedId = movie.id;
  const node = markSelected(currentContainer(), movie.id);
  if (scroll) node?.scrollIntoView({ block: "nearest" });
  renderDetail(movie);
}

function closeDetail() {
  selectedId = null;
  $("#detail").hidden = true;
  markSelected(currentContainer(), null);
}

/** ← / → through whatever is on screen, in on-screen order. */
function stepSelection(delta) {
  if (!visible.length) return;
  const i = visible.findIndex((m) => m.id === selectedId);
  const next = i < 0 ? (delta > 0 ? 0 : visible.length - 1) : i + delta;
  if (next >= 0 && next < visible.length) selectMovie(visible[next], { scroll: true });
}

/** ↑/↓ in the grid: to the card in the next/previous row that sits most
 * nearly above/below the selected one. Rows are read off the actual
 * layout, not a stored column count, so this follows the window width,
 * the cover-size slider and the genre grouping's short rows without
 * having to be told about any of them. */
function stepRow(dir) {
  const grid = $("#grid");
  const i = visible.findIndex((m) => m.id === selectedId);
  const card = (j) => grid.querySelector(`.card[data-id="${visible[j].id}"]`);
  const cur = i >= 0 && card(i)?.getBoundingClientRect();
  if (!cur) return false; // nothing selected: let the arrow scroll the page
  const curX = cur.left + cur.width / 2;
  let rowTop = null;
  let best = -1;
  let bestDist = Infinity;
  for (let j = i + dir; j >= 0 && j < visible.length; j += dir) {
    const r = card(j)?.getBoundingClientRect();
    if (!r) continue;
    if (Math.abs(r.top - cur.top) < 2) continue; // still the current row
    if (rowTop == null) rowTop = r.top;
    else if (Math.abs(r.top - rowTop) >= 2) break; // past the target row
    const d = Math.abs(r.left + r.width / 2 - curX);
    if (d < bestDist) (best = j), (bestDist = d);
  }
  if (best >= 0) selectMovie(visible[best], { scroll: true });
}

function renderDetail(movie) {
  const pane = $("#detail");
  pane.hidden = false;
  const fmt = $("#detail-format");
  fmt.replaceChildren(el("span", `badge f${movie.format}`, movie.format));

  const body = $("#detail-body");
  const frag = document.createDocumentFragment();

  const art = el("div", "d-art");
  art.append(posterEl(movie, "full"));
  frag.append(art);

  frag.append(el("div", "d-title", movie.title));
  frag.append(
    el(
      "div",
      "d-meta",
      [movie.year, movie.runtime && `${movie.runtime} min`, movie.director].filter(Boolean).join(" · "),
    ),
  );

  const actions = el("div", "d-actions");
  const action = (icon, label, title, fn, cls) => {
    const b = el("button", cls);
    b.innerHTML = icon;
    b.append(label);
    b.title = title;
    b.addEventListener("click", fn);
    actions.append(b);
  };
  action(ICON.edit, "edit", "edit (e, or double-click)", () => openEdit(movie));
  action(ICON.cover, isUnknown(movie) ? "identify" : "find cover", "look it up again (c)", () =>
    openEdit(movie, { focus: "find" }),
  );
  action(ICON.watch, "watched today", "log a watch dated today", () => logWatchToday(movie));
  action(ICON.out, "wikipedia", "look it up on wikipedia (i)", () => store.openUrl(wikipediaUrl(movie)));
  action(ICON.out, "imdb", "search imdb in the browser", () => store.openUrl(imdbUrl(movie)));
  action(ICON.out, "web", "search the web for it", () => store.openUrl(webUrl(movie)));
  frag.append(actions);

  const watches = movie.watches ?? [];
  const last = store.lastWatched(movie);
  frag.append(
    el(
      "div",
      `d-seen${watches.length ? "" : " unseen"}`,
      watches.length
        ? `seen${watches.length > 1 ? ` ${watches.length}×` : ""}${last ? ` — last ${last}` : ""}`
        : "not seen yet",
    ),
  );

  const section = (label, node) => {
    const s = el("div", "d-sec");
    s.append(el("div", "d-label", label), node);
    frag.append(s);
  };
  if (movie.overview) section("overview", el("div", "d-text", movie.overview));
  if (movie.cast) section("cast", el("div", "d-text", movie.cast));
  if (movie.notes) section("notes", el("div", "d-text", movie.notes));
  const hasExtras = (w) => w.note || w.images?.length;
  if (watches.some((w) => w.date || hasExtras(w)) && (watches.length > 1 || hasExtras(watches[0]))) {
    const ul = el("ul", "d-watches");
    for (const w of watches) {
      const li = el("li");
      const what = el("div", "what");
      if (w.note) what.append(el("div", "note", w.note));
      if (w.images?.length) what.append(pictureStrip(w.images));
      li.append(el("span", "when", w.date ?? "date unknown"), what);
      ul.append(li);
    }
    section("watch history", ul);
  }

  const facts = el("dl", "d-facts");
  const fact = (k, v) => v && facts.append(el("dt", null, k), el("dd", null, String(v)));
  fact("genres", movie.genres);
  fact("writer", movie.writer);
  fact("music", movie.composer);
  fact("cinematography", movie.cinematographer);
  fact("studio", movie.studio);
  fact("barcode", movie.barcode);
  fact("added", movie.added_at?.slice(0, 10));
  if (facts.childElementCount) section("details", facts);

  body.replaceChildren(frag);
  body.scrollTop = 0;
}

// ------------------------------------------------------------ add / edit

const dlgMovie = $("#dlg-movie");
const form = $("#movie-form");
const CREW = ["cast", "writer", "composer", "cinematographer", "studio"];
const FIELDS = ["barcode", "title", "year", "format", "director", "runtime", "genres", "poster", "overview", ...CREW, "notes"];
/** Selectable disc formats — anything else on an old row (or a stray value
 * from an import) falls back to blu-ray in the edit dialog. */
const FORMATS = ["Blu-ray", "4K", "DVD"];

/** Let a textarea grow with what's typed into it instead of scrolling a
 * two-line slot — notes get long. */
function autoGrow(ta) {
  ta.style.height = "auto";
  ta.style.height = `${ta.scrollHeight + 2}px`;
}

/** Pasting or dropping pictures into `target` saves them (see
 * save_note_image) and hands the filenames to `onAdd`. Text pastes are
 * left alone. */
function acceptPictures(target, onAdd) {
  const take = async (files, e) => {
    const pics = files.filter((f) => f && f.type.startsWith("image/"));
    if (!pics.length) return;
    e.preventDefault();
    try {
      const names = [];
      for (const f of pics) names.push(await store.saveNoteImage(f));
      onAdd(names);
      toast(`attached ${names.length} picture${names.length === 1 ? "" : "s"} — saved with the movie`);
    } catch (err) {
      toast(`couldn't attach that: ${err}`, true);
    }
  };
  target.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((i) => i.kind === "file")
      .map((i) => i.getAsFile());
    void take(files, e);
  });
  target.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === "file")) e.preventDefault();
  });
  target.addEventListener("drop", (e) => void take([...(e.dataTransfer?.files ?? [])], e));
}

/** A row of picture thumbnails: click opens the full picture in the
 * browser; ✕ (when `onRemove` is given) takes it off the watch. */
function pictureStrip(names, onRemove) {
  const strip = el("div", "watch-pics");
  for (const name of names) {
    const pic = el("div", "watch-pic");
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.src = store.noteImageUrl(name, "thumb");
    img.addEventListener("error", () => {
      if (!img.src.endsWith(store.noteImageUrl(name))) img.src = store.noteImageUrl(name);
    }, { once: true });
    img.title = "open the full picture";
    img.addEventListener("click", () => store.openUrl(store.noteImageUrl(name)));
    pic.append(img);
    if (onRemove) {
      const x = el("button", "watch-pic-del", "✕");
      x.type = "button";
      x.title = "remove this picture";
      x.addEventListener("click", () => onRemove(name));
      pic.append(x);
    }
    strip.append(pic);
  }
  return strip;
}

/** Render the editable watch history: one row per viewing, each with its
 * own note (editable in place — half of them get written down after the
 * fact) and a remove button. */
function renderWatchList() {
  const wrap = $("#watch-list");
  const frag = document.createDocumentFragment();
  for (const watch of editWatches) {
    const row = el("div", "watch-row");
    row.append(el("span", "watch-date", watch.date ?? "date unknown"));

    const body = el("div", "watch-body");
    const note = document.createElement("textarea");
    note.className = "watch-note";
    note.rows = 1;
    note.value = watch.note ?? "";
    note.placeholder = "add a note…";
    note.setAttribute("aria-label", "note for this watch");
    note.addEventListener("input", () => {
      watch.note = note.value.trim() || null;
      autoGrow(note);
    });
    acceptPictures(note, (names) => {
      watch.images = [...(watch.images ?? []), ...names];
      renderWatchList();
    });
    body.append(note);
    if (watch.images?.length) {
      body.append(
        pictureStrip(watch.images, (name) => {
          watch.images = watch.images.filter((n) => n !== name);
          renderWatchList();
        }),
      );
    }
    row.append(body);

    const del = el("button", "watch-del", "✕");
    del.type = "button";
    del.title = "remove this watch";
    del.addEventListener("click", () => {
      editWatches = editWatches.filter((w) => w !== watch);
      renderWatchList();
    });
    row.append(del);
    frag.append(row);
  }
  wrap.replaceChildren(frag);
  wrap.hidden = !editWatches.length;
  // size the notes once they're laid out — scrollHeight reads 0 while the
  // list (or the whole drawer, when this runs just before it opens) is
  // still hidden, so wait a frame
  requestAnimationFrame(() => {
    for (const ta of wrap.querySelectorAll("textarea")) autoGrow(ta);
  });

  const n = editWatches.length;
  $("#watch-summary").textContent = n
    ? `watched — ${n} time${n === 1 ? "" : "s"}`
    : "not watched yet";
}

/** Collapse/expand the search half of the dialog. It's the first thing you
 * want when adding a disc and the last thing you want when fixing a typo
 * on one you already have. */
function setFindOpen(open) {
  $("#find-section").classList.toggle("collapsed", !open);
  $("#find-toggle").setAttribute("aria-expanded", String(open));
}

function resetDialog() {
  form.reset();
  clearLookupUi();
  syncPosterPreview();
  // today is what "log it" almost always means; clearing the field is the
  // deliberate way to say "seen it, don't know when"
  $("#watch-date").value = todayIso();
  $("#watch-note").value = "";
  $("#watch-note").style.height = "";
  pendingPics = [];
  renderPending();
}

function openAdd(prefill = {}) {
  hideMenus();
  editing = null;
  resetDialog();
  $("#dlg-movie-title").textContent = "add movie";
  $("#btn-delete").hidden = true;
  editWatches = [];
  renderWatchList();
  for (const [k, v] of Object.entries(prefill)) {
    if (form.elements[k] && v != null) form.elements[k].value = v;
  }
  setFindOpen(true);
  $("#find-query").value = prefill.title ?? prefill.barcode ?? "";
  dlgMovie.showModal();
  $("#find-query").focus();
}

function openEdit(movie, { focus } = {}) {
  hideMenus();
  editing = movie;
  resetDialog();
  $("#dlg-movie-title").textContent = "edit movie";
  $("#btn-delete").hidden = false;
  for (const k of FIELDS) form.elements[k].value = movie[k] ?? "";
  form.elements.format.value = FORMATS.includes(movie.format) ? movie.format : "Blu-ray";
  editWatches = store.normalizeWatches(movie).map((w) => ({ ...w }));
  renderWatchList();
  // the record is what you came for when editing; searching is opt-in —
  // unless you came to find a cover / identify a scan, in which case the
  // search runs straight away (an unknown scan searches by its barcode,
  // since its "title" is just the barcode in a wrapper)
  setFindOpen(focus === "find");
  $("#find-query").value = isUnknown(movie) && movie.barcode ? movie.barcode : (movie.title ?? "");
  syncPosterPreview();
  dlgMovie.showModal();
  if (focus === "watches") {
    $("#watch-section").scrollIntoView({ block: "nearest" });
    $("#watch-date").focus();
  } else if (focus === "find") {
    $("#find-query").focus();
    void runFind();
  }
}

function formToMovie() {
  const f = form.elements;
  return {
    ...(editing ?? {}),
    barcode: f.barcode.value.trim() || null,
    title: f.title.value.trim(),
    year: f.year.value ? Number(f.year.value) : null,
    format: f.format.value,
    director: f.director.value.trim() || null,
    runtime: f.runtime.value ? Number(f.runtime.value) : null,
    genres: f.genres.value.trim() || null,
    poster: f.poster.value.trim() || null,
    overview: f.overview.value.trim() || null,
    ...Object.fromEntries(CREW.map((k) => [k, f[k].value.trim() || null])),
    notes: f.notes.value.trim(),
    watches: store.sortWatches(editWatches),
    last_watched: store.lastWatched({ watches: editWatches }),
  };
}

// Enter in either watch field logs the watch — it must not fall through to
// the form's submit and save the whole movie out from under you
$("#watch-date").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  $("#btn-add-watch").click();
});

// the new-watch note: a real text box (Enter is a new line), pictures
// pasted/dropped/picked wait in `pendingPics` until "log it"
let pendingPics = [];
function renderPending() {
  const wrap = $("#watch-pending");
  wrap.replaceChildren(
    ...(pendingPics.length
      ? pictureStrip(pendingPics, (name) => {
          pendingPics = pendingPics.filter((n) => n !== name);
          renderPending();
        }).childNodes
      : []),
  );
  wrap.hidden = !pendingPics.length;
}
$("#watch-note").addEventListener("input", (e) => autoGrow(e.target));
acceptPictures($("#watch-note"), (names) => {
  pendingPics.push(...names);
  renderPending();
});
$("#btn-watch-pic").addEventListener("click", () => $("#watch-pic-input").click());
$("#watch-pic-input").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  try {
    for (const f of files) pendingPics.push(await store.saveNoteImage(f));
    renderPending();
  } catch (err) {
    toast(`couldn't attach that: ${err}`, true);
  }
});

$("#btn-add-watch").addEventListener("click", () => {
  const field = $("#watch-date");
  const raw = field.value.trim();
  const date = parseDate(raw);
  if (raw && !date) {
    toast("that date doesn't parse — try yyyy-mm-dd", true);
    field.focus();
    return;
  }
  const note = $("#watch-note").value.trim();
  // a blank date is a real answer: "seen it, no idea when"
  const holder = { watches: editWatches };
  addWatch(holder, date, note, pendingPics);
  editWatches = holder.watches;
  field.value = todayIso();
  $("#watch-note").value = "";
  autoGrow($("#watch-note"));
  pendingPics = [];
  renderPending();
  renderWatchList();
});

/** The cover beside the entry fields. While the url is still the saved
 * one, show the locally cached copy (instant) rather than refetching it. */
function syncPosterPreview() {
  const url = form.elements.poster.value.trim();
  const img = $("#poster-preview");
  const cached =
    editing && url && url === editing.poster ? store.coverSources(editing, "full")[0] : null;
  img.hidden = !url;
  $("#poster-empty").hidden = !!url;
  if (url) img.src = cached ?? url;
}
$("#poster-preview").addEventListener("error", () => {
  $("#poster-preview").hidden = true;
  $("#poster-empty").hidden = false;
  $("#poster-empty").textContent = "can't load that image";
});
$("#poster-preview").addEventListener("load", () => ($("#poster-empty").textContent = "no cover"));
form.elements.poster.addEventListener("input", syncPosterPreview);

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  // a note written (or a picture attached) but never "logged" is a watch
  // you meant to record — saving shouldn't quietly throw it away
  if ($("#watch-note").value.trim() || pendingPics.length) {
    const before = editWatches.length;
    $("#btn-add-watch").click();
    if (editWatches.length === before && $("#watch-note").value.trim()) return; // date didn't parse
  }
  const movie = formToMovie();
  if (!movie.title) return;
  let saved = movie;
  if (editing) {
    await store.updateMovie(movie);
    toast(`updated “${movie.title}”`);
  } else {
    saved = await store.addMovie(movie);
    toast(`added “${movie.title}”`);
  }
  dlgMovie.close();
  if (saved?.id != null) selectedId = saved.id;
  await reload();
  // pull the poster into the local cover cache in the background; the
  // remote URL renders in the meantime
  void ensureCover(saved).then((changed) => changed && reload());
});

$("#btn-delete").addEventListener("click", async () => {
  if (!editing) return;
  if (!confirm(`Delete “${editing.title}”?`)) return;
  await store.deleteMovie(editing.id);
  toast(`deleted “${editing.title}”`);
  dlgMovie.close();
  await reload();
});

$("#btn-find").addEventListener("click", runFind);
$("#find-query").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    runFind();
  }
});
$("#find-toggle").addEventListener("click", () => {
  const opening = $("#find-section").classList.contains("collapsed");
  setFindOpen(opening);
  // opening it is asking for a search — run one rather than make you
  // press the button for the title that's already in the box
  if (opening && $("#art-results").hidden && $("#find-query").value.trim()) void runFind();
});

// ctrl+enter saves from anywhere in the drawer
dlgMovie.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    form.requestSubmit();
  }
});

// ------------------------------------------------- lookup & art search

// Every strip starts as one scrollable row and can be opened up — there are
// usually far more candidates than fit, and hunting for the exact edition
// you're holding is the whole point of this dialog.
const STRIP_ROW = 12; // candidates visible before "show all"
const POSTER_PAGE = 24; // posters revealed per "show more"

const emptyArt = () => ({
  bluray: [], // blu-ray.com hits (blu-ray/4k then dvd)
  blurayAll: false,
  tmdb: [], // tmdb title matches, appended page by page
  tmdbShown: 0,
  tmdbPage: 1,
  tmdbMore: false,
  posters: [], // every poster for one tmdb title
  postersShown: 0,
  postersFor: null, // tmdb id the poster strip belongs to
});
let art = emptyArt();

function clearLookupUi() {
  $("#lookup-status").hidden = true;
  $("#lookup-status").classList.remove("error");
  $("#art-results").hidden = true;
  $("#tmdb-empty").hidden = true;
  art = emptyArt();
  for (const group of ["bluray", "tmdb", "posters"]) {
    $(`#group-${group}`).hidden = true;
    $(`#cands-${group}`).replaceChildren();
    $(`#more-${group}`).hidden = true;
  }
}

function lookupStatus(text, isError = false) {
  const node = $("#lookup-status");
  node.hidden = false;
  node.textContent = text;
  node.classList.toggle("error", isError);
}

/** A barcode is 8+ digits and nothing else — no film is titled "024543".
 * Anything else in the box is a title to search for. One box beats two:
 * the old dialog had a barcode field and a title field side by side, and
 * which one to type in was never obvious. */
const looksLikeBarcode = (text) => /^\d{8,14}$/.test(text.replace(/[\s-]/g, ""));

async function runFind() {
  const raw = $("#find-query").value.trim();
  if (!raw) return;
  progress(true);
  try {
    if (looksLikeBarcode(raw)) await lookupByBarcode(raw.replace(/[\s-]/g, ""));
    else await runArtSearch();
  } finally {
    progress(null);
  }
}

/** Barcode → title, then straight on to the art search for that title. */
async function lookupByBarcode(code) {
  clearLookupUi();
  // the code is stored exactly as typed/scanned — leading zeros are part
  // of a real UPC; only the comparison strips them
  form.elements.barcode.value = code;

  const existing = findByBarcode(code, editing?.id);
  if (existing) {
    lookupStatus(`already on the shelf: “${existing.title}” — nothing to add`);
    return;
  }

  lookupStatus("looking up barcode…");
  let title = null;
  try {
    const hit = await lookupBarcode(code);
    if (hit.found) {
      title = cleanTitle(hit.title);
      if (!form.elements.title.value) form.elements.title.value = title;
      if (hit.format) form.elements.format.value = hit.format;
      if (hit.year && !form.elements.year.value) form.elements.year.value = hit.year;
      lookupStatus(`barcode is “${hit.title}”`);
    } else {
      lookupStatus("that barcode isn't in any product database — search by title instead", true);
    }
  } catch (err) {
    lookupStatus(err.message, true);
  }

  const q = title || form.elements.title.value.trim();
  if (q) {
    $("#find-query").value = q;
    await runArtSearch(true);
  } else {
    $("#find-query").select();
  }
}

/** Search blu-ray.com (box art, every disc section) and TMDB (posters +
 * details) in parallel and render both candidate strips. */
async function runArtSearch(keepStatus = false) {
  const q = $("#find-query").value.trim() || form.elements.title.value.trim();
  if (!q) return;
  // the barcode lookup's verdict ("found: …") is worth keeping on screen
  // while its follow-up art search runs, so carry it across the reset
  const node = $("#lookup-status");
  const status = keepStatus && !node.hidden ? node.textContent : "";
  const wasError = keepStatus && node.classList.contains("error");
  clearLookupUi();
  if (status) lookupStatus(status, wasError);
  $("#art-results").hidden = false;

  const notes = [];
  const [bd, tmdb] = await Promise.allSettled([
    searchBluray(q),
    searchTmdb(q, form.elements.year.value || undefined),
  ]);

  if (bd.status === "fulfilled" && bd.value.length) {
    // the disc you're holding first: hits matching the format currently in
    // the form float to the front (sort is stable, so relevance order
    // within each group survives)
    const fmt = form.elements.format.value;
    const rank = (hit) => (hit.format === fmt ? 0 : 1);
    art.bluray = bd.value.slice().sort((a, b) => rank(a) - rank(b));
    renderBluray();
  } else if (bd.status === "rejected") {
    notes.push(bd.reason.message);
  } else {
    notes.push("no box art matches on blu-ray.com");
  }

  if (tmdb.status === "fulfilled" && tmdb.value.length) {
    art.tmdb = tmdb.value;
    art.tmdbShown = 0;
    art.tmdbPage = 1;
    art.tmdbMore = tmdb.value.length >= 20; // a full page — there's likely more
    renderTmdb();
  } else {
    // step 1 stays on screen with the reason in it — an empty gap under
    // "pick the title" reads like the search is still running
    const why =
      tmdb.status === "rejected"
        ? tmdb.reason.message
        : (await tmdbKey())
          ? "no matches on tmdb — the fields below are yours to fill in by hand."
          : "no tmdb key set, so there's nothing to pick here. add one under ⋯ → api keys, " +
            "or just type the details in below.";
    const empty = $("#tmdb-empty");
    empty.textContent = why;
    empty.hidden = false;
  }

  if (notes.length) {
    const before = status ? `${status} · ` : "";
    lookupStatus(before + notes.join(" · "), wasError);
  }
}

function candidateNode(thumb, lines, onPick) {
  const node = document.createElement("div");
  node.className = "candidate";
  node.append(posterEl(thumb));
  for (const line of lines) {
    const span = document.createElement("span");
    span.textContent = line;
    span.title = line;
    node.append(span);
  }
  node.addEventListener("click", () => {
    node.parentElement.querySelector(".selected")?.classList.remove("selected");
    node.classList.add("selected");
    onPick();
  });
  return node;
}

function blurayNode(r) {
  return candidateNode(
    { poster: r.cover, title: r.title },
    [r.title, [r.format.toLowerCase(), r.country, r.released].filter(Boolean).join(" · ")],
    () => {
      form.elements.poster.value = r.coverFull;
      syncPosterPreview();
      // the section a release is filed under says what disc this art is
      // for, so picking it settles the format too
      form.elements.format.value = r.format;
      if (!form.elements.title.value) {
        form.elements.title.value = cleanTitle(r.title).replace(/\s*\(\d{4}\)\s*$/, "");
      }
    },
  );
}

function renderBluray() {
  const wrap = $("#cands-bluray");
  const more = $("#more-bluray");
  $("#group-bluray").hidden = !art.bluray.length;
  const shown = art.blurayAll ? art.bluray : art.bluray.slice(0, STRIP_ROW);
  wrap.classList.toggle("wrapped", art.blurayAll);
  wrap.replaceChildren(...shown.map(blurayNode));
  more.hidden = art.bluray.length <= STRIP_ROW;
  more.textContent = art.blurayAll ? "show fewer" : `show all ${art.bluray.length}`;
}

$("#more-bluray").addEventListener("click", () => {
  art.blurayAll = !art.blurayAll;
  renderBluray();
});

function tmdbNode(c) {
  return candidateNode(
    { poster: c.poster, title: c.title },
    [c.year ? `${c.title} (${c.year})` : c.title],
    async () => {
      form.elements.title.value = c.title;
      if (c.year) form.elements.year.value = c.year;
      // only take the theatrical poster if no box art was chosen
      if (c.poster && !form.elements.poster.value) {
        form.elements.poster.value = c.poster;
        syncPosterPreview();
      }
      if (c.overview && !form.elements.overview.value) form.elements.overview.value = c.overview;
      // picking a title also opens up its full poster set — that's the pile
      // to dig through when none of the obvious covers is the right one
      void loadPosters(c);
      const extra = await tmdbDetails(c.tmdbId, c.mediaType);
      if (extra.director) form.elements.director.value = extra.director;
      if (extra.runtime) form.elements.runtime.value = extra.runtime;
      if (extra.genres) form.elements.genres.value = extra.genres;
      if (extra.overview) form.elements.overview.value = extra.overview;
      // a different title's crew must not linger: picking replaces them all
      for (const k of CREW) form.elements[k].value = extra[k] ?? "";
    },
  );
}

/** Append however many title matches aren't on screen yet. Appending (not
 * rebuilding) keeps whatever the user already picked highlighted. */
function renderTmdb() {
  const wrap = $("#cands-tmdb");
  const more = $("#more-tmdb");
  $("#group-tmdb").hidden = !art.tmdb.length;
  wrap.append(...art.tmdb.slice(art.tmdbShown).map(tmdbNode));
  art.tmdbShown = art.tmdb.length;
  // the first page stays a single sideways strip so step 2 is still on
  // screen under it; asking for more results is what opens it up
  wrap.classList.toggle("wrapped", art.tmdbPage > 1);
  more.hidden = !art.tmdbMore;
  more.textContent = "more results";
}

$("#more-tmdb").addEventListener("click", async () => {
  const q = $("#find-query").value.trim() || form.elements.title.value.trim();
  const page = art.tmdbPage + 1;
  let next = [];
  try {
    next = await searchTmdb(q, form.elements.year.value || undefined, page);
  } catch (err) {
    lookupStatus(err.message, true);
    return;
  }
  art.tmdbPage = page;
  art.tmdb = art.tmdb.concat(next);
  art.tmdbMore = next.length >= 20;
  renderTmdb();
});

/** Load every poster TMDB has for one title into its own strip. */
async function loadPosters(c) {
  $("#group-posters").hidden = false;
  $("#posters-for").textContent = c.title;
  $("#cands-posters").replaceChildren();
  $("#more-posters").hidden = true;
  art.posters = [];
  art.postersShown = 0;
  art.postersFor = c.tmdbId;
  let posters = [];
  try {
    posters = await tmdbPosters(c.tmdbId, c.mediaType);
  } catch (err) {
    lookupStatus(err.message, true);
  }
  // clicking through titles faster than TMDB answers: a stale response
  // must not pour someone else's posters into the strip
  if (art.postersFor !== c.tmdbId) return;
  art.posters = posters;
  if (!posters.length) $("#posters-for").textContent = `${c.title} — none on file`;
  renderPosters();
}

function renderPosters() {
  const wrap = $("#cands-posters");
  const more = $("#more-posters");
  const upto = Math.min(art.posters.length, art.postersShown + POSTER_PAGE);
  wrap.append(
    ...art.posters.slice(art.postersShown, upto).map((p) =>
      candidateNode({ poster: p.thumb, title: p.lang }, [`${p.lang} · ${p.width}px`], () => {
        form.elements.poster.value = p.full;
        syncPosterPreview();
      }),
    ),
  );
  art.postersShown = upto;
  const left = art.posters.length - art.postersShown;
  more.hidden = left <= 0;
  more.textContent = `show ${Math.min(left, POSTER_PAGE)} more (${left} left)`;
}

$("#more-posters").addEventListener("click", renderPosters);

// last resort: the manual hunt the app can't do for you. Opens a google
// image search in the real browser — copy the image address, paste it into
// the cover url field, and the preview picks it up.
$("#btn-art-google").addEventListener("click", () => {
  const q = [
    $("#find-query").value.trim() || form.elements.title.value.trim(),
    form.elements.year.value.trim(),
    form.elements.format.value === "4K" ? "4k uhd" : form.elements.format.value,
    "cover art",
  ]
    .filter(Boolean)
    .join(" ");
  store.openUrl(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q)}`);
  lookupStatus("right-click an image in the browser → copy image address, then paste it into “cover url” below");
});

// ------------------------------------------------------------ menus

const ctxMenu = $("#ctx-menu");
const moreMenu = $("#menu-more");

function hideMenus() {
  ctxMenu.hidden = true;
  moreMenu.hidden = true;
  $("#btn-more").setAttribute("aria-expanded", "false");
}

/** Show a .menu at (x, y), clamped inside the window. */
function placeMenu(menu, x, y) {
  menu.hidden = false;
  const { offsetWidth: w, offsetHeight: h } = menu;
  menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - w - 6))}px`;
  menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - h - 6))}px`;
}

// Right-click on a movie (long-press on touch — views.js translates it).
function showContextMenu(movie, x, y) {
  hideMenus();
  ctxMenu.replaceChildren();
  const item = (label, fn, cls) => {
    const btn = el("button", cls, label);
    btn.setAttribute("role", "menuitem");
    btn.addEventListener("click", () => {
      hideMenus();
      fn();
    });
    ctxMenu.append(btn);
  };
  const sep = () => ctxMenu.append(el("hr"));

  item("details", () => selectMovie(movie));
  item("edit…", () => openEdit(movie));
  item(isUnknown(movie) ? "identify…" : "find a better cover…", () => openEdit(movie, { focus: "find" }));
  sep();
  item("log a watch today", () => logWatchToday(movie));
  if (!movie.watches?.length) item("mark as seen (no date)", () => toggleSeen(movie));
  else if (onlyUndated(movie)) item("mark as not seen", () => toggleSeen(movie));
  item("watch history…", () => openEdit(movie, { focus: "watches" }));
  sep();
  item(movie.rounded ? "square the top corners" : "round the top corners", async () => {
    movie.rounded = !movie.rounded;
    await store.updateMovie(movie);
    render();
  });
  item("open wikipedia ↗", () => store.openUrl(wikipediaUrl(movie)));
  item("open imdb ↗", () => store.openUrl(imdbUrl(movie)));
  item("search the web ↗", () => store.openUrl(webUrl(movie)));
  sep();
  item(
    "delete…",
    async () => {
      if (!confirm(`Delete “${movie.title}”?`)) return;
      await store.deleteMovie(movie.id);
      toast(`deleted “${movie.title}”`);
      await reload();
    },
    "danger",
  );

  placeMenu(ctxMenu, x, y);
}

function syncThemeList() {
  const current = Theme.get();
  for (const b of $("#theme-list").children) {
    b.setAttribute("aria-checked", String(b.dataset.theme === current));
  }
  $("#theme-name").textContent = Theme.THEMES.find(([id]) => id === current)?.[1] ?? current;
}

function toggleMoreMenu() {
  if (!moreMenu.hidden) return hideMenus();
  hideMenus();
  $("#about-line").textContent = `shelf · ${movies.length} titles`;
  syncThemeList();
  $("#theme-list").hidden = true;
  $("#theme-toggle").setAttribute("aria-expanded", "false");
  const r = $("#btn-more").getBoundingClientRect();
  moreMenu.hidden = false;
  placeMenu(moreMenu, r.right - moreMenu.offsetWidth, r.bottom + 4);
  $("#btn-more").setAttribute("aria-expanded", "true");
}

const COMMANDS = {
  publish: () => doPublish(),
  fetch: () => fetchMissing(),
  night: () => movieNight(),
  stats: () => openPanel("stats"),
  scan: () => openPanel("scan"),
  keys: () => openPanel("keys"),
  publishing: () => openPanel("publishing"),
  backup: () => doExport(),
  restore: () => doImport(),
  csv: () => doExportCsv(),
  shortcuts: () => $("#dlg-keys").showModal(),
};

// ------------------------------------------------------------ tools drawer

const dlgPanel = $("#dlg-panel");

/** One drawer for the stats page and the one-time setup screens; `name`
 * picks which section shows. */
async function openPanel(name) {
  hideMenus();
  for (const s of dlgPanel.querySelectorAll(".panel-section")) {
    s.hidden = s.id !== `section-${name}`;
  }
  $("#panel-title").textContent = $(`#section-${name}`).dataset.title;
  if (name === "stats") renderStats();
  if (name === "keys") {
    $("#tmdb-key").value = (await store.getSetting("tmdb_key")) || "";
    $("#tmdb-key-status").textContent = "";
    $("#upcmdb-key").value = (await store.getSetting("upcmdb_key")) || "";
    $("#upcmdb-key-status").textContent = "";
  }
  if (name === "scan") await fillScanSection();
  if (name === "publishing") {
    const repoPath = await store.getSetting("repo_path");
    $("#repo-path-status").textContent = repoPath
      ? `publishing to ${repoPath}`
      : "no repo folder chosen yet — pick one before publishing.";
    $("#publish-status").textContent = "";
  }
  if (!dlgPanel.open) dlgPanel.showModal();
  dlgPanel.querySelector(".panel-body").scrollTop = 0;
}

// ------------------------------------------------------------ stats

/** Collection numbers, CLZ/Letterboxd-style: what's on the shelf, how much
 * of it you've actually watched, and where it clusters. Genre and director
 * rows are links into the matching filter. */
function renderStats() {
  const box = $("#section-stats");
  const frag = document.createDocumentFragment();
  const n = movies.length;
  const seen = movies.filter(store.isWatched);
  const minutes = (list) => list.reduce((t, m) => t + (m.runtime ?? 0), 0);
  const unseenHours = Math.round(minutes(movies.filter((m) => !store.isWatched(m))) / 60);
  const year = String(new Date().getFullYear());
  const allWatches = movies.flatMap((m) => (m.watches ?? []).map((w) => ({ m, w })));
  const thisYear = allWatches.filter(({ w }) => w.date?.startsWith(year)).length;

  const tiles = el("div", "stat-tiles");
  const tile = (value, label) => {
    const t = el("div", "stat-tile");
    t.append(el("b", null, String(value)), el("span", null, label));
    tiles.append(t);
  };
  tile(n, "titles");
  for (const f of FORMATS_ORDER) tile(movies.filter((m) => m.format === f).length, f.toLowerCase());
  tile(`${n ? Math.round((seen.length / n) * 100) : 0}%`, `seen (${seen.length})`);
  tile(unseenHours, "hours unseen");
  tile(thisYear, `watches in ${year}`);
  frag.append(tiles);

  const bars = (title, rows, onPick) => {
    if (!rows.length) return;
    frag.append(el("div", "stat-h", title));
    const grid = el("div", "bars");
    const max = Math.max(...rows.map(([, v]) => v));
    for (const [label, v] of rows) {
      const name = onPick ? el("button", null, label) : el("span", null, label);
      if (onPick) name.addEventListener("click", () => onPick(label));
      const bar = el("div", "bar");
      const fill = el("i");
      fill.style.width = `${(v / max) * 100}%`;
      bar.append(fill);
      grid.append(name, bar, el("span", "v", String(v)));
    }
    frag.append(grid);
  };
  const tally = (pick) => {
    const map = new Map();
    for (const m of movies) for (const k of pick(m)) map.set(k, (map.get(k) ?? 0) + 1);
    return [...map].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  };

  const decades = tally((m) => (m.year ? [decadeOf(m)] : [])).sort((a, b) => a[0].localeCompare(b[0]));
  bars("by decade", decades, (d) => {
    clearFilters();
    filter.decade = d;
    dlgPanel.close();
    render();
  });
  bars("top genres", tally(genresOf).slice(0, 10), (g) => {
    clearFilters();
    filter.genre = g;
    dlgPanel.close();
    render();
  });
  const directors = tally((m) => (m.director ? [m.director] : [])).filter(([, v]) => v > 1);
  bars("most-collected directors", directors.slice(0, 10), (d) => {
    clearFilters();
    $("#search").value = query = d;
    searchUi.sync();
    dlgPanel.close();
    render();
  });

  const recent = allWatches
    .filter(({ w }) => w.date)
    .sort((a, b) => b.w.date.localeCompare(a.w.date))
    .slice(0, 10);
  if (recent.length) {
    frag.append(el("div", "stat-h", "recently watched"));
    const ul = el("ul", "recent-watches");
    for (const { m, w } of recent) {
      const li = el("li");
      const title = el("button", "link", m.title);
      title.addEventListener("click", () => {
        dlgPanel.close();
        selectMovie(m);
      });
      li.append(el("span", "when", w.date), title);
      ul.append(li);
    }
    frag.append(ul);
  }

  box.replaceChildren(frag);
}

// ------------------------------------------------------------ setup screens

/** The scan address, plus the troubleshooting notes that only make sense
 * once you can see which address this machine actually offers. */
async function fillScanSection() {
  try {
    const { ip, host, tailscaleHost, tailscaleIp, port, token } = await store.scanServerInfo();
    // preference order: tailscale MagicDNS name (works over the tailnet
    // from any network the phone is on, not just this wifi, and doesn't
    // drift with dhcp) > mDNS .local name (same-wifi only, but no app
    // needed) > raw LAN IP (same-wifi only, and drifts with dhcp)
    const addr = tailscaleHost ?? host ?? ip;
    $("#scan-url").textContent = `http://${addr}:${port}/scan?token=${token}&code=`;

    const notes = [];
    if (tailscaleHost) {
      notes.push(
        `this is a tailscale address, so scanning works from any network — but the phone ` +
          `needs the Tailscale app installed, signed into the same tailnet, and connected.`,
      );
    } else {
      notes.push(
        `phone and desktop have to be on the same wi-fi for this address to resolve. ` +
          `installing tailscale on both and signing in gives you an address that works ` +
          `anywhere, including on cell data.`,
      );
    }
    notes.push(
      `check the connection by opening http://${addr}:${port}/ in the phone's browser — ` +
        `it should answer "shelf is listening".`,
    );
    if (tailscaleIp && tailscaleIp !== addr) {
      notes.push(`if the name doesn't resolve, the raw address ${tailscaleIp} works too.`);
    }
    notes.push(
      `if it times out, the desktop firewall is probably closed. on fedora: ` +
        `sudo firewall-cmd --permanent --add-port=${port}/tcp && sudo firewall-cmd --reload`,
    );
    notes.push(`this machine is listening on ${ip}:${port}.`);
    $("#scan-diagnostics").textContent = notes.join(" ");
  } catch (e) {
    $("#scan-url").textContent = "unavailable";
    $("#scan-diagnostics").textContent = `the scan server didn't start: ${e}`;
  }
}

async function setRepoFolder() {
  const path = await store.pickRepoFolder();
  if (!path) return;
  $("#repo-path-status").textContent = `publishing to ${path}`;
  toast("repo folder set");
}

let publishing = false;

async function doPublish() {
  hideMenus();
  if (publishing) return;
  if (!(await store.getSetting("repo_path"))) {
    await openPanel("publishing");
    toast("choose the repo folder first", true);
    return;
  }
  publishing = true;
  $("#btn-publish").disabled = true;
  $("#publish-status").textContent = "publishing…";
  progress(true);
  toast("publishing…", false, 60000);
  try {
    const result = await store.publish();
    $("#publish-status").textContent = result;
    toast(result);
  } catch (err) {
    $("#publish-status").textContent = String(err);
    toast(`publish failed: ${err}`, true);
  } finally {
    publishing = false;
    $("#btn-publish").disabled = false;
    progress(null);
  }
}

async function saveKey() {
  const key = $("#tmdb-key").value.trim();
  await store.setSetting("tmdb_key", key);
  const status = $("#tmdb-key-status");
  if (!key) {
    status.textContent = "key cleared";
    return;
  }
  status.textContent = "checking key…";
  try {
    status.textContent = (await testTmdbKey(key))
      ? "✓ key works — posters & details enabled"
      : "✗ tmdb rejected that key";
  } catch {
    status.textContent = "couldn't reach tmdb to verify (saved anyway)";
  }
}

async function saveUpcmdbKey() {
  const key = $("#upcmdb-key").value.trim();
  await store.setSetting("upcmdb_key", key);
  $("#upcmdb-key-status").textContent = key ? "key saved" : "key cleared";
}

function initMenus() {
  $("#btn-more").addEventListener("click", toggleMoreMenu);
  moreMenu.addEventListener("click", (e) => {
    const cmd = e.target.closest("button[data-cmd]")?.dataset.cmd;
    if (!cmd) return;
    hideMenus();
    void COMMANDS[cmd]?.();
  });
  const themeList = $("#theme-list");
  for (const [id, name] of Theme.THEMES) {
    const b = el("button", null, name);
    b.dataset.theme = id;
    b.setAttribute("role", "menuitemradio");
    themeList.append(b);
  }
  // clicking a theme applies it and leaves the menu open, so you can click
  // down the list and watch the app change
  themeList.addEventListener("click", (e) => {
    const id = e.target.closest("button[data-theme]")?.dataset.theme;
    if (!id) return;
    Theme.set(id);
    syncThemeList();
  });
  $("#theme-toggle").addEventListener("click", () => {
    themeList.hidden = !themeList.hidden;
    $("#theme-toggle").setAttribute("aria-expanded", String(!themeList.hidden));
    // the list makes the menu taller — keep it inside the window
    const r = $("#btn-more").getBoundingClientRect();
    placeMenu(moreMenu, r.right - moreMenu.offsetWidth, r.bottom + 4);
  });

  window.addEventListener("pointerdown", (e) => {
    if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) ctxMenu.hidden = true;
    if (!moreMenu.hidden && !moreMenu.contains(e.target) && !$("#btn-more").contains(e.target)) {
      hideMenus();
    }
  });
  $("#collection").addEventListener("scroll", () => (ctxMenu.hidden = true), { passive: true });
  window.addEventListener("resize", hideMenus);
  window.addEventListener("blur", hideMenus);

  $("#btn-set-repo").addEventListener("click", setRepoFolder);
  $("#btn-publish").addEventListener("click", doPublish);
  $("#btn-copy-scan-url").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("#scan-url").textContent);
      toast("scan address copied");
    } catch {
      // clipboard blocked — the address is selectable on screen anyway
      toast("couldn't copy — select the address and copy it by hand", true);
    }
  });
  $("#btn-save-key").addEventListener("click", saveKey);
  $("#tmdb-key").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveKey();
    }
  });
  $("#btn-save-upcmdb-key").addEventListener("click", saveUpcmdbKey);
  $("#upcmdb-key").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveUpcmdbKey();
    }
  });
}

// ------------------------------------------------------------ window chrome

function initWindowChrome() {
  document.body.classList.add("tauri");
  const appWindow = window.__TAURI__.window.getCurrentWindow();
  $("#tb-min").addEventListener("click", () => void appWindow.minimize());
  $("#tb-max").addEventListener("click", () => void appWindow.toggleMaximize());
  $("#tb-close").addEventListener("click", () => void appWindow.close());
  // double-clicking the empty toolbar maximizes, like a native title bar
  $("#toolbar").addEventListener("dblclick", (e) => {
    if (e.target.hasAttribute("data-tauri-drag-region")) void appWindow.toggleMaximize();
  });

  for (const grip of document.querySelectorAll(".grip")) {
    grip.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      void appWindow.startResizeDragging(grip.dataset.dir);
    });
  }

  const syncMaximized = async () =>
    document.body.classList.toggle("maximized", await appWindow.isMaximized());
  void appWindow.onResized(() => void syncMaximized());
  void syncMaximized();

  // the window frame (app.css) brightens while this is the focused window
  const syncFocus = () => document.body.classList.toggle("focused", document.hasFocus());
  window.addEventListener("focus", syncFocus);
  window.addEventListener("blur", syncFocus);
  syncFocus();
}

// ------------------------------------------------------------ toolbar

function setView(view) {
  prefs.view = view;
  savePrefs();
  render();
}

function setSidebar(open) {
  prefs.sidebar = open;
  savePrefs();
  $("#sidebar").hidden = !open;
  $("#btn-sidebar").setAttribute("aria-pressed", String(open));
}

/** Suggestions/clear/recents on the toolbar search (suggest.js). Set up
 * in initToolbar — before its own keydown handler, which the suggestion
 * list pre-empts while it's open. */
let searchUi = { sync() {}, remember() {}, close() {} };

function initToolbar() {
  searchUi = attachSuggest($("#search"), {
    getMovies: () => movies,
    recentKey: "shelf.recentSearches",
    onChange: () => {
      query = $("#search").value;
      render();
    },
    onPickMovie: (m) => selectMovie(m, { scroll: true }),
  });

  // a re-render re-lays-out every visible card; at a few hundred titles
  // that's slower than someone types, so let the keystrokes settle first
  let searchTimer = 0;
  $("#search").addEventListener("input", (e) => {
    query = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 120);
  });
  $("#search").addEventListener("keydown", (e) => {
    if (e.key === "Escape" && e.target.value) {
      e.stopPropagation();
      e.target.value = query = "";
      searchUi.sync();
      render();
    } else if (e.key === "Enter" && visible.length) {
      // enter jumps to the first hit
      selectMovie(visible[0], { scroll: true });
    }
  });

  const sort = $("#sort");
  sort.value = prefs.sort;
  sort.addEventListener("change", () => {
    prefs.sort = sort.value;
    savePrefs();
    render();
  });

  const sortDir = $("#btn-sort-dir");
  const syncSortDir = () => sortDir.classList.toggle("reversed", prefs.sortDir === "reversed");
  syncSortDir();
  sortDir.addEventListener("click", () => {
    prefs.sortDir = prefs.sortDir === "reversed" ? "normal" : "reversed";
    syncSortDir();
    savePrefs();
    render();
  });

  // grid view is about the art — the slider just scales the covers, and
  // the card text follows via the --card-min token (see css/app.css)
  const size = $("#grid-size");
  size.value = prefs.gridSize;
  const applyGridSize = () => $("#grid").style.setProperty("--card-min", `${prefs.gridSize}px`);
  applyGridSize();
  size.addEventListener("input", () => {
    prefs.gridSize = Number(size.value);
    applyGridSize();
    savePrefs();
  });

  for (const b of document.querySelectorAll("[data-view]")) {
    b.addEventListener("click", () => setView(b.dataset.view));
  }

  setSidebar(prefs.sidebar !== false);
  $("#btn-sidebar").addEventListener("click", () => setSidebar($("#sidebar").hidden));
  $("#btn-add").addEventListener("click", () => openAdd());
  $("#btn-night").addEventListener("click", movieNight);
  $("#detail-close").addEventListener("click", closeDetail);
}

function initShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!ctxMenu.hidden || !moreMenu.hidden) return hideMenus();
    }
    if (document.querySelector("dialog[open]")) return;
    const typing =
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      e.target instanceof HTMLSelectElement;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      $("#search").focus();
      $("#search").select();
      return;
    }
    if (e.key === "F4") {
      e.preventDefault();
      setSidebar($("#sidebar").hidden);
      return;
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    // a focused button owns its own Enter
    if (e.key === "Enter" && e.target instanceof HTMLButtonElement) return;

    const selected = movies.find((m) => m.id === selectedId);
    const keys = {
      "/": () => $("#search").focus(),
      n: () => openAdd(),
      m: () => movieNight(),
      "?": () => $("#dlg-keys").showModal(),
      g: () => setView(VIEWS[(VIEWS.indexOf(prefs.view) + 1) % VIEWS.length]),
      1: () => setView("grid"),
      2: () => setView("list"),
      3: () => setView("csv"),
      ArrowRight: () => stepSelection(1),
      ArrowDown: () => (prefs.view === "grid" ? stepRow(1) : stepSelection(1)),
      ArrowLeft: () => stepSelection(-1),
      ArrowUp: () => (prefs.view === "grid" ? stepRow(-1) : stepSelection(-1)),
      e: () => selected && openEdit(selected),
      Enter: () => selected && openEdit(selected),
      c: () => selected && openEdit(selected, { focus: "find" }),
      w: () => selected && toggleSeen(selected),
      i: () => selected && store.openUrl(wikipediaUrl(selected)),
      Escape: () => {
        if (selectedId != null) closeDetail();
        else if (query) {
          $("#search").value = query = "";
          searchUi.sync();
          render();
        }
      },
    };
    const fn = keys[e.key];
    if (!fn) return;
    // arrow keys in the grid's up/down direction keep scrolling the page
    if (fn() === false) return;
    e.preventDefault();
  });
}

// ------------------------------------------------------------ boot

window.addEventListener("DOMContentLoaded", async () => {
  initWindowChrome();
  initToolbar();
  initMenus();
  initShortcuts();
  attachCalendar($("#watch-date"), $("#btn-watch-cal"));

  for (const btn of document.querySelectorAll("[data-close]")) {
    btn.addEventListener("click", () => closeDialog(btn));
  }
  // drawers close on a click outside them (on the backdrop)
  for (const d of document.querySelectorAll("dialog.drawer, dialog.dlg")) {
    d.addEventListener("mousedown", (e) => {
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) d.close();
    });
  }

  await reload();

  // phone scans land in SQLite from the Rust side; refresh, announce, and
  // immediately chase down box art/details so it doesn't sit bare until
  // the next manual "fetch missing" pass. Scans arrive in bursts during a
  // shelf-cataloging session, so the handlers are chained onto a queue —
  // each one reloads and re-renders the whole collection, and letting them
  // overlap made the UI stutter hard mid-batch.
  let scanChain = Promise.resolve();
  store.onPhoneScan((movie) => {
    scanChain = scanChain.then(async () => {
      await reload();
      toast(`scanned from phone: ${movie.title} [${movie.format}]`);

      const m = movies.find((mv) => mv.id === movie.id);
      if (!m) return;
      try {
        let changed = false;
        if (needsEnrichment(m)) {
          changed = await enrichMovie(m);
          if (changed) await store.updateMovie(m);
        }
        if (await ensureCover(m)) changed = true;
        if (changed) await reload();
      } catch {
        // best-effort — the movie is already on the shelf either way
      }
    });
  });
});
// ------------------------------------------------------------ movie night

const dlgNight = $("#dlg-night");
let nightPick = null;
let nightTimer = 0;

/** The pool respects the sidebar's format/genre/decade filters (so "a
 * horror film from the 80s" is two clicks), and by default only offers
 * things you haven't seen — the toggle opens it up to the whole shelf when
 * the point of the evening is a favourite, not a discovery. */
function nightCandidates() {
  const rewatch = $("#night-rewatch").checked;
  return movies.filter((m) => (rewatch || !store.isWatched(m)) && passesShelfFilters(m));
}

function movieNight() {
  hideMenus();
  $("#night-rewatch").checked = !!prefs.nightRewatch;
  const pool = nightCandidates();
  if (!pool.length) {
    toast(
      $("#night-rewatch").checked
        ? "nothing to pick from"
        : "you've seen everything — tick “include films you've already seen”",
      true,
    );
    return;
  }
  dlgNight.showModal();
  roll(pool);
}

$("#night-rewatch").addEventListener("change", () => {
  prefs.nightRewatch = $("#night-rewatch").checked;
  savePrefs();
  const pool = nightCandidates();
  if (pool.length) roll(pool);
  else toast("nothing to pick from with that filter", true);
});

function roll(pool) {
  clearInterval(nightTimer);
  const posterBox = $("#night-poster");
  posterBox.classList.add("rolling");
  $("#btn-night-watched").hidden = true;

  let ticks = 0;
  const total = 14;
  const spin = () => {
    const m = pool[Math.floor(Math.random() * pool.length)];
    posterBox.replaceChildren(posterEl(m, "full"));
    $("#night-title").textContent = m.title;
    $("#night-meta").textContent = [m.year, m.format, m.runtime && `${m.runtime} min`]
      .filter(Boolean)
      .join(" · ");
    if (++ticks >= total) {
      clearInterval(nightTimer);
      posterBox.classList.remove("rolling");
      nightPick = m;
      $("#btn-night-watched").hidden = false;
    }
  };
  spin();
  nightTimer = setInterval(spin, 110);
}

$("#btn-night-again").addEventListener("click", () => {
  const pool = nightCandidates();
  if (pool.length) roll(pool);
});

$("#btn-night-watched").addEventListener("click", async () => {
  if (!nightPick) return;
  addWatch(nightPick, todayIso(), null);
  await store.updateMovie(nightPick);
  toast(`logged a watch of “${nightPick.title}” — enjoy`);
  dlgNight.close();
  render();
});

dlgNight.addEventListener("close", () => clearInterval(nightTimer));

// ------------------------------------------------------------ import / export

async function doExport() {
  const json = await store.exportJson();
  const where = await saveTextFile(
    json,
    `shelf-backup-${todayIso()}.json`,
    "JSON",
    "json",
  );
  if (where) toast(`backed up to ${where}`);
}

/** The csv view's columns, as a file — for a spreadsheet, an insurance
 * inventory, or anything that isn't this app. */
async function doExportCsv() {
  const csv = toCsv(visibleMovies());
  const where = await saveTextFile(csv, `shelf-${todayIso()}.csv`, "CSV", "csv");
  if (where) toast(`exported ${where}`);
}

/** Native save dialog; returns the chosen path, or null if cancelled. */
async function saveTextFile(text, name, filterName, ext) {
  const path = await window.__TAURI__.dialog.save({
    defaultPath: name,
    filters: [{ name: filterName, extensions: [ext] }],
  });
  if (!path) return null;
  await window.__TAURI__.core.invoke("write_file", { path, contents: text });
  return path;
}

async function doImport() {
  const path = await window.__TAURI__.dialog.open({
    multiple: false,
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (!path) return;
  const text = await window.__TAURI__.core.invoke("read_file", { path });
  await finishImport(text);
}

async function finishImport(text) {
  try {
    const { added, skipped } = await store.importJson(text);
    toast(`imported ${added} new, skipped ${skipped} already on the shelf`);
    await reload();
  } catch (err) {
    toast(`import failed: ${err.message}`, true);
  }
}

// -------------------------------------------------- bulk enrichment

// cast and studio stand in for the whole crew set (tmdbDetails fills them
// together; studio is the newest, so older entries still get a pass)
const needsEnrichment = (m) => !m.poster || !m.director || !m.genres || !m.cast || !m.studio;
const needsCover = (m) => store.isTauri && !!m.poster && !m.cover;

// Covers saved before blu-ray.com's `_front` art was used point at the
// `_large`/`_medium` thumbnails — 195px and 156px wide, visibly mushy on a
// grid card. The full-size scan is the same release, one filename apart.
const BLURAY_THUMB_RE =
  /^https:\/\/images\.static-bluray\.com\/movies\/(covers|dvdcovers)\/(\d+)_(?:medium|large)\.jpg/;
const needsUpgrade = (m) => BLURAY_THUMB_RE.test(m.poster ?? "");

/** Point a movie at the full-size blu-ray.com art. The cover cache keys on
 * the URL, so the next ensureCover() pulls down a fresh file by itself. */
function upgradePoster(m) {
  const hit = m.poster?.match(BLURAY_THUMB_RE);
  if (!hit) return false;
  m.poster = blurayCover(hit[2], "front", hit[1]);
  return true;
}

/** Desktop: make sure the movie's poster is downloaded into the local
 * cover cache (Rust updates the DB); syncs the in-memory movie and
 * returns whether anything changed. Best-effort — the remote URL keeps
 * rendering if the host is down. */
async function ensureCover(m) {
  if (!store.isTauri || !m.id) return false;
  try {
    const cover = (await store.cacheCover(m.id)) ?? null;
    if (cover !== (m.cover ?? null)) {
      m.cover = cover;
      return true;
    }
  } catch {
    // offline or a dead image host — nothing to do, poster still works
  }
  return false;
}

/** Fill in one movie's missing poster/details in place: box art from
 * blu-ray.com, details from TMDB, first plausible match wins. Returns
 * whether anything changed. */
async function enrichMovie(m) {
  let changed = false;

  if (!m.poster) {
    try {
      const covers = await searchBluray(m.title);
      const best = covers.find((c) => c.format === m.format) ?? covers[0] ?? null;
      if (best) {
        m.poster = best.coverFull;
        changed = true;
      }
    } catch {
      // blu-ray.com down/blocked — TMDB below may still cover us
    }
  }

  if (needsEnrichment(m)) {
    try {
      const hits = await searchTmdb(m.title, m.year ?? undefined);
      const hit = hits.find((h) => !m.year || h.year === m.year) ?? hits[0] ?? null;
      if (hit) {
        const extra = await tmdbDetails(hit.tmdbId, hit.mediaType);
        if (!m.poster && hit.poster) (m.poster = hit.poster), (changed = true);
        if (!m.year && hit.year) (m.year = hit.year), (changed = true);
        if (!m.director && extra.director) (m.director = extra.director), (changed = true);
        if (!m.runtime && extra.runtime) (m.runtime = extra.runtime), (changed = true);
        if (!m.genres && extra.genres) (m.genres = extra.genres), (changed = true);
        if (!m.overview && extra.overview) (m.overview = extra.overview), (changed = true);
        for (const k of CREW) if (!m[k] && extra[k]) (m[k] = extra[k]), (changed = true);
      }
    } catch {
      // no key / rate limit — keep going with what we have
    }
  }

  return changed;
}

/** Fill in missing posters/details across the collection, and download
 * every poster into the local cover cache. */
let fetching = false;

async function fetchMissing() {
  const needsWork = (m) => needsEnrichment(m) || needsCover(m) || needsUpgrade(m);
  const ids = movies.filter(needsWork).map((m) => m.id);
  if (!ids.length) {
    toast("nothing missing — the shelf is fully dressed");
    return;
  }
  if (fetching) return toast("already filling in — see the bar under the toolbar");
  fetching = true;
  let touched = 0;
  try {
    for (let i = 0; i < ids.length; i++) {
      // re-resolve from the live list each time, not the snapshot taken
      // above — a manual edit or phone scan mid-run reloads `movies` into
      // a new array/objects, and writing back our stale copy would
      // clobber whatever changed in the meantime (e.g. a cover you just
      // fixed by hand on one of the still-queued entries)
      const m = movies.find((mv) => mv.id === ids[i]);
      if (!m || !needsWork(m)) continue;
      progress(i / ids.length);
      toast(`fetching ${i + 1}/${ids.length}: ${m.title}…`);
      let changed = upgradePoster(m);
      if (needsEnrichment(m)) changed = (await enrichMovie(m)) || changed;
      if (changed) await store.updateMovie(m);
      if (await ensureCover(m)) changed = true;
      if (changed) touched++;
      await new Promise((r) => setTimeout(r, 350)); // be polite to the sources
    }
  } finally {
    fetching = false;
    progress(null);
  }
  toast(`updated ${touched} of ${ids.length} movies`);
  await reload();
}
