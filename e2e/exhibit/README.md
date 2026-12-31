# Standalone artifacts in a browser

Serves made-up artifacts through the same request handler and the same two frames as LibreChat.
There is no account, model or database. LibreChat's panel around them is on `/panel/`. The server
code is read from source, and the reader page and the panel are built at each start, which takes
about 20 seconds; restart the server after a change.

| Command                                | What it does                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `npm run e2e:exhibit:serve`            | Gallery on `http://localhost:4280`, artifacts on `http://artifacts.localhost:4280`               |
| `npm run e2e:exhibit:capture [folder]` | One screenshot per case, light and dark, and `run.json`. Default folder: `e2e/exhibit/.captures` |
| `npm run e2e:exhibit`                  | Isolation tests in Chromium, Firefox and WebKit, and the ones with `@chrome` in Chrome           |

`EXHIBIT_PORT` changes the port. The tests need `npx playwright install chromium firefox webkit`
and an installed Chrome.
Add `-- --project=chromium` to run them in one browser.

## Cases

`?case=<name>&theme=<light|dark>` opens one case. They are in `versions.mts`: `dashboard`,
`document`, `diagram`, `broken`, `error`, `blank`, `unreadable`, `slow` and `expired`. A new entry
there appears in the gallery and in the captures.

The word at the top right is what the host page knows: `shown` once the artifact has answered,
`no answer` after three seconds without one. `failed` means that our reader page could not
show a document or diagram; the button next to it loads it again. A page whose script fails also says `shown`.

## The panel

`/panel/` shows LibreChat's panel (`client/src/components/Exhibit`) in each of its states, with the
app's styles and texts. The last ones open an artifact with several versions, which `library.mts`
keeps in memory; a version restored there is gone after a restart. `faulty`, `undrawn` and `empty` have
something wrong with them, and the ones that begin with `live` read made-up data from `live.mts`. `?state=shelved-<case>` opens any case of `versions.mts` with the whole panel,
and `/api/artifacts/shelved-<case>/versions/1/report` answers what was last reported about it. `?state=<name>&theme=<light|dark>` opens one; the names are in
`panel/states.mts`. The page needs the built packages: `npm run build:data-provider` and
`npm run build:client-package`.

## Visuals in a chat

`/panel/?drawn#<JSON list of pages>` shows the pages as visuals that a model has drawn in one message.
`visual.spec.mts` tries the same thirteen ways of reaching another server from there, and tests the
height, the theme, the focus and what happens when a visual stops answering.

## Captures always end

A case has 15 seconds and the run five minutes. A case that hangs is recorded as `timeout`, its
browser process is killed, the run goes on, and the exit code is 1. To try it:
`EXHIBIT_CAPTURE_HANG=error npm run e2e:exhibit:capture`.

## What the isolation tests prove

For thirteen ways of reaching another server, such as `fetch`, a form, a popup or a navigation, the
test first opens the page without our policy and requires the request to arrive. It then opens the
same page as an artifact and requires that nothing arrives. Peer connections are refused through the `Connection-Allowlist`
header, so that one is tested in Chrome 152 or later. Firefox and Safari ignore the header.

A live page, one whose version lists calls, tries all of these too, and nothing may arrive. It also
looks for peer connections in the ways of `RETURNS` in `leaks.mts` and may find none, and it may not
use the window of a child frame.

What a person allows, sees and takes back of a live page is in `live.spec.mts`. Live data is shown
only in Chrome 152 or later, so these tests run in the installed Chrome. In Firefox and WebKit one
test requires that nothing is read.

An artifact can show others inside itself. In `embed.spec.mts` the page around one tries to read it,
to put a page of its own in its place and to lead its frame elsewhere, also to a second artifact that
helps it. Every test runs with one host for all artifacts and with a host for each. `board.mts` has
these pages and LibreChat's side of the messages.

Documents and diagrams are shown by our own reader page (`client/src/exhibit/reader`). One test gives
it a document and a diagram that try to run scripts and to load from another server, and requires
that nothing runs and nothing arrives.
