// A small YYYY-MM-DD field with its own calendar popover.
//
// The native <input type="date"> is what this replaces: inside the desktop
// webview its picker is a cramped, half-styled affair that fights the rest
// of the UI, and typing into it is worse — the segmented field swallows
// keystrokes and can't hold a partly-typed or empty value, which watch
// history needs (a viewing you remember without a date is still a viewing).
// So: a plain text input you can type into or leave blank, plus a calendar
// for when clicking is easier than counting back to last Tuesday.

const DAYS = ["m", "t", "w", "t", "f", "s", "s"];
const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

export const todayIso = () => {
  // local calendar day, not UTC — toISOString() rolls over hours early for
  // anyone west of Greenwich, and "watched today" would land on tomorrow
  const now = new Date();
  return iso(now.getFullYear(), now.getMonth(), now.getDate());
};

const pad = (n) => String(n).padStart(2, "0");
const iso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;

/** Accepts what people actually type: 2025-06-01, 2025/6/1, 20250601.
 * Returns a canonical YYYY-MM-DD, or "" if it isn't a real date. */
export function parseDate(text) {
  const s = (text ?? "").trim();
  if (!s) return "";
  const digits = s.replace(/\D/g, "");
  let y, m, d;
  if (digits.length === 8) {
    [y, m, d] = [+digits.slice(0, 4), +digits.slice(4, 6), +digits.slice(6, 8)];
  } else {
    const parts = s.split(/[^\d]+/).filter(Boolean).map(Number);
    if (parts.length !== 3) return "";
    [y, m, d] = parts;
  }
  if (!(y >= 1000 && y <= 9999) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return "";
  const probe = new Date(y, m - 1, d);
  // catches the 31st of a 30-day month, feb 30, and friends
  if (probe.getMonth() !== m - 1 || probe.getDate() !== d) return "";
  return iso(y, m - 1, d);
}

/** Wire a text input + trigger button to the shared calendar popover.
 * The input stays a normal text input the whole time — the calendar just
 * writes into it. */
export function attachCalendar(input, trigger) {
  const pop = document.getElementById("cal-pop");
  let shown = new Date();

  const close = () => {
    pop.hidden = true;
    pop.replaceChildren();
  };

  const pick = (y, m, d) => {
    input.value = iso(y, m, d);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    close();
    input.focus();
  };

  const draw = () => {
    const y = shown.getFullYear();
    const m = shown.getMonth();
    pop.replaceChildren();

    const head = document.createElement("div");
    head.className = "cal-head";
    const nav = (label, delta) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cal-nav";
      b.textContent = label;
      b.addEventListener("click", () => {
        shown = new Date(y, m + delta, 1);
        draw();
      });
      return b;
    };
    const title = document.createElement("span");
    title.className = "cal-title";
    title.textContent = `${MONTHS[m]} ${y}`;
    head.append(nav("‹", -1), title, nav("›", 1));
    pop.append(head);

    const grid = document.createElement("div");
    grid.className = "cal-grid";
    for (const d of DAYS) {
      const cell = document.createElement("span");
      cell.className = "cal-dow";
      cell.textContent = d;
      grid.append(cell);
    }
    // weeks start monday: js getDay() is sunday-first, so rotate
    const lead = (new Date(y, m, 1).getDay() + 6) % 7;
    for (let i = 0; i < lead; i++) grid.append(document.createElement("span"));

    const days = new Date(y, m + 1, 0).getDate();
    const current = parseDate(input.value);
    const now = todayIso();
    for (let d = 1; d <= days; d++) {
      const value = iso(y, m, d);
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "cal-day";
      cell.textContent = d;
      if (value === current) cell.classList.add("selected");
      if (value === now) cell.classList.add("today");
      if (value > now) cell.disabled = true; // you can't have watched it yet
      cell.addEventListener("click", () => pick(y, m, d));
      grid.append(cell);
    }
    pop.append(grid);

    const foot = document.createElement("div");
    foot.className = "cal-foot";
    const quick = (label, value) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "link-btn";
      b.textContent = label;
      b.addEventListener("click", () => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        close();
      });
      return b;
    };
    const yest = new Date();
    yest.setDate(yest.getDate() - 1);
    foot.append(
      quick("today", now),
      quick("yesterday", iso(yest.getFullYear(), yest.getMonth(), yest.getDate())),
      quick("clear", ""),
    );
    pop.append(foot);
  };

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!pop.hidden) return close();
    shown = new Date(`${parseDate(input.value) || todayIso()}T00:00:00`);
    // a modal <dialog> paints in the top layer, above everything still in
    // the normal document — so the popover has to move inside it or it
    // opens invisibly behind the backdrop. It's position:fixed either way,
    // so the coordinates below don't care where it lives.
    (input.closest("dialog") ?? document.body).append(pop);
    pop.hidden = false;
    draw();
    // position under the trigger, nudged back inside the viewport
    const box = trigger.getBoundingClientRect();
    const left = Math.min(box.left, window.innerWidth - pop.offsetWidth - 8);
    const top =
      box.bottom + pop.offsetHeight + 8 > window.innerHeight
        ? box.top - pop.offsetHeight - 4
        : box.bottom + 4;
    pop.style.left = `${Math.max(8, left)}px`;
    pop.style.top = `${Math.max(8, top)}px`;
  });

  // typing straight into the field is the fast path; tidy it up on the way
  // out so the stored value is always canonical
  input.addEventListener("blur", () => {
    const parsed = parseDate(input.value);
    if (parsed) input.value = parsed;
  });

  window.addEventListener("pointerdown", (e) => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== trigger) close();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) {
      e.stopPropagation();
      close();
    }
  });

  return { close };
}
