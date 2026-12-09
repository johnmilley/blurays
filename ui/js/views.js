import { coverSources, isWatched, lastWatched } from "./store.js";

// Pure rendering: collection → DOM for the grid (art), list, and csv views.
// Interaction is delegated back to main.js via the callbacks argument:
//   onOpen(movie)                — click/tap (desktop: select + details pane)
//   onDouble(movie)              — double-click (desktop: edit)
//   onContext(movie, x, y)       — right-click, or long-press on touch
//   onEdit(movie, field, value)  — csv view cell edit (desktop only)
//   selectedId                   — the movie to mark .is-selected
//
// Every view routes events through ONE listener set on its container
// rather than a handful per card/row: at ~400 titles the per-node
// attachments were a measurable slice of each re-render, and every filter
// keystroke re-renders.
//
// Grid cards and list rows are also *kept* between renders (see `reuse`):
// a filter keystroke re-orders and re-attaches the nodes it already has
// instead of building fresh ones, so the cover <img>s are never re-created,
// re-requested or re-decoded — which is most of what made typing in the
// search box feel heavy.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Poster <img> with a text fallback when there's no art / it fails.
 * Tries the locally cached cover first, then the remote poster URL
 * (coverSources), then gives up to the text tile. `movie.rounded` clips
 * the corners to the blu-ray case shape (kills the stray white background
 * corners a lot of scanned box art has). */
export function posterEl(movie, size = "thumb") {
  const sources = coverSources(movie, size);
  if (!sources.length) return fallbackEl(movie);
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  if (movie.rounded) img.classList.add("rounded-top");
  let i = 0;
  img.src = sources[i];
  img.addEventListener("error", () => {
    i += 1;
    if (i < sources.length) img.src = sources[i];
    else img.replaceWith(fallbackEl(movie));
  });
  return img;
}

function fallbackEl(movie) {
  return el("div", "poster-fallback", movie.title);
}

function badge(format) {
  return el("span", `badge f${format}`, format);
}

/** Section header for a genre group (see main.js buildGroups). Grid gets
 * `grid-column: 1 / -1` in CSS so it spans the whole row instead of
 * landing in a single card cell. */
function groupHeader(label) {
  return el("div", "group-header", label);
}

// ------------------------------------------------------------ delegation

// One binding per container, replaced on each render. `index` maps the
// data-id on a node back to its movie; `itemSel` is the selector for
// whatever counts as an item in that view.
const bindings = new WeakMap();

function itemOf(container, target) {
  const b = bindings.get(container);
  const node = target.closest?.(b.itemSel);
  if (!node || !container.contains(node)) return null;
  return b.index.get(node.dataset.id) ?? null;
}

/** Install the shared listeners for a container the first time it's
 * rendered, and (re)point them at the current movie index. Right-click
 * opens the context menu on desktop; touch gets the same menu from a long
 * press, since iOS never fires contextmenu for touches. */
function delegate(container, itemSel, index, { onOpen, onDouble, onContext }) {
  const first = !bindings.has(container);
  bindings.set(container, { itemSel, index, onOpen, onDouble, onContext });
  if (!first) return;

  container.addEventListener("dblclick", (e) => {
    const b = bindings.get(container);
    if (!b.onDouble) return;
    const movie = itemOf(container, e.target);
    if (movie) b.onDouble(movie);
  });

  let longPressed = false;

  container.addEventListener("click", (e) => {
    // swallow the tap that ends a long press so it doesn't also open the
    // card the menu was raised on
    if (longPressed) {
      longPressed = false;
      e.preventDefault();
      e.stopImmediatePropagation(); // the csv view listens on this node too
      return;
    }
    const b = bindings.get(container);
    if (!b.onOpen) return;
    const movie = itemOf(container, e.target);
    if (movie) b.onOpen(movie);
  });

  container.addEventListener("contextmenu", (e) => {
    const b = bindings.get(container);
    if (!b.onContext) return;
    const movie = itemOf(container, e.target);
    if (!movie) return;
    e.preventDefault();
    b.onContext(movie, e.clientX, e.clientY);
  });

  let timer = 0;
  let x = 0;
  let y = 0;
  const cancel = () => clearTimeout(timer);
  container.addEventListener(
    "touchstart",
    (e) => {
      const b = bindings.get(container);
      if (!b.onContext) return;
      const t = e.touches[0];
      const movie = itemOf(container, e.target);
      if (!movie) return;
      x = t.clientX;
      y = t.clientY;
      longPressed = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        longPressed = true;
        b.onContext(movie, x, y);
      }, 500);
    },
    { passive: true },
  );
  container.addEventListener(
    "touchmove",
    (e) => {
      const t = e.touches[0];
      if (Math.abs(t.clientX - x) + Math.abs(t.clientY - y) > 12) cancel();
    },
    { passive: true },
  );
  container.addEventListener("touchend", cancel, { passive: true });
  container.addEventListener("touchcancel", cancel, { passive: true });
}

/** Walk the groups, building an id→movie index for delegation as we go. */
function eachMovie(groups, index, onGroup, onMovie) {
  for (const { label, movies } of groups) {
    if (label != null) onGroup(label);
    for (const movie of movies) {
      index.set(String(movie.id), movie);
      onMovie(movie);
    }
  }
}

// ------------------------------------------------------------ node reuse

// container → Map(id → { sig, node }). `sig` is every field the node
// shows; when it's unchanged the old node is reused as-is.
const nodeCaches = new WeakMap();

function reuse(container, movie, sig, build) {
  let cache = nodeCaches.get(container);
  if (!cache) nodeCaches.set(container, (cache = new Map()));
  const key = String(movie.id);
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.node;
  const node = build();
  node.dataset.id = movie.id;
  cache.set(key, { sig, node });
  return node;
}

/** Forget cached nodes for ids that no longer exist (deleted movies). */
function prune(container, index) {
  const cache = nodeCaches.get(container);
  if (!cache || cache.size <= index.size * 2) return;
  for (const id of cache.keys()) if (!index.has(id)) cache.delete(id);
}

const sigOf = (m, ...extra) =>
  [m.title, m.year, m.format, m.cover, m.poster, m.rounded, ...extra].join("\u0001");

/** Toggle the selection mark without a re-render. */
export function markSelected(container, id) {
  for (const node of container.querySelectorAll(".is-selected")) node.classList.remove("is-selected");
  if (id == null) return null;
  const node = container.querySelector(`[data-id="${id}"]`);
  node?.classList.add("is-selected");
  return node;
}

// ------------------------------------------------------------ grid

/** `groups` is [{ label, movies }] — see main.js buildGroups. A single
 * `{ label: null, movies }` entry (the ungrouped case) renders with no
 * header, same as a flat list. */
export function renderGrid(container, groups, callbacks) {
  const index = new Map();
  const frag = document.createDocumentFragment();

  eachMovie(
    groups,
    index,
    (label) => frag.append(groupHeader(label)),
    (movie) => {
      const card = reuse(container, movie, sigOf(movie), () => {
        const card = el("div", "card");
        const poster = el("div", "card-poster");
        // the badge anchors to this wrapper, which shrink-wraps the art —
        // box art is rarely exactly 2:3, and anchoring to the reserved cell
        // would leave it floating in the empty space above the cover
        const art = el("div", "card-art");
        art.append(posterEl(movie), badge(movie.format));
        poster.append(art);
        const title = el("div", "card-title", movie.title);
        title.title = movie.title;
        card.append(poster, title, el("div", "card-year", movie.year ?? ""));
        return card;
      });
      card.classList.toggle("is-selected", movie.id === callbacks.selectedId);
      frag.append(card);
    },
  );

  container.replaceChildren(frag);
  prune(container, index);
  delegate(container, ".card", index, callbacks);
}

// ------------------------------------------------------------ list

/** List view: tight rows — thumbnail, title, year, format, runtime,
 * director, and whether/when it was last watched. */
export function renderList(container, groups, callbacks) {
  const index = new Map();
  const frag = document.createDocumentFragment();

  eachMovie(
    groups,
    index,
    (label) => frag.append(groupHeader(label)),
    (movie) => {
      const seen = isWatched(movie) ? (lastWatched(movie) ?? "seen") : "";
      const row = reuse(container, movie, sigOf(movie, movie.runtime, movie.director, seen), () => {
        const row = el("div", "row");
        const thumb = el("div", "row-poster");
        thumb.append(posterEl(movie));
        row.append(
          thumb,
          el("span", "row-title", movie.title),
          el("span", "row-year", movie.year ?? ""),
          badge(movie.format),
          el("span", "row-director", movie.director ?? ""),
          el("span", "row-runtime", movie.runtime ? `${movie.runtime} min` : ""),
          el("span", "row-seen", seen),
        );
        return row;
      });
      row.classList.toggle("is-selected", movie.id === callbacks.selectedId);
      frag.append(row);
    },
  );

  container.replaceChildren(frag);
  prune(container, index);
  delegate(container, ".row", index, callbacks);
}

// ------------------------------------------------------------ csv

/** The spreadsheet view's columns, in order. `get` renders the cell text;
 * `field` (when set) is the movie property a cell edit writes back to, and
 * `type` picks the editor. A column with no `field` isn't editable. */
export const CSV_COLUMNS = [
  // a movie with no title is unfindable in every view — blanking the cell
  // reverts instead of saving
  { key: "title", label: "title", field: "title", type: "text", required: true },
  { key: "year", label: "year", field: "year", type: "number", align: "right" },
  { key: "format", label: "format", field: "format", type: "select" },
  { key: "director", label: "director", field: "director", type: "text" },
  { key: "runtime", label: "runtime", field: "runtime", type: "number", align: "right" },
  { key: "genres", label: "genres", field: "genres", type: "text" },
  {
    key: "watches",
    label: "watched",
    // read-only summary; clicking it opens the watch history editor
    get: (m) => {
      if (!isWatched(m)) return "";
      const n = m.watches.length;
      const last = lastWatched(m);
      // "seen" covers the entries carried over from the old watched flag,
      // which have no date to show
      return `${n > 1 ? `${n}× ` : ""}${last ?? "seen"}`;
    },
  },
  { key: "barcode", label: "barcode", field: "barcode", type: "text" },
  { key: "notes", label: "notes", field: "notes", type: "text" },
];

const cellText = (movie, col) => (col.get ? col.get(movie) : String(movie[col.key] ?? ""));

/** Spreadsheet-ish view of the whole record. Editable on desktop: click a
 * cell to edit it in place, Enter/Tab commits and steps on, Escape backs
 * out. Read-only in the PWA, where there's nothing to save to. */
export function renderCsv(container, groups, callbacks) {
  const { onEdit, onOpenWatches } = callbacks;
  const index = new Map();
  const frag = document.createDocumentFragment();

  const head = el("div", "csv-row csv-head");
  for (const col of CSV_COLUMNS) {
    head.append(el("span", `csv-cell csv-${col.key}`, col.label));
  }
  frag.append(head);

  eachMovie(
    groups,
    index,
    (label) => frag.append(groupHeader(label)),
    (movie) => {
      const row = el("div", "csv-row");
      row.dataset.id = movie.id;
      for (const col of CSV_COLUMNS) {
        const cell = el("span", `csv-cell csv-${col.key}`, cellText(movie, col));
        cell.dataset.col = col.key;
        if (onEdit && col.field) cell.classList.add("editable");
        row.append(cell);
      }
      frag.append(row);
    },
  );

  container.replaceChildren(frag);
  // read-only (the PWA): a row tap opens the detail popup, same as the
  // other views. On the desktop that click belongs to the cell editor.
  delegate(container, ".csv-row", index, {
    onContext: callbacks.onContext,
    onOpen: onEdit ? null : callbacks.onOpenRow,
  });

  if (!csvEditors.has(container)) {
    csvEditors.add(container);
    container.addEventListener("click", (e) => {
      const cell = e.target.closest?.(".csv-cell");
      const row = cell?.closest(".csv-row");
      if (!cell || !row || row.classList.contains("csv-head")) return;
      const movie = bindings.get(container).index.get(row.dataset.id);
      if (!movie) return;
      const col = CSV_COLUMNS.find((c) => c.key === cell.dataset.col);
      if (col?.key === "watches") onOpenWatches?.(movie);
      else if (col?.field && onEdit) beginCellEdit(container, cell, movie, col, onEdit);
    });
  }
}

const csvEditors = new WeakSet();

/** Swap one cell for an input/select. Only ever one at a time, so 400 rows
 * of live form controls never exist. */
function beginCellEdit(container, cell, movie, col, onEdit) {
  if (cell.querySelector("input, select")) return;
  const before = cellText(movie, col);
  let input;
  if (col.type === "select") {
    input = document.createElement("select");
    for (const value of ["Blu-ray", "4K", "DVD"]) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = value.toLowerCase();
      input.append(opt);
    }
    input.value = ["Blu-ray", "4K", "DVD"].includes(before) ? before : "Blu-ray";
  } else {
    input = document.createElement("input");
    input.type = "text";
    if (col.type === "number") input.inputMode = "numeric";
    input.value = before;
  }
  input.className = "csv-input";
  cell.textContent = "";
  cell.append(input);
  input.focus();
  if (input.select) input.select();

  let done = false;
  const finish = (commit, step = 0) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    cell.replaceChildren();
    if (col.required && !value) commit = false;
    if (commit && value !== before) {
      cell.textContent = value;
      onEdit(movie, col, value);
    } else {
      cell.textContent = before;
    }
    if (step) stepCell(container, cell, step);
  };

  input.addEventListener("blur", () => finish(true));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    } else if (e.key === "Enter") {
      e.preventDefault();
      finish(true, 1);
    } else if (e.key === "Tab") {
      e.preventDefault();
      finish(true, e.shiftKey ? -2 : 2);
    }
  });
  // a select commits as soon as you pick — nobody expects to confirm twice
  if (col.type === "select") input.addEventListener("change", () => finish(true));
}

/** Move the editor on after a commit: ±1 steps down/up the same column
 * (Enter), ±2 steps across the row (Tab). */
function stepCell(container, cell, step) {
  const row = cell.closest(".csv-row");
  let next = null;
  if (Math.abs(step) === 1) {
    const sibling = step > 0 ? row.nextElementSibling : row.previousElementSibling;
    next = sibling?.classList.contains("csv-row")
      ? sibling.querySelector(`[data-col="${cell.dataset.col}"]`)
      : null;
  } else {
    next = step > 0 ? cell.nextElementSibling : cell.previousElementSibling;
    while (next && !next.classList.contains("editable")) {
      next = step > 0 ? next.nextElementSibling : next.previousElementSibling;
    }
  }
  next?.click();
}

/** The collection as CSV text (RFC 4180 quoting) — same columns as the
 * view, so what you see is what you get. */
/** The exported file is the whole record, not just what fits on screen:
 * the sheet's columns, with its one-cell "watched" summary split into
 * proper columns (count, last date, the full history with each watch's
 * note) so a spreadsheet can sort and sum them, plus cast & crew and the
 * overview, which are too wide for the sheet view. */
const EXPORT_COLUMNS = [
  ...CSV_COLUMNS.filter((c) => c.key !== "watches" && c.key !== "notes"),
  { label: "cast", get: (m) => m.cast ?? "" },
  { label: "writer", get: (m) => m.writer ?? "" },
  { label: "music", get: (m) => m.composer ?? "" },
  { label: "cinematography", get: (m) => m.cinematographer ?? "" },
  { label: "studio", get: (m) => m.studio ?? "" },
  { label: "times watched", get: (m) => m.watches?.length || 0 },
  { label: "last watched", get: (m) => lastWatched(m) ?? "" },
  {
    // newest first; "date unknown" marks the seen-it-sometime entries
    label: "watch history",
    get: (m) =>
      (m.watches ?? [])
        .map((w) =>
          [
            w.date ?? "date unknown",
            w.note,
            w.images?.length && `[${w.images.length} picture${w.images.length === 1 ? "" : "s"}]`,
          ]
            .filter(Boolean)
            .join(" — "),
        )
        .join("; "),
  },
  { label: "notes", get: (m) => m.notes ?? "" },
  { label: "overview", get: (m) => m.overview ?? "" },
  { label: "added", get: (m) => m.added_at?.slice(0, 10) ?? "" },
];

export function toCsv(movies) {
  const quote = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [EXPORT_COLUMNS.map((c) => c.label).join(",")];
  for (const m of movies) {
    lines.push(EXPORT_COLUMNS.map((c) => quote(c.get ? c.get(m) : m[c.key])).join(","));
  }
  return lines.join("\n");
}
