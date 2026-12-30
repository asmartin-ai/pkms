# X bookmarks extension

Sort your X (Twitter) bookmarks without leaving the page. On your X bookmarks each post gets a
panel beside it; on a phone, one dock at the bottom follows the post you are reading. Choices go to
an offline folder in the browser and sync to PKMS later.

## Routes

| Route | Key | Where it lands after a sync |
| --- | --- | --- |
| Act | `1` | `vault/inbox/`, as an open task (`x_route: act`) |
| Vault | `2` | `vault/inbox/` (`x_route: reference`) |
| Life OS | `3` | `vault/inbox/` (`x_route: life-os`) |
| Read | `4` | `exports/content-hoarder/x-bookmarks.json` |
| Fun | `5` | `exports/content-hoarder/x-bookmarks.json` |
| Let go | `6` | Nowhere. The choice is recorded so the sorter learns from it. |

Everything that becomes knowledge or work passes through the one PKMS inbox, so `/fold` still
decides its final home. Nothing is written into the life-os repository directly. The extension never
removes or changes a bookmark on X.

`0` decides the post in focus for you. `Alt+Shift+K` shows or hides the panels.

You can still change a route or add a note after a sync. The inbox note is updated in place. If you
edited it by hand, your edits stay and the new note is added at the end. If it was already folded,
a new note arrives as a fresh capture.

Long posts are saved whole, even when X shows only the start with **Show more**. A saved text that
ends in `…` means X did not provide the rest. Quoted posts are saved as X shows them.

## Install on desktop

Firefox only keeps extensions that Mozilla has signed. Signing is free and unlisted: the extension
does not appear in the public add-on store.

1. Sign in at [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/) and create
   API credentials.
2. Sign it. Enter the two values when asked; they are not saved.

   ```sh
   read -r -p "JWT issuer: " WEB_EXT_API_KEY
   read -rs -p "JWT secret: " WEB_EXT_API_SECRET
   export WEB_EXT_API_KEY WEB_EXT_API_SECRET
   bun run sign:x-bookmarks
   ```

3. In Firefox, open `about:addons`, choose the gear, then **Install Add-on From File**, and pick the
   `.xpi` file in `exports/x-bookmarks/`.

To release a change, raise `version` in `manifest.json` and repeat steps 2 and 3. Mozilla refuses a
version number it has already signed. Your sorted posts stay in place.

To try a change without signing, open `about:debugging#/runtime/this-firefox`, choose **Load
Temporary Add-on** and pick `src/pkms/web_ext_bookmarks/manifest.json`. Firefox removes temporary
add-ons, and the choices stored in them, when it closes.

## Install on Android

Firefox for Android 142 or newer runs the same signed file.

1. Copy the `.xpi` file to the phone.
2. In Firefox, open **Settings**, then **About Firefox**, and tap the Firefox logo five times.
3. Go back to **Settings**, choose **Install Extension from File**, and pick the file.

To try a change without signing, connect the phone over USB and run
`npx web-ext run --target firefox-android --source-dir src/pkms/web_ext_bookmarks`.

## Connect it to PKMS

If PKMS runs on more than one machine, connect to the one that owns the vault. Captures land in the
vault of the machine you sync with.

1. Restart `pkms serve` so it has the sync endpoint.
2. Click the extension's toolbar button to open the offline folder page.
3. Paste your PKMS link with its token: `http://localhost:8765/web/?token=YOUR_TOKEN`. A phone needs
   the HTTPS address you already use for the PWA. Firefox asks for permission to reach it.
4. Press **Sync with khaos**.

It also syncs every 15 minutes. That background sync skips choices younger than two minutes so you
can still undo them. Each device downloads the choices made on the others and learns from them. If
two devices disagree, the later choice wins.

### Without a connection

**Save as a file** writes the waiting posts to `khaos-bookmarks/` in your downloads folder. Read
them on the PKMS machine with:

```sh
PKMS_X_BOOKMARKS_DIR=~/Downloads/khaos-bookmarks pkms ingest x-bookmarks
```

Without the variable it reads `.incoming/x-bookmarks/`. Files can be read again safely; a post is
filed once.

### Into content-hoarder

From the content-hoarder checkout:

```sh
bun run src/cli.ts import /path/to/PKMS/exports/content-hoarder/x-bookmarks.json --source twitter
```

## How it sorts for you

**Sort for me** handles every post loaded so far. **Auto** handles one.

1. A small model in the extension learns from your own choices: the author, linked sites, words and
   media. It starts sorting after 12 choices, and only when it is at least 70% confident and has seen
   something like the post before. Each result shows its reason.
2. Posts it is unsure about stay unsorted. If you turn on **Ask a cheap LLM**, they go through
   `pkms serve` to the model named by the `route-llm-base-url`, `route-llm-api-key` and
   `route-llm-model` secrets, with a few of your past choices as examples. This is the model the
   router uses, and it shares `route_llm_daily_cap` in `tuning.json`. The key never reaches the
   browser.

Automatic results are not used for training until you press **Good call** or change them, so a
mistake cannot teach itself. The folder page shows how often its guess matched your choice.

## When X changes its page

The extension finds the page by its address (`x.com/i/bookmarks`, which X may redirect to
`x.com/i/history`) and posts by X's `data-testid` attributes. All of them are in
`src/pkms/web_ext_bookmarks/content/extract.js`; if panels stop appearing, start there.
