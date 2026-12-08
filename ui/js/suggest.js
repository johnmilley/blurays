// Search-as-you-type suggestions, shared by the desktop toolbar search and
// the web page. Typing offers what's actually on the shelf: titles, people
// (director, cast, writer, music, cinematography — one entry per person,
// whatever they did), studios and genres, with counts. Picking a title goes
// straight to that movie; picking anything else fills the box with it, so
// the results below become "everything with Keanu Reeves".
//
// The box also gets a clear ✕, and (with focus and nothing typed) a short
// list of recent searches, each removable — so getting rid of a search
// term is one tap, never a long-press-and-backspace on a phone.
import { fold } from "./match.js";

const PEOPLE = [
  ["director", "director"],
  ["cast", "cast"],
  ["writer", "writer"],
  ["composer", "music"],
  ["cinematographer", "cinematography"],
];
const LIMIT = 8;
const RECENT_MAX = 8;

const split = (s) =>
  String(s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

// one index per movies array — both pages replace the array on reload
const indexes = new WeakMap();

/** Everything suggestible, built once per movies array. */
function indexOf(movies) {
  let idx = indexes.get(movies);
  if (idx) return idx;
  const people = new Map(); // folded name → entry
  const groups = new Map(); // genres and studios
  const titles = [];
  for (const m of movies) {
    titles.push({
      kind: "title",
      label: m.title,
      detail: [m.year, m.format].filter(Boolean).join(" · "),
      movie: m,
      count: 1,
    });
    for (const [field, role] of PEOPLE) {
      for (const name of split(m[field])) {
        const key = fold(name);
        let p = people.get(key);
        if (!p) people.set(key, (p = { kind: "person", label: name, roles: new Set(), ids: new Set() }));
        p.roles.add(role);
        p.ids.add(m.id ?? m);
      }
    }
    for (const [field, kind] of [["genres", "genre"], ["studio", "studio"]]) {
      for (const g of split(m[field])) {
        const key = `${kind}:${fold(g)}`;
        let e = groups.get(key);
        if (!e) groups.set(key, (e = { kind, label: g, ids: new Set() }));
        e.ids.add(m.id ?? m);
      }
    }
  }
  const films = (n) => `${n} film${n === 1 ? "" : "s"}`;
  idx = [
    ...titles,
    ...[...people.values()].map((p) => ({
      kind: "person",
      label: p.label,
      detail: `${[...p.roles].join(", ")} · ${films(p.ids.size)}`,
      count: p.ids.size,
    })),
    ...[...groups.values()].map((g) => ({
      kind: g.kind,
      label: g.label,
      detail: `${g.kind} · ${films(g.ids.size)}`,
      count: g.ids.size,
    })),
  ];
  for (const e of idx) {
    e.folded = fold(e.label);
    e.words = e.folded.split(" ");
  }
  indexes.set(movies, idx);
  return idx;
}

/** How well `entry` fits the folded query: 3 the label starts with it,
 * 2 every query word starts some word of the label ("reeves k", "k reev"),
 * 1 it's somewhere inside (3+ characters only), 0 no. */
function fit(entry, q, words) {
  if (entry.folded.startsWith(q)) return 3;
  if (words.every((w) => entry.words.some((lw) => lw.startsWith(w)))) return 2;
  if (q.length >= 3 && entry.folded.replace(/ /g, "").includes(q.replace(/ /g, ""))) return 1;
  return 0;
}

const KIND_ORDER = { title: 0, person: 1, studio: 2, genre: 3 };

/** The best few entries for `query`, best first. */
export function suggestions(movies, query, limit = LIMIT) {
  const q = fold(query);
  if (!q) return [];
  const words = q.split(" ");
  const scored = [];
  for (const e of indexOf(movies)) {
    const s = fit(e, q, words);
    if (s) scored.push([s, e]);
  }
  scored.sort(
    ([sa, a], [sb, b]) =>
      sb - sa ||
      // among equals: people/genres with more films first, then titles
      b.count - a.count ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.label.localeCompare(b.label),
  );
  // the label you typed exactly is just the search itself — no news there
  const ranked = scored.map(([, e]) => e).filter((e) => e.kind === "title" || e.folded !== q);
  // titles are plentiful ("star" hits a dozen); keep a few rows for the
  // people/studios/genres that match too, in rank order
  const others = ranked.filter((e) => e.kind !== "title").length;
  const maxTitles = limit - Math.min(others, 3);
  let titles = 0;
  return ranked.filter((e) => e.kind !== "title" || ++titles <= maxTitles).slice(0, limit);
}

/** Label with the typed part in bold (plain text nodes — never innerHTML,
 * titles and names come from outside). */
function highlighted(label, query) {
  const span = document.createElement("span");
  span.className = "sg-label";
  const q = query.trim().toLowerCase();
  const at = q ? label.toLowerCase().indexOf(q) : -1;
  if (at < 0) {
    span.textContent = label;
  } else {
    const b = document.createElement("b");
    b.textContent = label.slice(at, at + q.length);
    span.append(label.slice(0, at), b, label.slice(at + q.length));
  }
  return span;
}

function loadRecent(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function saveRecent(key, list) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // storage blocked — recents just won't stick
  }
}

/**
 * Wire suggestions, a clear button and recent searches onto a search
 * input. The input must sit in a positioned wrapper (the list and the ✕
 * are appended to it).
 *
 * - getMovies(): the current movies array
 * - onPickMovie(movie): a title suggestion was chosen
 * - onChange(): the input's value was changed programmatically (picked a
 *   person/genre, cleared, chose a recent search) — re-run the search
 * - recentKey: localStorage key for recent searches
 *
 * Returns { remember(text) } so the page can record a search the user
 * committed to some other way (Enter, opening a result).
 */
export function attachSuggest(input, { getMovies, onPickMovie, onChange, recentKey }) {
  const wrap = input.parentElement;
  wrap.classList.add("has-suggest");

  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "sg-clear";
  clear.tabIndex = -1;
  clear.title = "clear the search";
  clear.setAttribute("aria-label", "clear the search");
  clear.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17" /></svg>';
  wrap.append(clear);

  const list = document.createElement("ul");
  list.className = "suggest";
  list.setAttribute("role", "listbox");
  list.hidden = true;
  wrap.append(list);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");

  let items = []; // [{ entry | recent, node }]
  let active = -1;

  const syncClear = () => (clear.hidden = !input.value);

  function close() {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    items = [];
    active = -1;
  }

  function setActive(i) {
    active = i;
    items.forEach(({ node }, j) => node.classList.toggle("active", j === i));
    items[i]?.node.scrollIntoView({ block: "nearest" });
  }

  function remember(text) {
    const t = String(text ?? "").trim();
    if (!t || !recentKey) return;
    const key = fold(t);
    const next = [t, ...loadRecent(recentKey).filter((r) => fold(r) !== key)].slice(0, RECENT_MAX);
    saveRecent(recentKey, next);
  }

  function setValue(text) {
    input.value = text;
    syncClear();
    onChange();
  }

  function choose(item) {
    close();
    if (item.recent != null) {
      setValue(item.recent);
      remember(item.recent);
    } else if (item.entry.kind === "title") {
      setValue(item.entry.label);
      remember(item.entry.label);
      onPickMovie(item.entry.movie);
    } else {
      setValue(item.entry.label);
      remember(item.entry.label);
    }
  }

  function row(node, item) {
    node.setAttribute("role", "option");
    // pointerdown, not click: keeps focus in the input (no keyboard bounce
    // on a phone) and beats the input's blur, which closes the list
    node.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".sg-forget")) return;
      e.preventDefault();
      choose(item);
    });
    items.push({ ...item, node });
    list.append(node);
  }

  function open() {
    list.replaceChildren();
    items = [];
    active = -1;
    const q = input.value;
    if (q.trim()) {
      for (const entry of suggestions(getMovies(), q)) {
        const li = document.createElement("li");
        li.className = `sg-item sg-${entry.kind}`;
        const detail = document.createElement("span");
        detail.className = "sg-detail";
        detail.textContent = entry.detail;
        li.append(highlighted(entry.label, q), detail);
        row(li, { entry });
      }
    } else if (recentKey) {
      const recent = loadRecent(recentKey);
      if (recent.length) {
        const head = document.createElement("li");
        head.className = "sg-head";
        head.textContent = "recent searches";
        list.append(head);
      }
      for (const text of recent) {
        const li = document.createElement("li");
        li.className = "sg-item sg-recent";
        const label = document.createElement("span");
        label.className = "sg-label";
        label.textContent = text;
        const forget = document.createElement("button");
        forget.type = "button";
        forget.className = "sg-forget";
        forget.title = "remove from recent searches";
        forget.setAttribute("aria-label", `remove “${text}” from recent searches`);
        forget.textContent = "✕";
        forget.addEventListener("pointerdown", (e) => {
          e.preventDefault(); // keep the input focused, the list open
          saveRecent(
            recentKey,
            loadRecent(recentKey).filter((r) => r !== text),
          );
          open();
        });
        li.append(label, forget);
        row(li, { recent: text });
      }
    }
    const any = items.length > 0;
    list.hidden = !any;
    input.setAttribute("aria-expanded", String(any));
  }

  input.addEventListener("input", () => {
    syncClear();
    open();
  });
  input.addEventListener("focus", open);
  input.addEventListener("blur", close);

  // registered before the page's own keydown handler, which it pre-empts
  // whenever the list is open and the key is about the list
  input.addEventListener("keydown", (e) => {
    if (list.hidden || !items.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopImmediatePropagation();
      const n = items.length;
      setActive(e.key === "ArrowDown" ? (active + 1) % n : (active - 1 + n) % n);
    } else if ((e.key === "Enter" || e.key === "Tab") && active >= 0) {
      e.preventDefault();
      e.stopImmediatePropagation();
      choose(items[active]);
    } else if (e.key === "Escape") {
      // first Escape closes the list; the next one is the page's to clear
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    } else if (e.key === "Enter") {
      remember(input.value);
      close();
    }
  });

  clear.addEventListener("pointerdown", (e) => {
    e.preventDefault(); // don't steal focus — the keyboard stays up
    setValue("");
    input.focus();
    open();
  });

  syncClear();
  return {
    remember,
    /** Call after setting input.value from outside. */
    sync: syncClear,
    close,
  };
}
