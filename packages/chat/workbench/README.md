# Workbench

A page that draws `@librechat/chat` from its sources inside a third-party page, and a command that
measures it. Nothing here is published.

```sh
cd packages/chat
npm run workbench   # http://127.0.0.1:4270, updates on save
npm run measure     # every view once, into workbench/.cache/runs/latest
```

Both need only `npm ci` at the repository root. A workspace the sources import from its build is
built the first time.

## The page

The address names the view, so a link reproduces it.

- `/` shows one scenario in a host page.
- `/gallery` shows all of them.
- `/compose` shows one chat twice: `Composed.tsx`, which puts the panel together from the parts the
  package exports, beside the stock `ChatPanel`. The two must look the same, and `measure` draws
  `streaming` on both. Edit `Composed.tsx` to try a layout a host might want.
- `/history` is a host that draws the history itself, outside the panel. `History.tsx` holds the list:
  it marks the open chat, opens one through the controller, keeps an entry of the host's own between
  the chats, and is read again when a chat is created, a reply finishes and a title arrives. It has
  two saved chats of its own and ignores `scenario`.

| Parameter  | Values                                                  |
| ---------- | ------------------------------------------------------- |
| `scenario` | a name in the list below                                |
| `frame`    | `panel` (420 px), `wide`, `page`                        |
| `mode`     | `light`, `dark`                                         |
| `theme`    | `default`, `reference`                                  |
| `layer`    | `before`, `after`: where the host's cascade layer sorts |
| `speed`    | `real`, `fast` (a step per frame), `instant`            |
| `backend`  | `replay`; `live` too when started with `--live`         |
| `panel`    | `stock`, `composed`                                     |
| `bar`      | `off` hides the controls                                |

- `empty` is a new chat, and `short` a saved one with the host's table open.
- `streaming` sends a turn with reasoning, text, a tool whose body the host draws, and a chart the
  host draws whole.
- `long` is a chat of 200 turns.
- `reopened` joins a reply half way.
- `failed` holds a stopped, a cancelled and a failed turn.
- `resources` draws a chart, a table and a button where a saved reply names them, then sends a turn
  that places two in a carousel and one from the saved reply.
- `cards` is not a chat: it draws tool, reasoning and error cards in each state they can end in.
- `artifacts` draws the rows of the artifact tools in each state, and the row that opens an artifact.
- `clickhouse` draws the optional card for a ClickHouse server's tools in each state, with a stand-in
  chart and action of the host's, and once without either.

Type `@` in any of them for the host's tables, which it has at hand, and its reports, which take as
long as a request would.

The panel runs its real backend. Its requests are answered in the page, so nothing reaches a
network. To draw a running LibreChat instead:

```sh
npm run workbench -- --live
```

`WORKBENCH_BACKEND` is its address, `http://localhost:3080` unless set. The page uses the session
this browser holds for the host name in its address, so open `http://localhost:4270` if you signed
in at `localhost`. Without one, put an access token in `WORKBENCH_TOKEN`; the dev server adds it to
each request and the page never sees it.

### Adding a scenario

A scenario is a fixture and one entry in `catalog` in `scenarios.ts`. The controls, the gallery and
the measure command read their list from there. An entry is one of two kinds:

```ts
export const catalog = {
  /* A conversation in the stock panel: what it holds, and the reply a send replays. */
  renewals: { id: 'renewals', title: 'Renewals', messages, prompt, reply, send: true },
  /* Anything else the package draws, from a component in `scenes/`. */
  cards: { draw: Cards, looks: true },
};
```

A scene is drawn inside `ChatRoot` and is over once it is drawn. One that plays something, such as a
preview that fills in, sets `plays: true` and calls the `done` prop when it ends; its `enter` prop
moves the counts to the `stream` phase. `looks: true` also measures a scenario dark, in the
reference theme and under the host's styles.

Store a new baseline afterwards. Use invented content only; the repository is public.

### How a chat reaches its scenario

- `Panel.tsx` gives the panel a controller that opens the scenario's chat with its agent chosen.
- `drive.ts` does the rest by hand, because the controller has no call for it: it expands a card, and
  it types the prompt and clicks Send.
- `replay/wire.ts` answers the page's `fetch` and `XMLHttpRequest` for an address that does not
  exist. `extendBackend` is not used for this: the panel's recovery depends on its stock sending and
  streaming calls, and this way they run as they ship.

## The measure command

It builds the page for production with React's profiling renderer and opens each view in one
Chromium. It always ends: a view that takes over 20 s is marked `timeout`, its browser is killed and
the next view gets a new one, and the whole run stops after 210 s. The exit code is 0 only when
every view was measured.

```sh
npm run measure -- --only streaming   # the views whose name starts with this
npm run measure -- --compare          # also print what moved since baseline.json
npm run measure -- --save             # store this run as baseline.json
npm run measure:test                  # the deadlines and the comparison
```

`measure.mts` lists the other options.

**A pull request that touches rendering quotes the output of `--compare`.** When the change is meant
to move a number, it stores the new baseline too.

### Reading `report.json`

`views` holds one entry per view, with the `url` that reproduces it and its screenshot.

| Field            | Meaning                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `status`         | `ok`, `timeout` or `failed`; the last two carry a `reason`                   |
| `firstContentMs` | From the first render to the first message, or to the composer of a new chat |
| `phases`         | What React did, by phase                                                     |
| `gaps`           | Milliseconds between frames while the reply streamed                         |
| `longTasks`      | Tasks over 50 ms                                                             |
| `nodes`          | DOM elements at the end                                                      |
| `heapMb`         | JS heap at the end, after a collection                                       |

The phases are `open` (until a turn is sent), `send`, `stream` (from the reply's fifth step) and
`settle` (from its end). Each holds:

- `commits` and `reactMs`, React's own time without layout and paint.
- `settledRows`: saved messages drawn again, or mounted again. It is 0 in `stream`, and a rise there
  fails `--compare`.
- `parts`: components mounted, drawn again and their time, for the `history`, `header`, `composer`,
  `settled` rows, `live` rows and `shell`, which is the rest. The probe knows the first three by
  component name; rename one and `owners` in `probe.ts` needs the new name.
- `again`: the components drawn again most often.

Counts in a turn the page sends are the same on every run, so any change is reported. Counts while a
chat opens or is joined half way shift slightly, and times shift with the machine, so they have
tolerances, stated in `compare.mts`. Times are compared only with a baseline from the same machine.
