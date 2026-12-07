# shelf

*Do I already own this?* — a quiet catalog for a physical Blu-ray / DVD /
4K collection.

There are two halves. The **desktop app** is the real thing: it holds the
database, looks up discs, finds cover art, and is the only place anything
can be edited. The **web view** is a search page over your shelf that
lives on a URL, so you can check what you own from a phone in a shop.
Adding discs is done by scanning barcodes with your phone, which sends
them to the desktop app over your network.

None of the pieces are required. The desktop app on its own is a complete
catalog; the phone scanning and the web view are things you can add later.

---

## 1. Install the desktop app

You need Rust and the GTK/WebKit development libraries Tauri builds
against.

On Fedora:

```sh
sudo dnf install -y rust cargo git \
  webkit2gtk4.1-devel openssl-devel curl wget file \
  libappindicator-gtk3-devel librsvg2-devel gcc gcc-c++ make
cargo install tauri-cli --version '^2'
```

On Debian/Ubuntu the same packages are named `libwebkit2gtk-4.1-dev`,
`libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`,
`build-essential`. Anything else: the current list is in the
[Tauri prerequisites](https://tauri.app/start/prerequisites/).

Then build it:

```sh
git clone <your fork of this repo> shelf
cd shelf/src-tauri
cargo tauri build
```

The first build takes a while — it's compiling the whole dependency tree.
When it finishes you'll have installable packages under
`target/release/bundle/`:

```sh
# fedora
sudo dnf install -y target/release/bundle/rpm/shelf-0.1.0-1.x86_64.rpm
# debian/ubuntu
sudo dpkg -i target/release/bundle/deb/shelf_0.1.0_amd64.deb
```

`shelf` then shows up in your application launcher.

> The `appimage` bundle target fails on Fedora unless `linuxdeploy` is
> installed. You can ignore it — the rpm and deb are built first and are
> what you want.

To run it without installing (handy while changing things):

```sh
cd src-tauri && cargo tauri dev
```

There is deliberately no npm/webpack/vite step. The frontend is plain
HTML, CSS and JavaScript in `ui/`, compiled into the binary as-is. That
also means **editing `ui/` doesn't change an already-installed app** —
rebuild and reinstall, or use `cargo tauri dev`.

Your collection lives in `~/.local/share/com.johnathan.shelf/shelf.db`
(SQLite) with cached cover images beside it in `covers/`. Back it up with
⋯ → *save a backup…*, which writes a plain JSON file.

## 2. Add API keys (optional, both free)

Open the app, click **⋯** in the toolbar, and find **api keys**. Neither
key is required — without them you still get box art and barcode lookups,
just fewer of them.

**TMDB** gives you posters, director, runtime, genres and a synopsis, and
is the one worth having.

1. make an account at [themoviedb.org](https://www.themoviedb.org/)
2. Settings → API → request an API key, choose the "Developer" option
3. answer the short form (a personal media catalog is a fine reason)
4. copy the **API Key (v3 auth)** — a 32-character string — and paste it
   into the tmdb box in the ⋯ menu, then hit *save*

The app checks the key against TMDB immediately and tells you whether it
works.

**UPCMDB** is a fallback for barcode lookups. Barcodes are normally
resolved through a keyless service that allows about 100 lookups a day; if
you're cataloging a large collection in one sitting you'll hit that
ceiling. A free key at [upcmdb.com](https://upcmdb.com/) adds 500 lookups
a month. Paste it into the upcmdb box the same way.

Keys are stored in your local database and are never committed to git or
sent anywhere except the service they belong to.

## 3. Add discs by scanning with your phone

The desktop app listens on port 7788 for barcodes. Your phone scans a disc
and sends the number; the desktop looks up the title, adds it, fetches
cover art, and replies with a line of text your phone shows as a
notification.

Open **⋯ → phone scanning…**. You'll see an address
like:

```
http://your-machine.local:7788/scan?token=…&code=
```

Copy it — you'll paste it into your phone in a moment.

### iPhone

iOS can do this without installing anything, using the built-in Shortcuts
app:

1. open **Shortcuts** → **+** for a new shortcut
2. add the action **Scan QR/Bar Code**
3. add **Get Contents of URL** and paste the address as the URL
4. drag the **Scanned Code** variable to the very end, so it lands after
   `code=`
5. add **Show Notification** with **Contents of URL** as the body
6. name it, then add it to your home screen

The first run asks for "local network" permission — allow it, or nothing
will reach the desktop.

### Android

Same idea, with any app that can scan a barcode and fire off an HTTP
request. [HTTP Shortcuts](https://http-shortcuts.rmy.ch/) (free, on
F-Droid and Play) does both in one: create a shortcut with the address
above as the URL, add a variable whose type is *barcode scan*, and place
that variable at the end after `code=`. Put the shortcut on your home
screen and it behaves exactly like the iOS one.

### Making it work off your home wi-fi

By default the address is either `your-machine.local` (mDNS) or a raw LAN
IP. Both need the phone and desktop on the same network, and the IP can
change when your router hands out a new lease.

If you install [Tailscale](https://tailscale.com/) on both the desktop and
the phone and sign them into the same tailnet, the app notices and offers
a `*.ts.net` address instead. That one keeps working from anywhere — a
friend's wi-fi, cell data — and never changes. This is the setup worth
having if scans have been unreliable.

If scans time out on your own network, the desktop firewall is the usual
cause:

```sh
sudo firewall-cmd --permanent --add-port=7788/tcp && sudo firewall-cmd --reload
```

Test it any time by opening `http://<address>:7788/` in the phone's
browser — it answers "shelf is listening".

Unknown barcodes are still added, titled `unknown (<code>)`, so a scanning
session never silently drops a disc. Scanning the same code again retries
the lookup and fixes the entry in place.

## 4. Publish the web view

This puts a search page over your collection on the internet, at a URL
you can open on a phone. It's one box — type a title, a director or a
barcode and it answers "yes — you have it" or "not on the shelf", with a
tap-for-details sheet. No editing, no browsing modes; that's what the
desktop app is for.

The mechanism is a static site: the desktop app writes your collection to
`ui/movies.json`, copies small (~400px) copies of the covers next to it,
and pushes the result to GitHub. GitHub Pages serves the `ui/` folder.

**One-time setup:**

1. push this repository to GitHub (a private repo works — Pages sites are
   public either way on free accounts, so use a public repo if you'd
   rather it be honest about that)
2. on GitHub: **Settings → Pages → Source → GitHub Actions**
3. the included workflow at `.github/workflows/pages.yml` handles the rest
   — it publishes the `ui/` directory on every push to `main`
4. in the app: **⋯ → publishing setup… → choose repo folder…** and
   pick your local checkout — the top level, *not* the `ui` subfolder

**From then on:** hit **publish collection now** whenever you want the
phone to catch up. It commits and pushes, the workflow runs, and a minute
later `https://<you>.github.io/<repo>/` shows the new state.

Pushing uses the `git` on your PATH with whatever credentials it already
has, so make sure `git push` works from that folder in a terminal first.

On the phone, open the URL and use "Add to Home Screen" — it installs as a
web app, and caches itself so it still opens with no signal. The
collection data is fetched fresh when there's a connection and falls back
to the last copy when there isn't.

## Using it

**Views.** Three of them — `1` `2` `3`, or cycle with `g`:

- **covers** — the art, sized by the toolbar slider
- **list** — dense rows: title, year, format, director, runtime, last watched
- **sheet** — every field in a spreadsheet. Click a cell to edit it, `Enter`
  to commit and drop down a row, `Tab` to move across, `Esc` to cancel.

**Filters.** The sidebar (`F4`) lists every format, genre and decade with
its count, plus seen / unseen and **needs attention** — scans nothing
could identify, and entries still missing a cover or a year. Click to
filter, click again to clear. Search matches titles, directors, genres,
notes and barcodes, ignoring case, accents and punctuation.

**Details.** Click a cover to open it in the details pane on the right
(`←` `→` step through what's on screen); double-click, or `e`, to edit.
`c` jumps straight to finding a better cover.

**Adding by hand.** `add` (or `n`). The drawer is in two halves: *look
it up* searches — type a barcode or a title, pick a title to fill in the
details, pick a cover — and *the entry* is what actually gets saved. Any
field can be overridden by hand, and pasting an image address into "cover
url" always works if nothing on offer is the right edition.

**Watching.** There's no watched checkbox. A film counts as watched once
there's something in its watch history, and each entry can carry a date
and a note ("with dad, projector"). Log one from the right-click menu, or
open **watch history…** to backfill dates. Leave the date blank if you
know you've seen it but not when.

**Movie night** (`m`) picks something at random with a bit of drama,
honouring the format / genre / decade filters, and skipping what you've
already seen unless you tell it otherwise.

**Stats** (⋯ → stats…) — counts by format, how much you've actually
watched, hours of unseen film, decades, genres and most-collected
directors. Click a row to filter by it.

**Themes** — ⋯ → theme: system (follows the OS), light, dark, the
original warm "shelf" look, and the usual suspects (solarized, nord,
dracula, gruvbox, catppuccin, tokyo night). `?` lists the keyboard
shortcuts.

**Right-click** anything, in any view, for the rest: details, edit, find
a better cover, log a watch, watch history, round the cover's corners,
open IMDb, delete.

**Filling gaps.** ⋯ → *fill in missing covers & details* walks the whole
collection looking up anything still missing art, director, runtime or
genres, and downloads every cover into the local cache so the app (and the
published web view) work offline.

## Where things are

```
ui/                vanilla frontend, no build step — also the published site
  app.html         the desktop app: toolbar, sidebar, views, drawers
  index.html       the published search page
  css/base.css     themes (tokens) + shared primitives
  css/app.css      desktop layout     css/search.css   search page
  js/store.js      the seam: SQLite under the desktop, movies.json in a browser
  js/main.js       desktop controller
  js/search.js     search page
  js/match.js      forgiving search matching, shared by both
  js/views.js      grid / list / csv rendering
  js/theme.js      theme picker
  js/lookup.js     barcode, blu-ray.com and TMDB lookups
  js/datefield.js  the date field and its calendar
  movies.json      published snapshot — written by the desktop app
src-tauri/src/
  lib.rs           Tauri commands
  db.rs            SQLite schema and migrations
  lookup.rs        barcode lookups (from Rust, to dodge the webview's CORS)
  server.rs        the port-7788 scan server (also serves covers to the app)
  thumbs.rs        ~400px cover thumbnails
  publish.rs       writes movies.json and pushes it
```

`CLAUDE.md` has the longer architectural version, including why each
external service is called the way it is.
