import { initTheme, toggleTheme } from "./theme.js";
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
import { renderGrid, renderList, renderCsv, toCsv, posterEl } from "./views.js";
import { attachCalendar, parseDate, todayIso } from "./datefield.js";

const $ = (sel) => document.querySelector(sel);

const PREFS_KEY = "shelf.prefs.v1";

const VIEWS = ["grid", "list", "csv"];

let movies = [];
const prefs = Object.assign(
  { view: "grid", format: "all", watched: "all", sort: "title", sortDir: "normal", gridSize: 150 },
  JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"),
);
// the old "text" view is now "csv" — don't strand anyone on a saved pref
// that no longer names a view
if (!VIEWS.includes(prefs.view)) prefs.view = prefs.view === "text" ? "csv" : "grid";
let query = "";
let editing = null; // movie being edited, or null when adding
let editWatches = []; // working copy of the watch history in the dialog

// ------------------------------------------------------------ helpers

function savePrefs() {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

let msgTimer = 0;
function toast(text, isError = false) {
  const node = $("#status-msg");
  node.textContent = text;
  node.style.color = isError ? "var(--danger)" : "";
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => (node.textContent = ""), 6000);
}

function closeDialog(node) {
  node.closest("dialog")?.close();
}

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

// ------------------------------------------------------------ rendering

function visibleMovies() {
  const q = query.trim().toLowerCase();
  let out = movies.filter((m) => {
    if (prefs.format !== "all" && m.format !== prefs.format) return false;
    if (prefs.watched === "watched" && !store.isWatched(m)) return false;
    if (prefs.watched === "unwatched" && store.isWatched(m)) return false;
    if (
      q &&
      !`${m.title} ${m.director ?? ""} ${m.genres ?? ""} ${m.notes ?? ""}`
        .toLowerCase()
        .includes(q)
    )
      return false;
    return true;
  });
  const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  const cmp = {
    title: byTitle,
    year: (a, b) => (b.year ?? 0) - (a.year ?? 0) || byTitle(a, b),
    added: (a, b) => (b.added_at ?? "").localeCompare(a.added_at ?? "") || byTitle(a, b),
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
    const key = (m.genres ?? "").split(",")[0].trim() || NO_GENRE;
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
  if (!list.length && movies.length) {
    $("#empty-message").textContent = "No matches.";
    $("#btn-add-empty").hidden = true;
  } else {
    $("#empty-message").textContent = store.isTauri
      ? "Nothing here yet."
      : "Nothing here yet — scan some discs at home and publish from the desktop app.";
    $("#btn-add-empty").hidden = !store.isTauri;
  }

  const callbacks = store.isTauri
    ? { onOpen: openEdit, onContext: showContextMenu }
    : { onOpen: showDetail, onContext: showContextMenu };
  const groups = buildGroups(list);
  if (prefs.view === "grid") renderGrid(grid, groups, callbacks);
  else if (prefs.view === "list") renderList(rows, groups, callbacks);
  else {
    renderCsv(csv, groups, {
      onContext: showContextMenu,
      // editing writes straight through; the PWA has nothing to write to
      onEdit: store.isTauri ? saveCell : null,
      onOpenRow: showDetail,
      onOpenWatches: store.isTauri ? (m) => openEdit(m, { focus: "watches" }) : showDetail,
    });
  }

  for (const chip of document.querySelectorAll("[data-view]")) {
    chip.classList.toggle("selected", chip.dataset.view === prefs.view);
  }
  $("#grid-size").hidden = prefs.view !== "grid";

  const unseen = movies.filter((m) => !store.isWatched(m)).length;
  const shown = list.length === movies.length ? "" : `${list.length} shown · `;
  $("#status-counts").textContent =
    `${shown}${movies.length} title${movies.length === 1 ? "" : "s"} · ${unseen} unseen`;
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
function addWatch(movie, date, note) {
  const watches = (movie.watches ?? []).filter((w) => w.date || w.note);
  if (!date || !watches.some((w) => w.date === date)) {
    watches.push({ date: date || null, note: note || null });
  }
  movie.watches = store.sortWatches(watches);
  movie.last_watched = store.lastWatched(movie);
}

// ------------------------------------------------------------ add / edit

const dlgMovie = $("#dlg-movie");
const form = $("#movie-form");
const FIELDS = ["barcode", "title", "year", "format", "director", "runtime", "genres", "poster", "overview", "notes"];
/** Selectable disc formats — anything else on an old row (or a stray value
 * from an import) falls back to blu-ray in the edit dialog. */
const FORMATS = ["Blu-ray", "4K", "DVD"];

/** Render the editable watch history: one row per viewing, each with its
 * own note (editable in place — half of them get written down after the
 * fact) and a remove button. */
function renderWatchList() {
  const wrap = $("#watch-list");
  const frag = document.createDocumentFragment();
  for (const watch of editWatches) {
    const row = el("div", "watch-row");
    row.append(el("span", "watch-date", watch.date ?? "date unknown"));

    const note = document.createElement("input");
    note.className = "watch-note";
    note.value = watch.note ?? "";
    note.autocomplete = "off";
    note.setAttribute("aria-label", "note for this watch");
    note.addEventListener("input", () => (watch.note = note.value.trim() || null));
    row.append(note);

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
}

function openAdd(prefill = {}) {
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
  editing = movie;
  resetDialog();
  $("#dlg-movie-title").textContent = "edit movie";
  $("#btn-delete").hidden = false;
  for (const k of FIELDS) form.elements[k].value = movie[k] ?? "";
  form.elements.format.value = FORMATS.includes(movie.format) ? movie.format : "Blu-ray";
  editWatches = store.normalizeWatches(movie).map((w) => ({ ...w }));
  renderWatchList();
  // the record is what you came for when editing; searching is opt-in
  setFindOpen(false);
  $("#find-query").value = movie.title ?? "";
  syncPosterPreview();
  dlgMovie.showModal();
  if (focus === "watches") {
    $("#watch-section").scrollIntoView({ block: "nearest" });
    $("#watch-date").focus();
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
    notes: f.notes.value.trim(),
    watches: store.sortWatches(editWatches),
    last_watched: store.lastWatched({ watches: editWatches }),
  };
}

// Enter in either watch field logs the watch — it must not fall through to
// the form's submit and save the whole movie out from under you
for (const id of ["#watch-date", "#watch-note"]) {
  $(id).addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    $("#btn-add-watch").click();
  });
}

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
  addWatch(holder, date, note);
  editWatches = holder.watches;
  field.value = todayIso();
  $("#watch-note").value = "";
  renderWatchList();
});

function syncPosterPreview() {
  const url = form.elements.poster.value.trim();
  const img = $("#poster-preview");
  img.hidden = !url;
  if (url) img.src = url;
}
form.elements.poster.addEventListener("input", syncPosterPreview);

form.addEventListener("submit", async (e) => {
  e.preventDefault();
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
  setFindOpen($("#find-section").classList.contains("collapsed"));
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
  if (looksLikeBarcode(raw)) await lookupByBarcode(raw.replace(/[\s-]/g, ""));
  else await runArtSearch();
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

// ------------------------------------------------------------ read-only detail (mobile)

const dlgDetail = $("#dlg-detail");

/** Non-editable movie popup for the read-only web view — no camera, no
 * add/edit; discs get added at home via the phone-scan Shortcut. */
function showDetail(movie) {
  $("#detail-label").textContent = `${movie.format}${movie.year ? ` · ${movie.year}` : ""}`;
  const body = $("#detail-body");
  body.replaceChildren();

  const card = document.createElement("div");
  card.className = "detail-card";
  card.append(posterEl(movie));

  const info = document.createElement("div");
  const t = document.createElement("div");
  t.textContent = movie.title;
  t.style.fontWeight = "700";
  info.append(t);
  if (movie.director) info.append(el("div", "muted", movie.director));
  if (movie.runtime) info.append(el("div", "muted", `${movie.runtime} min`));
  if (movie.genres) info.append(el("div", "muted", movie.genres));

  const watches = movie.watches ?? [];
  const last = store.lastWatched(movie);
  info.append(
    el(
      "div",
      "detail-watched",
      !watches.length
        ? "not watched yet"
        : `✓ watched${watches.length > 1 ? ` ${watches.length}×` : ""}${last ? ` — last ${last}` : ""}`,
    ),
  );
  for (const w of watches) {
    if (w.note) info.append(el("div", "muted", `${w.date ?? "date unknown"} — ${w.note}`));
  }
  if (watches.length > 1 && !watches.some((w) => w.note)) {
    info.append(el("div", "muted", watches.map((w) => w.date ?? "?").join(" · ")));
  }
  if (movie.overview) info.append(el("div", "muted", movie.overview));
  if (movie.notes) info.append(el("div", "muted", movie.notes));
  card.append(info);

  body.append(card);
  dlgDetail.showModal();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// ------------------------------------------------------------ context menu
// Right-click on desktop, long-press on the phone (views.js translates the
// long press into the same onContext callback).

const ctxMenu = $("#ctx-menu");

function hideContextMenu() {
  ctxMenu.hidden = true;
}

function imdbUrl(movie) {
  const q = `${movie.title}${movie.year ? ` ${movie.year}` : ""}`;
  return `https://www.imdb.com/find/?q=${encodeURIComponent(q)}&s=tt`;
}

function showContextMenu(movie, x, y) {
  ctxMenu.replaceChildren();
  const item = (label, fn) => {
    const btn = el("button", "ctx-item", label);
    btn.addEventListener("click", () => {
      hideContextMenu();
      fn();
    });
    ctxMenu.append(btn);
  };

  if (store.isTauri) {
    item("log a watch today", async () => {
      addWatch(movie, todayIso(), null);
      await store.updateMovie(movie);
      toast(`logged a watch of “${movie.title}”`);
      render();
    });
    item("watch history…", () => openEdit(movie, { focus: "watches" }));
    item(movie.rounded ? "square the top corners" : "round the top corners", async () => {
      movie.rounded = !movie.rounded;
      await store.updateMovie(movie);
      render();
    });
    item("edit", () => openEdit(movie));
  } else {
    item("details", () => showDetail(movie));
  }
  item("open imdb", () => store.openUrl(imdbUrl(movie)));

  ctxMenu.hidden = false;
  // clamp inside the viewport (menu size is known once visible)
  const { offsetWidth: w, offsetHeight: h } = ctxMenu;
  ctxMenu.style.left = `${Math.min(x, window.innerWidth - w - 6)}px`;
  ctxMenu.style.top = `${Math.min(y, window.innerHeight - h - 6)}px`;
}

window.addEventListener("pointerdown", (e) => {
  if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) hideContextMenu();
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideContextMenu();
});
$("#collection").addEventListener("scroll", hideContextMenu, { passive: true });
window.addEventListener("resize", hideContextMenu);

// ------------------------------------------------------------ movie night

const dlgNight = $("#dlg-night");
let nightPick = null;
let nightTimer = 0;

/** The pool respects the toolbar's format filter, and by default only
 * offers things you haven't seen — the toggle opens it up to the whole
 * shelf when the point of the evening is a favourite, not a discovery. */
function nightCandidates() {
  const rewatch = $("#night-rewatch").checked;
  return movies.filter(
    (m) =>
      (rewatch || !store.isWatched(m)) &&
      (prefs.format === "all" || m.format === prefs.format),
  );
}

function movieNight() {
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
    posterBox.replaceChildren(posterEl(m));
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
    "application/json",
  );
  if (where) toast(`backed up to ${where}`);
}

/** The csv view's columns, as a file — for a spreadsheet, an insurance
 * inventory, or anything that isn't this app. */
async function doExportCsv() {
  const csv = toCsv(visibleMovies());
  await saveTextFile(csv, `shelf-${todayIso()}.csv`, "CSV", "csv", "text/csv");
  toast("exported csv");
}

/** Native save dialog on the desktop, a download in the browser. */
async function saveTextFile(text, name, filterName, ext, mime) {
  if (store.isTauri) {
    const path = await window.__TAURI__.dialog.save({
      defaultPath: name,
      filters: [{ name: filterName, extensions: [ext] }],
    });
    if (!path) return null;
    await window.__TAURI__.core.invoke("write_file", { path, contents: text });
    return path;
  }
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
  return name;
}

async function doImport() {
  if (store.isTauri) {
    const path = await window.__TAURI__.dialog.open({
      multiple: false,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!path) return;
    const text = await window.__TAURI__.core.invoke("read_file", { path });
    await finishImport(text);
  } else {
    $("#import-file").click();
  }
}

$("#import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await finishImport(await file.text());
});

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

const needsEnrichment = (m) => !m.poster || !m.director || !m.genres;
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

  if (!m.director || !m.genres || !m.poster) {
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
      }
    } catch {
      // no key / rate limit — keep going with what we have
    }
  }

  return changed;
}

/** Fill in missing posters/details across the collection, and download
 * every poster into the local cover cache. */
async function fetchMissing() {
  const needsWork = (m) => needsEnrichment(m) || needsCover(m) || needsUpgrade(m);
  const ids = movies.filter(needsWork).map((m) => m.id);
  if (!ids.length) {
    toast("nothing missing — the shelf is fully dressed");
    return;
  }
  const btn = $("#btn-fetch-missing");
  btn.disabled = true;
  btn.textContent = "working…";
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
      toast(`fetching ${i + 1}/${ids.length}: ${m.title}…`);
      let changed = upgradePoster(m);
      if (needsEnrichment(m)) changed = (await enrichMovie(m)) || changed;
      if (changed) await store.updateMovie(m);
      if (await ensureCover(m)) changed = true;
      if (changed) touched++;
      await new Promise((r) => setTimeout(r, 350)); // be polite to the sources
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "fill in missing covers & details";
  }
  toast(`updated ${touched} of ${ids.length} movies`);
  await reload();
}

// ------------------------------------------------------------ tauri chrome

function initWindowChrome() {
  if (!store.isTauri) return;
  document.body.classList.add("tauri");
  $("#titlebar-buttons").hidden = false;
  for (const grip of document.querySelectorAll(".grip")) grip.hidden = false;

  const appWindow = window.__TAURI__.window.getCurrentWindow();
  $("#tb-min").addEventListener("click", () => void appWindow.minimize());
  $("#tb-max").addEventListener("click", () => void appWindow.toggleMaximize());
  $("#tb-close").addEventListener("click", () => void appWindow.close());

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
}

// ------------------------------------------------------------ wiring

function initToolbar() {
  // a re-render rebuilds every visible card; at a few hundred titles that's
  // slower than someone types, so let the keystrokes settle first
  let searchTimer = 0;
  $("#search").addEventListener("input", (e) => {
    query = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 120);
  });

  for (const chip of document.querySelectorAll("[data-format]")) {
    chip.addEventListener("click", () => {
      prefs.format = chip.dataset.format;
      document.querySelectorAll("[data-format]").forEach((c) => c.classList.toggle("selected", c === chip));
      savePrefs();
      render();
    });
    chip.classList.toggle("selected", chip.dataset.format === prefs.format);
  }

  for (const chip of document.querySelectorAll("[data-watched]")) {
    chip.addEventListener("click", () => {
      prefs.watched = chip.dataset.watched;
      document.querySelectorAll("[data-watched]").forEach((c) => c.classList.toggle("selected", c === chip));
      savePrefs();
      render();
    });
    chip.classList.toggle("selected", chip.dataset.watched === prefs.watched);
  }

  const sort = $("#sort");
  sort.value = prefs.sort;
  if (sort.value !== prefs.sort) sort.value = prefs.sort = "title"; // stale pref
  sort.addEventListener("change", () => {
    prefs.sort = sort.value;
    savePrefs();
    render();
  });

  const sortDir = $("#btn-sort-dir");
  const syncSortDir = () => {
    sortDir.textContent = prefs.sortDir === "reversed" ? "↑" : "↓";
    sortDir.classList.toggle("selected", prefs.sortDir === "reversed");
  };
  syncSortDir();
  sortDir.addEventListener("click", () => {
    prefs.sortDir = prefs.sortDir === "reversed" ? "normal" : "reversed";
    syncSortDir();
    savePrefs();
    render();
  });

  // grid view is about the art — the slider just scales the covers, and
  // the card text follows via the --card-min token (see styles.css)
  const size = $("#grid-size");
  size.value = prefs.gridSize;
  const applyGridSize = () => {
    $("#grid").style.setProperty("--card-min", `${prefs.gridSize}px`);
  };
  applyGridSize();
  size.addEventListener("input", () => {
    prefs.gridSize = Number(size.value);
    applyGridSize();
    savePrefs();
  });

  for (const chip of document.querySelectorAll("[data-view]")) {
    chip.addEventListener("click", () => {
      prefs.view = chip.dataset.view;
      savePrefs();
      render();
    });
  }

  $("#btn-theme").addEventListener("click", toggleTheme);

  // add/edit, movie night, and the ⋯ menu are desktop-only — the phone view
  // is a read-only browse of what's already on the shelf, kept up to date
  // by the desktop's "publish" button rather than editing on the go
  if (store.isTauri) {
    $("#btn-add").hidden = false;
    $("#btn-night").hidden = false;
    $("#btn-menu").hidden = false;
    $("#btn-add").addEventListener("click", () => openAdd());
    $("#btn-add-empty").addEventListener("click", () => openAdd());
    $("#btn-night").addEventListener("click", movieNight);
    $("#btn-menu").addEventListener("click", () => openMenu());
  }
}

async function openMenu() {
  $("#about-line").textContent =
    `shelf · ${store.isTauri ? "desktop" : "web view"} · ${movies.length} titles`;
  // everything except backup needs the desktop's database and network
  // server behind it; the web view is a read-only mirror
  for (const id of ["#section-publish", "#section-scan", "#section-keys", "#section-maintain"]) {
    $(id).hidden = !store.isTauri;
  }
  if (store.isTauri) {
    $("#tmdb-key").value = (await store.getSetting("tmdb_key")) || "";
    $("#tmdb-key-status").textContent = "";
    $("#upcmdb-key").value = (await store.getSetting("upcmdb_key")) || "";
    $("#upcmdb-key-status").textContent = "";
    await fillScanSection();
    const repoPath = await store.getSetting("repo_path");
    $("#repo-path-status").textContent = repoPath
      ? `publishing to ${repoPath}`
      : "no repo folder chosen yet — pick one before publishing.";
    $("#publish-status").textContent = "";
  }
  $("#dlg-menu").showModal();
}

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

async function doPublish() {
  const btn = $("#btn-publish");
  btn.disabled = true;
  $("#publish-status").textContent = "publishing…";
  try {
    const result = await store.publish();
    $("#publish-status").textContent = result;
    toast(result);
  } catch (err) {
    $("#publish-status").textContent = String(err);
    toast(`publish failed: ${err}`, true);
  } finally {
    btn.disabled = false;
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

function initMenu() {
  $("#btn-export").addEventListener("click", doExport);
  $("#btn-export-csv").addEventListener("click", doExportCsv);
  $("#btn-import").addEventListener("click", doImport);
  $("#btn-set-repo").addEventListener("click", setRepoFolder);
  $("#btn-copy-scan-url").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("#scan-url").textContent);
      toast("scan address copied");
    } catch {
      // clipboard blocked — the address is selectable on screen anyway
      toast("couldn't copy — select the address and copy it by hand", true);
    }
  });
  $("#btn-publish").addEventListener("click", doPublish);
  $("#btn-fetch-missing").addEventListener("click", fetchMissing);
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

function initShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (document.querySelector("dialog[open]")) return;
    if (e.key === "/") {
      e.preventDefault();
      $("#search").focus();
    } else if (e.key === "n" && store.isTauri) {
      e.preventDefault();
      openAdd();
    } else if (e.key === "g") {
      e.preventDefault();
      prefs.view = VIEWS[(VIEWS.indexOf(prefs.view) + 1) % VIEWS.length];
      savePrefs();
      render();
    }
  });
}

window.addEventListener("DOMContentLoaded", async () => {
  initTheme();
  initWindowChrome();
  initToolbar();
  initMenu();
  initShortcuts();
  attachCalendar($("#watch-date"), $("#btn-watch-cal"));

  for (const btn of document.querySelectorAll("[data-close]")) {
    btn.addEventListener("click", () => closeDialog(btn));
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

  if (!store.isTauri && "serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
});
