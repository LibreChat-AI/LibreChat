# @librechat/chat

`@librechat/chat` contains LibreChat's chat state, transport and message components. For the
supported install and upgrade contract, see [External React host](#external-react-host).
The implementation reference below is for LibreChat maintainers and is not a public API promise.

## Entries

| Import                           | What it holds                                                        |
| -------------------------------- | -------------------------------------------------------------------- |
| `@librechat/chat`                | The core: chat state and the generation transport. No React.         |
| `@librechat/chat/react`          | Hooks, contexts and the host providers an app fills in.              |
| `@librechat/chat/host`           | Scoped theme and portal primitives for an external React host.       |
| `@librechat/chat/components`     | The message, part, composer and side-chat components.                |
| `@librechat/chat/clickhouse`     | An optional card for the tools of a ClickHouse server.               |
| `@librechat/chat/locales/*`      | The strings the components show, one JSON file per language.         |
| `@librechat/chat/style.css`      | The package's own hand-written rules, for an app that runs Tailwind. |
| `@librechat/chat/standalone.css` | Everything, compiled, for an app that does not.                      |

The strings and the compiled stylesheet are written by their own steps, `npm run build:locales` and
`npm run build:css`, which `prepack` runs after building the bundled distribution.

## Styles

The components are drawn with Tailwind utilities and the client package's color roles. Pick one of
the two ways to load them.

### An app without Tailwind

Import one file and put the `librechat` class on the element the chat renders in:

```css
@import '@librechat/chat/standalone.css';
```

```tsx
<div className="librechat">{/* the chat */}</div>
```

The file holds the utilities both packages use, the tokens with their stock values, and both
packages' stylesheets. Two things keep it out of the rest of the page:

- Every rule that paints applies only inside `.librechat`, at no added specificity. Tailwind's
  reset does not reach the page around the chat, and neither do class names such as `.table` or
  `.collapse`.
- All of it sits in one cascade layer, `librechat`. A rule of the app's that is in no layer wins
  over it without having to outrank a selector. That includes a reset: if the app's own reset is
  unlayered and should lose to the chat, import it into a layer and sort it first.

  ```css
  @import './reset.css' layer(reset);
  @layer reset, librechat;
  ```

  Styles the app keeps in layers of its own are the exception, for components it draws inside the
  chat, such as a tool body in `slots`: between layers the one named later wins, whatever the
  selectors. Load `standalone.css` before those styles, or, where the chat's stylesheet arrives
  later (a panel loaded on demand), name its layer ahead of them:

  ```css
  @layer librechat; /* first, above the app's own @layer rules and imports */
  ```

Theme defaults are scoped to `.librechat`. Pass that element as the `target` of
`ThemeProvider` from `@librechat/chat/host` to keep theme updates off the document root.

### LibreChat workspace build with Tailwind 4

This is for the LibreChat workspace build only. External React hosts, including hosts using
Tailwind, should import `standalone.css` for the complete packaged styles and math fonts.

Follow the client package's [Tailwind setup](../client/src/theme/README.md): its preset, its
`theme.css`, its `style.css` and class-based dark mode. Then add this package's build to the
content Tailwind reads, and its stylesheet to the imports:

```js
content: [
  './src/**/*.{js,jsx,ts,tsx}',
  './node_modules/@librechat/client/dist/**/*.{js,mjs,cjs}',
  './node_modules/@librechat/chat/dist/**/*.{js,mjs,cjs}',
],
```

```css
@import 'tailwindcss';
@import '@librechat/client/theme.css';
@import '@librechat/client/style.css';
@import '@librechat/chat/style.css';
@config '../tailwind.config.js';
```

The typography of a reply (`.prose`, `.markdown`, `.message-content`) is in
`@librechat/client/style.css`.

## Menus, dialogs and tooltips

A menu, a dialog, a popover or a tooltip renders at the end of `<body>`, outside the element the
chat is in. With `standalone.css` that is outside the `librechat` class, so name the element they
render into with `PortalProvider`:

```tsx
import { PortalProvider } from '@librechat/client';

<PortalProvider className="librechat">
  <div className="librechat">{/* the chat */}</div>
</PortalProvider>;
```

Given a `className`, the provider keeps an element of its own at the end of `<body>` with that
class. Pass `container` to use an element of the app's. An app that owns its whole page can skip
the provider and put `librechat` on `<html>`.

## Strings

The components name their copy by key and read it through `react-i18next`. Each language file
holds the keys the chat UI can show, with the copy LibreChat ships, and `index.json` lists the
languages:

```tsx
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '@librechat/chat/locales/en.json';
import de from '@librechat/chat/locales/de.json';

const i18n = createInstance();
await i18n.use(initReactI18next).init({
  lng: 'de',
  fallbackLng: 'en',
  resources: { en: { translation: en }, de: { translation: de } },
  interpolation: { escapeValue: false },
});

<I18nextProvider i18n={i18n}>{/* the chat */}</I18nextProvider>;
```

The app owns the i18next instance, so it decides the language and can add or replace any key.

## Theme

Wrap the chat in `ThemeProvider` from `@librechat/client`. It applies the stock theme, or a
`ThemeDefinition` of the app's, by setting custom properties, and it toggles the `dark` class the
dark styles follow. The client package's [theme guide](../client/src/theme/README.md) covers the
roles a theme can set.

## Code loaded on demand

The package loads some code on first need instead of with the page: the code highlighter's
grammars, and the math and code plugins a markdown renderer runs.

```tsx
import ReactMarkdown from 'react-markdown';
import { toRehypePlugins, useRehypeModules } from '@librechat/chat/react';

function Reply({ text }: { text: string }) {
  /* Null until KaTeX and the highlighter have loaded, and never loaded for text with no math or
     fenced code. The text renders at once and gains its formatting when they arrive. */
  const modules = useRehypeModules(text);
  return <ReactMarkdown rehypePlugins={toRehypePlugins(modules)}>{text}</ReactMarkdown>;
}
```

The loader imports KaTeX's stylesheet (`katex/dist/katex.min.css`) with the plugins, so the app's
bundler has to accept a stylesheet import, as Vite and webpack do. `rehype-katex` and
`rehype-highlight` are typed against the `unified` they were published with; cast the list where
your `react-markdown` is on another major.

To decide what a failed plugin load means, wrap the chat in `LazyImportProvider`. It receives the
load as a function and returns its promise. LibreChat uses it to reload a page whose files a newer
deploy has replaced:

```tsx
import { LazyImportProvider } from '@librechat/chat/react';

const load = <M,>(run: () => Promise<M>) =>
  run().catch((error) => {
    reportFailedLoad(error);
    throw error;
  });

<LazyImportProvider value={load}>{/* the chat */}</LazyImportProvider>;
```

Without the provider the load runs as written; the highlighter's grammars always do.

The remark plugins LibreChat's markdown uses are in the core entry: `remarkApproxTilde`,
`remarkSingleDollarMath` and the `langSubset` of languages a message highlights.

## Markdown

`Markdown` draws a reply the way LibreChat does: block by block while it streams, so only the
last block re-parses; newly arrived words fading in where the reader has smooth streaming on;
math and highlighted code once their plugins have loaded; and an error boundary that redraws the
text with fewer plugins if the tree throws. `MarkdownLite` is the lighter renderer a card uses
for text it shows whole.

```tsx
import { Markdown, MarkdownLite } from '@librechat/chat/components';

<Markdown content={reply} isLatestMessage={true} />
<MarkdownLite content={toolOutput} codeExecution={false} />
```

A part draws its text with these two unless the host names a `renderMarkdown` of its own, and an
attached image with the package's `Image` unless the host names a `renderImage`.

Both renderers read the message parts host. These members are optional and change what a reply
can do:

| Host member          | With it                                                     | Without it                          |
| -------------------- | ----------------------------------------------------------- | ----------------------------------- |
| `markdownExtensions` | A reply parses the host's own syntax and draws its elements | The package's markdown alone        |
| `renderCodeBlock`    | The host draws each fence, say with a run button and output | The package's `CodeBlock`           |
| `renderMermaid`      | The host draws a `mermaid` fence as a diagram               | The fence is an ordinary code block |
| `useFileDownload`    | A link to the user's own file downloads it                  | The link is an ordinary link        |
| `onBoundaryError`    | The host hears when a reply's tree threw                    | The fallback is drawn silently      |

`markdownExtensions` returns remark plugins, run after the package's own, and elements by node
name. LibreChat adds its artifacts, citations and embedded MCP resources this way. Without a `citation`
element, the markers a model writes for its sources are taken out of the text, and stay in code:

```tsx
const extensions = {
  remarkPlugins: [mentions],
  elements: { mention: ({ name }) => <Mention name={name} /> },
};

const host = createMessagePartsHost({ markdownExtensions: () => extensions });
```

Return the same object until the additions change. A host that runs code composes the package's
block: `CodeBlock` takes the run button as `renderRun` and what the runs printed as `output`.

### Visuals

A fenced block of the language `visual` is drawn as part of the reply. It holds one JSON object: a
`kind` (`line`, `area`, `bar`, `compare`, `flow`, `timeline` or `calculator`), a `title`, a `summary`
of one sentence, and the values of its kind:

````md
```visual
{"v":1,"kind":"bar","title":"Costs","summary":"Hosting costs most.","unit":"$",
 "x":["Hosting","Mail"],"series":[{"name":"2026","values":[1200,300]}]}
```
````

`v` is the version of the format. The host needs nothing for it, and a page without a visual loads no
code for one. A calculator's formulas are read by the package and never run as code. The series of an
`area` overlap and are never stacked, so it does not show the parts of a whole. A number that was
replaced by a marker such as `[PHONE_1]` leaves a gap, and the values and the table say "hidden".

A block is shown in words, its sentence and a table of its values, where it cannot be drawn: when its
version or kind is unknown, when it was cut off, or when it holds more than `VISUAL_LIMITS` allows. A
block with nothing to read stays code. For a surface that draws no visuals, `visualsToText(markdown)`
puts those words in place of each block, as a copied reply has them, and `visualsToSpeech(markdown)`
puts the sentence alone.

A visual of the kind `html` is a page that the model wrote itself. It stands below the JSON, in the
same fence. The package never runs it. A host with a place that cannot reach the chat or the network
draws it with `renderVisual`, and shows `describe(false)` where it does not. Without that slot people
read its title and its sentence.

To build a renderer of your own, the pieces are exported: `markdownElements` and
`markdownPreviewElements` (the elements, in the shape `react-markdown` takes), `MarkdownBlocks`,
`MarkdownErrorBoundary`, the plugin lists `BASE_REMARK`, `MATH_REMARK` and `replyRemark`, and
`CodeBlockProvider`, which numbers a tree's code blocks. Wrap a tree in `MediaContext.Provider`
to let an image a reply names by filename resolve to the attachment its run produced.

LibreChat parses math with `micromark-extension-llm-math` in place of `micromark-extension-math`,
by a bundler alias. Add the same alias to parse `\(...\)` and `\[...\]` exactly as it does.

## Message parts

A message is a list of parts: text, reasoning, tool calls, files. `Part` draws one of them with
the package's own cards:

```tsx
import { Part } from '@librechat/chat/components';

<Part part={part} isSubmitting={false} showCursor={false} isCreatedByUser={false} />;
```

Which card draws which part is a table, `partRenderers()`: parts by content type, agent tool
calls by tool name, and a generic card for any other tool. A host lays its own entries over it
with `extendPartRenderers`, the way an AI SDK app switches on `tool-<name>` parts:

```tsx
import { Part, partRenderers, extendPartRenderers } from '@librechat/chat/components';

const renderers = extendPartRenderers({
  tools: { get_weather: ({ toolCall }) => <Weather args={toolCall.args} /> },
  parts: { error: ({ part }) => <MyError text={part.error} /> },
  wrapTool: (card, props) => (
    <>
      {partRenderers().wrapTool?.(card, props)}
      <Approval call={props.toolCall} />
    </>
  ),
});

<Part
  part={part}
  renderers={renderers}
  isSubmitting={false}
  showCursor={false}
  isCreatedByUser={false}
/>;
```

To keep the package's tool card and change only what it shows when expanded, give a body by tool
name in `toolInfo` instead of a whole card in `tools`. The card keeps its header, status, expand,
attachments and sign-in prompt, and draws the body in place of its parameters and output:

```tsx
import { ChatPanel } from '@librechat/chat/host';
import { extendPartRenderers } from '@librechat/chat/components';
import type { ToolInfoProps } from '@librechat/chat/components';

function QueryTabs({ args, output }: ToolInfoProps) {
  /* `args` is the call's arguments as JSON text; `output` is the tool's result. */
  return <Tabs query={JSON.parse(args || '{}').query} results={output} />;
}

/* Built once, outside render: `slots` must stay the same object. */
const slots = { renderers: extendPartRenderers({ toolInfo: { run_select_query: QueryTabs } }) };

<ChatPanel baseUrl={url} headers={headers} sessionKey={account} slots={slots} />;
```

The name is the tool's full name in the message. For a tool of an MCP server that includes the
server, as in `run_select_query_mcp_warehouse`.

To give one body to many tools, such as all of one server's, add `matchToolInfo`. It is asked for
each tool that `toolInfo` does not name, and returns a body or nothing:

```tsx
const renderers = extendPartRenderers({
  matchToolInfo: ({ domain }) => (domain === 'warehouse' ? WarehouseBody : undefined),
});
```

`domain` is the name of the server or of the action's host, and `functionName` the tool's name
without it. Both reach the body as props too.

Each body mounts as a component of its own, so it may hold state such as the open tab; keep each
entry the same component, or that state resets. A name is looked up as the table's own entry, so
message data cannot reach an inherited member. A
tool with an entry in `tools` draws that card and ignores its `toolInfo` and `matchToolInfo`. With
neither, every card draws as before.

An error part draws the package's `ErrorMessage`; see [Errors](#errors). A web search draws the
package's card, with the message's streaming results from `SearchContext` and the image, shopping
and place strips under it. A subagent call draws the package's card: it finds the agent it runs as
through the messages host's `useAgentsMap`, and the share, strings and run's files through the
parts host's `useShare` and `useToolCallChrome`. A paused question and the approval controls are
the package's too; see [Paused runs](#paused-runs).

### ClickHouse tools

`@librechat/chat/clickhouse` is a body for the tools of a ClickHouse MCP server. It shows the query,
its rows in a table that can be paged and narrowed to some columns, services, tables and costs in
views of their own, and what the query read. It is drawn with
[Click UI](https://github.com/ClickHouse/click-ui), an optional peer that only a host of this card
installs:

```sh
npm install @clickhouse/click-ui dayjs
```

```tsx
import { ChatPanel } from '@librechat/chat/host';
import { clickHouseToolInfo } from '@librechat/chat/clickhouse';
import { extendPartRenderers } from '@librechat/chat/components';

const slots = { renderers: extendPartRenderers({ matchToolInfo: clickHouseToolInfo() }) };

<ChatPanel baseUrl={url} headers={headers} sessionKey={account} slots={slots} />;
```

Sort the styles of Click UI after the chat's, before either loads:

```css
@layer librechat, clickui;
```

The card and Click UI load together when the first such card is opened, about 420 kB gzipped with
styles; the entry itself is a few kilobytes. The host's bundler has to take the stylesheets that
Click UI's modules import. The card follows the mode of the chat, in Click UI's
colors, and takes the chat's own in high contrast. It leaves the page's colors, and a Click UI theme
the page has set, as they are. If it cannot load, or cannot draw a result, the
parameters and output are shown as for any other tool.

`clickHouseToolInfo` matches each server whose name contains `clickhouse`, in any case; its tools
are told apart by `functionName`. It takes two components of the host's:

| Option         | Receives                 | Without it                                  |
| -------------- | ------------------------ | ------------------------------------------- |
| `chart`        | `rows`, `config`, `mode` | No Chart tab                                |
| `queryActions` | `query`, `params`        | No actions beside a query, such as "Run it" |

With `chart`, a query that returned several rows with a number in them opens on a Chart tab. The card
picks the columns and a type, and the reader can change them; drawing is up to the host. Numbers may
arrive as text, as ClickHouse writes large ones that way. `queryActions` is drawn with the query,
and with the output where that is shown as plain text.

`clickHouseToolLabel` gives the rows of those tools words of their own, such as "Running SELECT
query" and "Ran SELECT query" in place of `run_select_query`. Pass it as the `toolLabel` of the parts
host's tool calls:

```tsx
import { useMemo } from 'react';
import { clickHouseToolLabel } from '@librechat/chat/clickhouse';
import { createMessagePartsHost, MessagePartsHostProvider } from '@librechat/chat/react';

const base = createMessagePartsHost();
const host = createMessagePartsHost({
  useToolCallChrome: () => {
    const chrome = base.useToolCallChrome();
    return useMemo(() => ({ ...chrome, toolLabel: clickHouseToolLabel }), [chrome]);
  },
});

<MessagePartsHostProvider host={host}>{panel}</MessagePartsHostProvider>;
```

`toolLabel` is asked for each tool of an MCP server, with the tool's name, the server's and
`localize`, and returns `{ name, running, completed }` or nothing. A function of the host's can
answer for its own servers. The row of a call, the header of a group and the line of a running
activity say these words; what the model wrote as the call's intent still comes first.

For other servers, or with something of the host's around the card, use `ClickHouseToolCard` in a
body of your own. It loads and falls back by itself:

```tsx
import { ClickHouseToolCard, isClickHouseServer } from '@librechat/chat/clickhouse';
import type { ToolInfoMatcher, ToolInfoProps } from '@librechat/chat/components';

function QueryBody(props: ToolInfoProps) {
  return (
    <>
      <ClickHouseToolCard {...props} chart={Chart} />
      <SaveQuery args={props.args} />
    </>
  );
}

const matchToolInfo: ToolInfoMatcher = ({ domain }) =>
  isClickHouseServer(domain) || domain === 'warehouse' ? QueryBody : undefined;
```

### Paused runs

A run that pauses for the reader draws its own controls: a paused question claims its part and is
answered in its card, and a tool call paused for approval gets approve, reject, edit and respond
controls under whatever card draws it. The answer resumes the run through an
`ApprovalResumeHost`: the conversation's fields and the requests that send a decision or an answer.
A host supplies it with the optional `useApprovalResumeHost` member of its parts host, or with an
`ApprovalResumeHostProvider` above the messages:

```tsx
const host = createMessagePartsHost({ useApprovalResumeHost: () => resumeHost });
```

Without either, the controls still draw, disabled, and say the request cannot be answered from
there. A host whose composer can take a question over adds `useAskAnswerMode(conversationId)`;
without it a question is answered in its card. `ToolApproval` and `PausedQuestion` are exported
for a host that draws a pause elsewhere, such as a review panel.

### A whole message

`ContentParts` draws all of a message's parts in order. It folds runs of tool calls into groups
and finished work into activity phases, lays agents that ran side by side out in columns, keeps
each file beside the call that wrote it, and holds the streaming cursor on the last thing shown:

```tsx
import { ContentParts } from '@librechat/chat/components';

<ContentParts
  content={message.content}
  messageId={message.messageId}
  conversationId={conversationId}
  attachments={attachments}
  isCreatedByUser={false}
  isLast
  isSubmitting={isStreaming}
  isLatestMessage
  showThinking={false}
/>;
```

That is enough to draw a message. What a host adds goes in `slots`, one object that must stay the
same for the life of the tree (two of its members are hooks):

| Slot                         | What it adds                                                       | Without it                                  |
| ---------------------------- | ------------------------------------------------------------------ | ------------------------------------------- |
| `renderers`                  | The host's part table, from `extendPartRenderers`                  | The package's cards                         |
| `renderApp`                  | One MCP App as a row after the part whose call returned it         | No App rows                                 |
| `useAppsEnabled`             | A hook: whether the reader may run MCP Apps                        | `renderApp` alone decides                   |
| `renderResource`             | One UI resource where the text names it, as `\ui{id}`              | The marker stays text                       |
| `renderAppViews`             | The MCP Apps among the files of a tool group or a phase            | Those files draw as files only              |
| `renderWorkspaceChanges`     | The files an agent changed in a stateful workspace, once a message | They stay beside the calls that wrote them  |
| `renderEdit`                 | The message in edit mode                                           | A message asked to edit draws read-only     |
| `renderSources`              | Web search sources above a reply that splits into columns          | No sources row                              |
| `renderColumnHeader`         | The header of one column, in place of the package's                | `ColumnHeader`: agent icon, name and time   |
| `useColumnBranch`            | A hook that branches the conversation from one agent's column      | The column header has no branch button      |
| `useSubagentAttachmentCalls` | A hook that asks which subagent transcript holds a late file       | The file stays with the call matching by id |

The package's own surfaces that nest a message, such as a subagent's transcript, draw it through
the host's `renderContentParts`. A host that leaves it out gets `ContentParts` with no slots
there. To give those surfaces the same slots, build the member from them:

```tsx
import { createMessagePartsHost } from '@librechat/chat/react';
import { contentPartsRenderer } from '@librechat/chat/components';

const host = createMessagePartsHost({ renderContentParts: contentPartsRenderer(slots) });
```

### Resources in a reply

An MCP tool can return `ui://` resources, and a reply places one by writing `\ui{id}` in its text.
`renderResource` draws it there. The host decides what each MIME type becomes and which ones to
trust, because a resource is whatever the tool's server sent:

```tsx
import { ChatPanel } from '@librechat/chat/host';
import type { ResourceSlotProps } from '@librechat/chat/host';

const renderResource = ({ resource }: ResourceSlotProps) =>
  resource.mimeType === 'application/vnd.example.chart+json' ? (
    <Chart spec={resource.text} />
  ) : null;

/* Built once, outside render: `slots` must stay the same object. */
const slots = { renderResource };

<ChatPanel baseUrl={url} headers={headers} sessionKey={account} slots={slots} />;
```

- `\ui{id1,id2}` draws its resources side by side in a carousel, without those that come back
  `null`. One that is left is drawn in place.
- A resource may come from the same reply or from any other message of the conversation, saved or
  still streaming. `messageId` is the message that names it. An id nobody returned draws nothing,
  and fills in if its resource arrives later.
- The slot is a function called while rendering, not a component. Return an element, like `Chart`
  above, for anything that holds state. It is not called again as later text streams in.
- The element stands in a block that takes the column's width, or in a carousel card as tall as it is.
  It inherits the reply's font and color, and none of the reply's rules for tables, headings, lists
  or links.
- Copying a reply leaves its markers out. A marker inside code is text, on screen and in a copy.

`ContentParts` finds another message's resource through `ConversationFilesProvider`, which
`ChatPanel` already wraps around its messages.

### A message with no content parts

A prompt, and a reply stored as plain text, have no content parts: the row draws their text with
`MessageBody`. A prompt keeps its line breaks, or renders as light markdown when the reader turned
that on (`useUserTextPreferences`), and collapses when long if the reader asked for that; a
reply's text is markdown, with any thinking it carries drawn apart. A failed message draws its
error card, and a reply that ended early by itself says so once it is no longer generating. One that a
person stopped ends with what was written.

A host with a body of its own names it with `renderMessageBody` on the messages host. Editing a
message needs the host's editor, `renderMessageEditor`; without one a message asked to edit reads
as it is. `ContentRow` draws a message with no content parts this way too, read-only, so an app
can draw any message with it.

### Files on a prompt

The files a user attached to a prompt sit above its text, drawn by the package's `MessageFiles`:
images inline, through the parts host's `renderImage`, and every other file as a card that opens
`renderFilePreview` (which draws nothing when left out, so a card then opens nothing). A host with a
renderer of its own names it with `renderFiles` on the messages host.

### Author icons

A row's author icon is the package's `MessageIcon`: the image a message names by URL, the agent's
or assistant's avatar, the endpoint's configured image, or the provider's own icon; on a prompt,
the signed-in user's avatar (`useUser().avatar`) or their initials, and a plain glyph where no one
is signed in. The icons a deployment configured per endpoint come from the endpoints config, which
a host supplies with the optional `useEndpointsConfig` member of its messages host. A host with
icons of its own names them with `renderMessageIcon`.

`ChatPanel` and `ChatPanelRoot` take `renderMessageIcon` as a prop. It gets the message's endpoint,
model and stored image, whether it is a prompt, and the agent's name and avatar, and fills a circle
of 24 by 24 pixels. `undefined` leaves a message its stock icon, and `null` draws none:

```tsx
/* Outside the component: a new function draws every row again. */
const icon = ({ iconData }: MessageIconProps) => (iconData?.isCreatedByUser ? undefined : <Mark />);

<ChatPanel baseUrl={url} headers={headers} sessionKey={account} renderMessageIcon={icon} />;
```

### Wake-up turns

When a background tool or a detached subagent finishes, the server posts a turn that wakes the
agent with the task's result. A row draws such a turn as the package's `Wakeup` card rather than
the prompt the model reads: a header naming the outcome and the tools that ran, which opens on
each task's result. A subagent's result also offers "View activity" where a `ChatSurfaceProvider`
can open the activity panel. A host with a card of its own names it with `renderWakeup` on the
messages host.

### An app outside LibreChat, checked

[`e2e/outside-host`](../../e2e/outside-host) is such an app: a page built with plain Vite that
draws recorded conversations with this package, `@librechat/client`, `standalone.css` and the
shipped strings, and no LibreChat code. Its `host.tsx` names the two members of the parts host
that page has something for, where an MCP App goes and how a paused run resumes, and takes the
package's own for the rest. The mock browser lane draws each of its conversations in
LibreChat's chat view and on that page and compares the two element by element
(`outside-host.spec.ts`). What the package cannot draw the same way yet is listed there, each
with the change that closes it.

## Errors

A failed reply draws as `ErrorMessage`: the box, the card for the failure's persisted text
(`ErrorText`), and under it whatever the host offers a reader to do about it. Every error the
server persists has a sentence of its own, so a host that supplies nothing still shows the right
copy; what only the host knows comes from five optional members of `MessagePartsHost`:

| Member                  | What it adds                                                                             | Without it                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `useErrorEnvironment`   | The chat's conversation, the transcript's agents, the endpoint configuration, compaction | The error names its row only; key ownership is unknown, so the copy is generic |
| `useAgentBuilderAccess` | Whether the reader may open the agent builder                                            | An agent error never claims the reader can edit the agent                      |
| `useBalanceDisplay`     | How balances are shown: credits, a currency, or a share                                  | Balances read in credits                                                       |
| `renderSetKeyDialog`    | The dialog for the reader's own key, opened from a key error                             | A key error offers no button                                                   |
| `renderErrorActions`    | What a reader can do about the failure, drawn in the box under its text                  | The error stands alone                                                         |

## What the app supplies

- **The renderers the package does not have.** A part asks the host providers in
  `@librechat/chat/react` (`MessagePartsHostProvider`, `MessagesHostProvider`) to draw file
  previews and audio; LibreChat's are still in its app. Markdown and images are the package's
  unless the host names its own. A code highlighting theme comes from the app; KaTeX's
  stylesheet is loaded by `useRehypeModules`. No member of either host is required: see
  [The hosts](#the-hosts).
- **The backend.** The transport speaks LibreChat's routes and payloads; the app supplies the
  request functions and the session.
- **The font files.** The client package's stylesheet names its fonts by package path
  (`@librechat/client/fonts/*`) for the app's bundler to resolve.
- **Peer dependencies.** React, `@librechat/client`, `librechat-data-provider` and the rest of the
  `peerDependencies` in `package.json`.

### The hosts

The parts and the rows read what only an app knows from two hosts, `MessagePartsHost` and
`MessagesHost`. An app supplies neither to draw a transcript: with no provider and nothing
registered, both are the package's own, and `ContentParts` and `ContentRow` draw text, reasoning,
tool calls and code calls as they are.

An app names the members it has something for and takes the rest from the package:

```tsx
import {
  createMessagesHost,
  MessagesHostProvider,
  createMessagePartsHost,
  MessagePartsHostProvider,
} from '@librechat/chat/react';

const parts = createMessagePartsHost({
  useUser: () => useSession().user,
  renderFilePreview: (props) => <FilePreview {...props} />,
});
const messages = createMessagesHost({ useHour12: () => true });

<MessagesHostProvider host={messages}>
  <MessagePartsHostProvider host={parts}>{rows}</MessagePartsHostProvider>
</MessagesHostProvider>;
```

Build a host once, outside render: it must stay the same object for the life of the tree it wraps,
and its `use*` members are hooks the parts call on every render. `setDefaultMessagePartsHost` and
`setDefaultMessagesHost` register one for trees with no provider.

What the parts host is when a member is left out:

| Member                                                                                | Left out                                                                                                             |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `useMessage`                                                                          | The message the row put the part in, from `MessageContext`                                                           |
| `useSmoothStreaming`                                                                  | Streamed text fades in, unless the reader asked for reduced motion                                                   |
| `useFontSize`, `useChatDirection`, `useLaTeXParsing`                                  | `text-base`, `auto`, math on                                                                                         |
| `useShowThinking`, `useAutoExpandTools`                                               | Reasoning and tool cards start collapsed                                                                             |
| `useUserTextPreferences`                                                              | Prompts as light markdown, long ones collapsed, the turn labelled "You" rather than by name                          |
| `useUser`, `useFileMap`, `useAgent`, `useLoadedSkill`                                 | No user, files, agents or skill library                                                                              |
| `useShare`, `usePaneConversationId`                                                   | Not a share link; no panes                                                                                           |
| `renderFilePreview`, `renderAgentIcon`, `renderAgentAvatar`                           | Draw nothing                                                                                                         |
| `useToast`                                                                            | Nothing is shown; name `() => useToastContext().showToast` to use `@librechat/client`'s toasts                       |
| `useSandboxStarting`, `usePtcTrace`, `useSteerEscalating`, `useLiveAppliedSteer`      | The package's own stores, which its stream handlers write                                                            |
| `useToolArtifactClaim`                                                                | No card claims an artifact                                                                                           |
| `useToolCallChrome`                                                                   | The shipped strings, no MCP catalog, no sign-in to bind; a link opens in a new tab and a failure goes to the console |
| `renderMarkdown`, `renderImage`, `renderContentParts`, `renderCodeBlock` and the rest | Optional on the contract; each section above says what draws without it                                              |

`ToolCallChrome.renderAttachments` is optional as well: without it a tool, subagent or background
task card draws its files with the package's `AttachmentGroup`.

## Working on the package

In the repository, two commands in `packages/chat` show and measure the chat as it is drawn from
its sources:

```sh
npm run workbench   # a host-like page that updates on save
npm run measure     # renders, frame times and screenshots for every scenario
```

`workbench/README.md` lists the scenarios and explains the report. A pull request that touches
rendering quotes the output of `npm run measure -- --compare`.

## RELEASING

A maintainer publishes the first version from their npm account. From the approved commit:

```sh
npm ci
npm run build:data-provider
npm run build:client-package
cd packages/chat
npm pack
npm publish ./librechat-chat-0.1.0-next.26.tgz --access public --tag next
```

After the first publish, add a GitHub Actions trusted publisher in the npm package settings:
repository `LibreChat-AI/LibreChat`, workflow `chat.yml`, environment `publish`. Subsequent
prereleases publish through OIDC with npm provenance from `main`. Add the version section to
[CHANGELOG.md](./CHANGELOG.md); the workflow generates release notes from that section.
Use `next`, not `latest`, until the stable release.

## External React host

Install `@librechat/chat@next` and import `@librechat/chat/standalone.css` once. The tarball
includes the UI primitives, protocol code, styles, and fonts. It needs no Tailwind or other
LibreChat packages. React and React DOM are the only peers, unless the host adds the card for
[ClickHouse tools](#clickhouse-tools).

```tsx
import { createChatBackend } from '@librechat/chat';
import { ChatRoot } from '@librechat/chat/host';
import { Markdown } from '@librechat/chat/markdown';
import '@librechat/chat/standalone.css';

const backend = createChatBackend({ baseUrl, headers });

<ChatRoot backend={backend}>
  <Markdown content="**Assistant reply**" isLatestMessage={false} />
</ChatRoot>;
```

`ChatRoot` scopes stores, translations, drag and drop, theme and portals to its `.librechat` root.

To try a change before it reaches `next`, run `npm install --save-exact @librechat/chat@dev`. Each
version bump merged to the `dev` branch is published there within minutes: `X.Y.Z-dev.N` is an
early build of `X.Y.Z-next.N`, with the same changelog section and compatibility row. It passes
the same packaging checks, but it can still break or change before `next`, which stays the tested
prerelease line. Keep the version exact, because a range such as `^X.Y.Z-dev.N` also matches
`next` releases.

### Supported public API

| Entry                            | Supported exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@librechat/chat`                | `createChatBackend`, `ChatBackend`, `ChatBackendOptions`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `@librechat/chat/host`           | `ChatRoot`, `ChatRootProps`, `ChatMode`, `ThemeDefinition`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@librechat/chat/host`           | `ChatPanel`, `ChatPanelProps`, and its parts: `ChatPanelRoot`, `ChatPanelHistory`, `ChatPanelMain`, `ChatPanelHeader`, `ChatPanelNew`, `ChatPanelPicker`, `ChatPanelLink`, `ChatPanelThread`, `ChatPanelLanding`, `ChatPanelMessages`, `ChatPanelAction`, `ChatPanelFork`, `ChatPanelComposer`, with `ChatPanelRootProps`, `ChatPanelPickerProps`, `ChatPanelLinkProps`, `ChatPanelMessagesProps`, `ChatPanelActionProps`, `ChatPanelComposerProps`, `ChatMentionSource`, `ChatMentionOption`, `ChatMentionPick` |
| `@librechat/chat/host`           | `createChatController`, `ChatController`, `ChatControllerOptions`, `ChatOpenResult`, `ChatSubmitOptions`, `ChatSubmitResult`, `ChatSnapshot`, `ChatTarget`, `ChatTargetOption`, `ChatPanelDescribe`, `ChatPanelEvent`, `ChatTurnStart`, `ChatTurnEnding`, `ChatTurnReason`, `ChatTurnTrigger`, `ChatFailureCause`, `ChatAction`, `ChatDisclosure`                                                                                                                                                                |
| `@librechat/chat/host`           | `ResourceSlotProps`, `UIResource`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `@librechat/chat/markdown`       | `Markdown`, `MarkdownProps`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `@librechat/chat/clickhouse`     | `ClickHouseToolCard`, `clickHouseToolInfo`, `clickHouseToolLabel`, `isClickHouseServer`, `ClickHouseToolCardProps`, `ClickHouseToolInfoOptions`, `ClickHouseChartProps`, `ClickHouseQueryActionsProps`, `ChartConfig`, `ChartType`                                                                                                                                                                                                                                                                               |
| `@librechat/chat/standalone.css` | Scoped styles and font declarations                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

For a chat, use `ChatPanel` or its parts. `ChatPanelRoot` holds a `ChatRoot` of its own, so use
`ChatRoot` only without a panel, such as around a `Markdown`. `ChatHistory`, `ChatTranscript` and
`ChatComposer`, which `@librechat/chat/host` also exports, are what the parts are built on. They are
not supported, and leave that entry in `0.2.0`.

Other exports are internal to LibreChat, even when importable. Within a `0.x` minor line, patch
and `next` updates keep this API compatible. Make breaking changes on a minor bump and include a
migration note in [CHANGELOG.md](./CHANGELOG.md). CI typechecks the same public API before and
after installing the candidate over the previous published `next`, when one exists.

### Compatibility

| Chat            | LibreChat server                                                 | React / React DOM          | TypeScript                                         |
| --------------- | ---------------------------------------------------------------- | -------------------------- | -------------------------------------------------- |
| `0.1.0-next.26` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.25` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.24` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.23` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.22` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.21` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.20` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.19` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.18` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.17` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.16` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.15` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.14` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.13` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.12` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.11` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.10` | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.9`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.8`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.7`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.6`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.5`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.4`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.3`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.2`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.1`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |
| `0.1.0-next.0`  | Servers implementing generation protocol v2 and the routes below | 18.3.x, verified on 18.3.1 | 6.0.x with `bundler` resolution, verified on 6.0.3 |

Server compatibility is based on capabilities, not the server's version label. No other server
release or protocol version has been certified. The fixture uses a mock server, not a live release.
The adapter reads `/api/convos`, `/api/convos/:id`, `/api/messages/:id`, `/api/agents`, `/api/agents/:id`, and `/api/models`, and uses `/api/agents/chat`
for generation start, SSE, status, resume, and abort. Message actions write through
`PUT /api/messages/:conversationId/:messageId` and `PUT /api/messages/:conversationId/:messageId/feedback`. Pass the server URL, including any deployment
path but not `/api`, and a `headers` callback that returns the current request headers. A server on
another origin must allow these requests and headers from the host origin.

### Request headers

`headers` is called before every request and before every stream connection and reconnection; the
package never caches what it returns. It may return the headers or a promise of them, so a host
that signs requests with short-lived tokens can fetch a fresh one each time:

```tsx
/* Synchronous: the current headers. */
const headers = () => ({ Authorization: `Bearer ${session.token}` });

/* Asynchronous: awaited before each request and each stream (re)connection. */
const headers = async () => ({ Authorization: `Bearer ${await session.freshToken()}` });

<ChatPanel baseUrl={url} headers={headers} sessionKey={account} />;
```

A callback that throws or rejects fails that request with an error whose `code` is
`ERR_HEADERS`, reported where any other failed request is, and a stream connection fails the
same way instead of waiting. Aborting a request, or unmounting the panel, while the promise is
pending sends nothing.

### Deployment themes

Set `interface.theme` in `librechat.yaml` to a bundled name such as `clickhouse`, or supply a
versioned definition using semantic roles:

```yaml
interface:
  theme:
    version: 1
    name: custom
    modes:
      light:
        colors:
          rgb-surface-primary: '243 247 250'
```

Omitted roles inherit the defaults. `ChatRoot` reads the deployment theme from the backend startup
config and applies it inside `.librechat`. Bundled fonts ship with `standalone.css`. No host CSS is
needed. A valid `ThemeDefinition` passed to `ChatRoot` overrides deployment data.

### Host theme and mode

`ChatPanel` and `ChatRoot` take the same two props:

```tsx
import { ChatPanel } from '@librechat/chat/host';
import type { ThemeDefinition } from '@librechat/chat/host';

const brand: ThemeDefinition = {
  version: 1,
  name: 'brand',
  modes: {
    light: {
      colors: { 'rgb-surface-canvas': '241 247 242' },
      appearance: { radiusLg: '0.125rem' },
    },
    dark: { colors: { 'rgb-surface-canvas': '12 26 17' } },
  },
};

<div style={{ height: '100%' }}>
  <ChatPanel baseUrl={url} headers={headers} sessionKey={account} theme={brand} mode="light" />
</div>;
```

- `theme` is data: the color roles (`R G B` channel triplets) and appearance roles of the client
  package's [theme registry](../client/src/theme/README.md), per mode. Roles it leaves out keep
  LibreChat's values for that mode. An invalid definition is ignored whole.
- `mode` is `'light'`, `'dark'` or `'system'` (the default, which follows the OS). A light host page
  passes `'light'` so the chat stays light on a dark OS.
- A `theme` prop wins over the deployment's `interface.theme`, which wins over LibreChat's stock
  theme. Changing either prop restyles the chat in place.
- The theme's properties and the `dark`/`light` class are set on the `.librechat` element only.
  Nothing is written to `<html>` or to `localStorage`, so the host's own theme is untouched.

`ChatPanel` fills the element it renders in: give that element a width and a height, and the message
column scrolls inside it. The element can be a block, a flex container or a grid, with any
`align-items`. In a flex row, the panel takes the room its siblings leave; give a sibling
`flex-shrink: 0` to keep its width.

### `ChatPanel` props

| Prop                   | What it does                                                                           | Without it                              |
| ---------------------- | -------------------------------------------------------------------------------------- | --------------------------------------- |
| `baseUrl`              | The server origin and any deployment path, without `/api`                              | Required                                |
| `headers`              | The current request headers, or a promise of them, before every request                | Required                                |
| `sessionKey`           | A non-secret account or tenant identity; change it on account switches                 | Required                                |
| `extendPayload`        | Adds JSON fields to a send; chat-owned fields win                                      | The package's payload alone             |
| `theme`, `mode`        | The host's colors and light or dark mode, as above                                     | The deployment theme, following OS      |
| `slots`                | The host's own drawing, such as `toolInfo` or `renderResource`; keep the same object   | The package's cards                     |
| `renderMessageIcon`    | The host's own icon beside a message's author, as in [Author icons](#author-icons)     | The package's icons                     |
| `enterToSend`          | Enter sends and Shift+Enter breaks the line                                            | On                                      |
| `messageActions`       | Which actions each message offers: `true`, `false`, or one flag per action below       | Every action LibreChat's view shows     |
| `chat`                 | The panel's chat, from `createChatController`, as below                                | The panel's own, starting on a new chat |
| `extendBackend`        | Replaces calls of the panel's backend, as below                                        | The stock calls                         |
| `onEvent`              | Told when a chat opens, a turn starts or ends, and when the target changes             | Nothing                                 |
| `notificationPosition` | The edge or corner of the panel its notifications appear at, such as `'bottom-right'`  | `'top-center'`                          |
| `showScrollButton`     | `false` removes the button that returns a reader who scrolled up to the newest message | On                                      |

### Your own layout

`ChatPanel` is made of parts and nothing else. To move one, leave one out, or put your own
elements between them, render the parts yourself. This is `ChatPanel`, written out:

```tsx
<ChatPanelRoot baseUrl={url} headers={headers} sessionKey={account}>
  <ChatPanelHistory />
  <ChatPanelMain>
    <ChatPanelHeader>
      <ChatPanelNew />
      <ChatPanelPicker />
    </ChatPanelHeader>
    <ChatPanelThread>
      <ChatPanelMessages />
      <ChatPanelComposer />
    </ChatPanelThread>
  </ChatPanelMain>
</ChatPanelRoot>
```

| Part                | What it owns                                                                                                                        | Its props                                                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `ChatPanelRoot`     | The connection, the open chat, theme and translations. One around every other part                                                  | `ChatPanel`'s, without `enterToSend`, `mentions`, `placeholder`, `messageActions`, `showScrollButton`                   |
| `ChatPanelHistory`  | The reader's chats, loading, failure and retry                                                                                      | `children`: rows after the last chat                                                                                    |
| `ChatPanelMain`     | The box that takes the height the history leaves, as the page's `main`                                                              | `children`                                                                                                              |
| `ChatPanelHeader`   | The band above the messages                                                                                                         | `children`                                                                                                              |
| `ChatPanelNew`      | The button that starts a new chat                                                                                                   | None                                                                                                                    |
| `ChatPanelPicker`   | The menu of what the next turn runs against                                                                                         | `options`: your own choices, above the agents; `describe`: a line and an icon for an agent; `children`: rows at its end |
| `ChatPanelLink`     | One row of your own in the picker's menu or the history, with their look and keyboard                                               | `label`, `icon`, `onSelect`                                                                                             |
| `ChatPanelThread`   | The open chat: its saved messages, a running reply and its recovery, the branches                                                   | `children`                                                                                                              |
| `ChatPanelLanding`  | Your own content for a new chat, above the composer, gone once one message is sent. It scrolls in a short panel. Not in `ChatPanel` | `children`                                                                                                              |
| `ChatPanelMessages` | The messages, their toolbars and the scrolling                                                                                      | `actions` and `scrollButton`, as `messageActions` and `showScrollButton`; `children`: the next two parts                |
| `ChatPanelAction`   | A button of your own in each message's toolbar, after LibreChat's. Not in `ChatPanel`                                               | `label`, `icon`, `when`, `onSelect`                                                                                     |
| `ChatPanelFork`     | Branching the chat into a new one, in the menu of each message's toolbar. Not in `ChatPanel`                                        | None                                                                                                                    |
| `ChatPanelComposer` | The text field, send and stop                                                                                                       | `enterToSend`, `mentions`, `placeholder`                                                                                |

- A part works anywhere below the root, inside your own elements too. `ChatPanelLanding`,
  `ChatPanelMessages` and `ChatPanelComposer` go in `ChatPanelThread`, and `ChatPanelAction` and
  `ChatPanelFork` in `ChatPanelMessages`. A part outside the one it needs throws an error that
  names it.
- Render `ChatPanelHistory` only if you want the panel to list chats; without it nothing reads the
  list. The same holds for `ChatPanelPicker` and the list of agents, except that the names of a
  chat's replies come from that list too.
- An agent in the picker shows its own picture unless `describe` returns an `icon` for it, or `null`.
- Render one `ChatPanelThread`. A second one would open the same chat twice.
- Keep the root mounted while parts come and go. Unmounting it, or the thread, closes the panel's
  connection to a running reply, not the reply itself; the next panel on the same `chat` picks it up.
- The standalone stylesheet's reset reaches your own elements under the root. An element that relies
  on the browser's defaults, such as a heading's margin, sets them itself, or stays outside the root
  and reads the `chat` controller.
- The set of parts and their props are the supported API. Their markup and classes are not.

An example with the picker in the host's own header, a choice and two rows of its own, and more in the
toolbars:

```tsx
<ChatPanelRoot baseUrl={url} headers={headers} sessionKey={account} chat={chat}>
  <header className="workspace-header">
    <ChatPanelPicker
      options={[{ target: general, label: 'General help', description: 'For any question' }]}
      describe={(agent) => ({ description: agent.description ?? undefined })}
    >
      <ChatPanelLink label="Create an agent" onSelect={openBuilder} />
    </ChatPanelPicker>
  </header>
  <ChatPanelHistory>
    <ChatPanelLink label="See all chats" onSelect={openChats} />
  </ChatPanelHistory>
  <ChatPanelMain>
    <ChatPanelThread>
      <ChatPanelMessages actions={{ edit: false }}>
        <ChatPanelFork />
        <ChatPanelAction
          label="Open in report"
          icon={<ReportIcon />}
          onSelect={({ message, conversationId }) => openReport(conversationId, message.messageId)}
        />
      </ChatPanelMessages>
      <ChatPanelComposer />
    </ChatPanelThread>
  </ChatPanelMain>
</ChatPanelRoot>
```

### A hint in the message field

`placeholder`, on `ChatPanel` and `ChatPanelComposer`, is shown while the message field is empty.
Without it the field is blank.

```tsx
<ChatPanel {...connection} placeholder="Ask anything, use @ for context" />
```

It is plain text, and you translate it yourself. A text longer than the field is wide wraps, and the
field returns to one line once the reader types, so keep it short for a narrow panel. Screen readers
still name the field as the message input, in the panel's language.

### Offering your own records with `@`

`mentions`, on `ChatPanel` and `ChatPanelComposer`, lists what your sources find when the reader
types `@` anywhere in a message. Without it, `@` is ordinary text.

```tsx
import { ChatPanel } from '@librechat/chat/host';
import type { ChatMentionSource } from '@librechat/chat/host';

type Report = { id: string; label: string; owner: string };

const reports: ChatMentionSource<Report> = {
  id: 'reports',
  label: 'Reports',
  search: (query, signal) =>
    fetch(`/reports?name=${encodeURIComponent(query)}`, { signal }).then((found) => found.json()),
  pick: ({ id }) => ({ insert: `@report(${id})` }),
};
const mentions = [reports];

<ChatPanel {...connection} mentions={mentions} />;
```

- `search` gets what was typed after the `@`, which is empty at first, and returns options with an
  `id`, a `label` and perhaps a `description`, best first. Return an array for what the page already
  has. It is asked on every keystroke then. After a promise, the next search waits until typing
  rests for 150 ms, and `signal` aborts a search that is no longer wanted.
- `pick` returns `{ insert }` to write text in place of what was typed, or `{ open }` to list another
  source, such as the tables of a database. Returning nothing means the source acted itself; what was
  typed is taken out.
- `label` is the heading over a source's options, `icon(option)` draws one for an option on screen,
  and `limit` is how many options to take from an answer, 8 unless set.
- Each source is shown as it answers. One that fails is named under the others and reported to the
  console.
- Keep each source the same object from render to render, in a constant or `useMemo`. An open list
  searches again when one changes, which is how records that arrive later get in.
- No list opens inside an email address, or for pasted text. Names may have spaces: the list closes
  at a space once nothing fits. Escape closes it and leaves the text.
- Enter picks from the options that are shown. With none yet while a search runs, it waits: the
  message is sent as typed once nothing is found or a second has passed. Options that arrive first
  are shown, and the reader chooses. Typing, Escape or moving the caret takes the Enter back.

The message is sent and stored as the text you insert. To draw that text as something else in the
transcript, use `markdownExtensions`.

### The panel's chat, from outside

`createChatController` makes a small object that holds which chat a panel shows and what its next
turn runs against. The host keeps it and passes it as `chat`; the panel does the rest.

```tsx
import { useState, useSyncExternalStore } from 'react';
import { ChatPanel, createChatController } from '@librechat/chat/host';

const general = {
  endpoint: 'Workspace models',
  endpointType: 'custom',
  model: 'standard',
  spec: 'general',
};

function Workspace() {
  const [chat] = useState(() =>
    createChatController({
      conversationId: saved.chat,
      target: saved.target,
      defaultTarget: general,
    }),
  );
  const { title } = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);
  return (
    <>
      <h2>{title ?? 'New chat'}</h2>
      <button onClick={() => chat.open(null)}>New</button>
      <ChatPanel
        baseUrl={url}
        headers={headers}
        sessionKey={account}
        chat={chat}
        onEvent={(event) => {
          if (event.type === 'conversation') saved.chat = event.conversationId;
          if (event.type === 'target' && event.reason === 'user') saved.target = event.target;
        }}
      />
    </>
  );
}
```

- `open(id)` opens a saved chat and `open(null)` starts a fresh one. `select(target)` chooses what
  the next turn runs against, and `select(null)` goes back to the default.
- `open` returns a promise of what came of that chat: `{ opened: true, conversationId }`, or
  `{ opened: false, conversationId, code }` with the code `not_found`, `unavailable` (it could not be
  read; try again), `superseded` (another chat was opened first) or `closed` (the account changed).
  It waits for a panel to load the chat, and never rejects.
- A failure the reader can do something about has a `cause`, below.
- `getSnapshot()` has `conversationId`, `title`, `target`, `targetStatus`, `status` and `error`. A
  new chat's `conversationId` is `null` until its first turn runs, and the transcript stays mounted
  when it gets one. A chat that no longer exists ends as `status: 'failed'`, `error: 'not_found'`.
- `send(text, options)` sends one turn, as below. `setDraft(text)` puts text in the composer in place
  of what is there, and `focus()` focuses it. Both also work before a panel is mounted.
- A controller outlives its panel. Pass the same one to a docked panel and then to a full-size one,
  and the second opens the same chat and picks up its running reply. It follows one panel at a time,
  the newest. When `sessionKey` changes, it drops the chat and the choice and keeps the default.
- Making one reads and sends nothing, so it is safe during rendering and on a server.

**What a turn runs against.** A `ChatTarget` is a saved agent (`{ endpoint: 'agents', agentId }`), or
an endpoint with its `model`. Either can also name the model `spec` it comes from; the server does
not fill in where a spec runs, so name its endpoint and its model or agent too. The panel sends the
spec's other settings, such as an output limit, when the deployment lists the spec. A custom endpoint
also needs `endpointType: 'custom'`.

| Chat  | Target of the next turn                         | When that agent is gone                             |
| ----- | ----------------------------------------------- | --------------------------------------------------- |
| New   | The reader's choice, else `defaultTarget`       | Falls back to `defaultTarget`                       |
| Saved | A choice made in this chat, else what it stores | `unavailable`: nothing is sent until another choice |

An agent counts as gone when the server answers 403 or 404 for it, not when a request fails.

**Sending a turn.** `chat.send(text)` sends in the open chat. `{ conversationId }` opens that chat
first and sends once it has loaded, `null` sends in a new one, and `{ target }` also chooses the
target. With no panel mounted it waits for one. It leaves the text the reader is typing alone.

```tsx
const result = await chat.send('Summarize this page', { conversationId: null });
if (!result.accepted && result.code === 'refused') offerRetry();
```

The promise settles as soon as the server runs the turn, not when the reply ends, and never rejects:

| Result                 | What happened                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted: true`       | The turn runs in `conversationId`                                                                                                                 |
| `refused`              | The server said no, or the request could not be made. It can be sent again                                                                        |
| `stopped`              | The reader stopped it before it ran. Nothing of it was saved                                                                                      |
| `target_unavailable`   | The agent is gone. Nothing is sent to another target by itself                                                                                    |
| `unconfirmed`          | No answer, a server error, a connection that dropped before the reply began, or the panel went first. The turn may run, so look at the chat first |
| `busy`                 | A turn is running, paused or waiting in this chat. Nothing is queued                                                                              |
| `empty`, `no_target`   | There was no text, or nothing to send it to                                                                                                       |
| `load_failed`          | The chat could not be opened                                                                                                                      |
| `superseded`, `closed` | Another chat was opened, or the account changed, before it went out                                                                               |

**Signed out, or at a limit.** Two failures are the reader's to solve, so they have a `cause`, a
`ChatFailureCause`:

| `cause`   | When                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------ |
| `sign_in` | The server answered 401                                                                                            |
| `limit`   | It answered 429, or named LibreChat's own `message_limit`, `concurrent` or `token_balance`. Not a provider's limit |

The snapshot has it while the last load or turn failed for that reason, whoever started it, and loses
it with the next try. The results of `open` and `send` and the `turn` events `refused` and `failed` have
it too. Any other failure has none. The panel tells the reader which of the two it is, and keeps its Retry.

```tsx
useEffect(
  () =>
    chat.subscribe(() => {
      if (chat.getSnapshot().cause === 'sign_in') openSignIn();
    }),
  [chat],
);
```

**Unsent text.** A controller keeps the open chat's unsent text while no panel is mounted. Give it a
storage and each chat keeps its own, also after a reload:
`createChatController({ drafts: sessionStorage })`. The keys are
`librechat:draft:v1:<sessionKey>:<conversationId>`, with `new` for a new chat and both parts
URI-encoded. Text leaves the storage when the server runs its turn. After a connection that
dropped before the reply began, it is kept until that is known, and Retry puts it back in the field if
the turn never ran. Another account never sees it, but
it stays in the storage; to erase it at sign-out, remove the keys that start with that `sessionKey`.

**Events** arrive one at a time, after the change is on screen. `conversation` has the reason
`opened`, `created`, `forked` or `cleared`, the old and new ids, and whether the reader or the host
did it.
`target` has the reason `user`, `host` or `fallback`; store the choice on `user` alone, so an agent
that comes back is used again. Later versions may add types, so ignore the ones you do not know.

`turn` says what came of each turn that was sent, and then how its reply ended:

```tsx
onEvent={(event) => {
  if (event.type !== 'turn') return;
  track(`chat_${event.phase}`, event); // Holds no text: ids, names of tools and codes only.
}}
```

| `phase`                              | When                             | What it carries                                                                                     |
| ------------------------------------ | -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `accepted`, `refused`, `unconfirmed` | Once for each turn that went out | `trigger`, `origin`, `draft`, `replacesId`, `target`, and `code` and `cause` when refused           |
| `finished`, `failed`, `stopped`      | At most once for each reply      | `reason`, `responseId`, `firstTextMs`, `durationMs`, `tools`, `resumed`, `left`, `code` and `cause` |

- `trigger` is `send`, `edit` (a prompt edited and sent again), `regenerate` or `continue`. For a
  `send`, `draft` tells text the reader `typed` from text the host `set`, and from host text the
  reader `edited`. For a `regenerate`, `replacesId` is the reply it writes again.
- `reason` says why a reply ended early. A `stopped` always has one:

  | `reason`          | Why                                                                                   |
  | ----------------- | ------------------------------------------------------------------------------------- |
  | `user`            | The reader pressed Stop in this panel                                                 |
  | `tool_call_limit` | It used up the steps a reply may take                                                 |
  | `replaced`        | A newer turn took its place                                                           |
  | `unknown`         | The server did not say, as for a stop in another tab                                  |
  | `output_limit`    | The model reached the limit of what it may write. The `phase` is `finished` for these |

  LibreChat saves a reply that reached the output limit as a whole one, so look for `output_limit` on
  `finished`. Later versions may name more reasons.

- `firstTextMs` is how long the reader waited for the first text of the answer, in milliseconds from
  sending. Reasoning and tool calls are not text: when they come first, the time they take is
  part of it. What the model writes before a tool call is. It is absent when no text came, when the reader left
  the chat before any did, and for a reply found running. `durationMs` runs from sending to the end.
- Both kinds carry the same `turnId`, which also names the turn in another tab and after a reload. In
  a new chat `conversation` `created` comes first, with that `turnId` too. The result of `chat.send`
  comes after the turn's event.
- A reply that outlives its place on screen still ends. When the reader opens another chat, or the
  connection drops, the panel asks the server how the reply is doing, less and less often, and tells
  the ending with `left: true`. It needs a mounted panel with an `onEvent` for that. The event carries
  the same as in an open chat: the panel reads the saved reply once (`loadMessage`), and the server says how
  long the turn took. Where it cannot read the reply, `tools`, `code` and the two limits are missing;
  an older server does not say the time. `resumed: true` marks a reply the panel found running.
- A new chat whose first turn was refused has no id, in the event and in the snapshot, because the
  server has no such chat. Where the server did save the failed turn, `conversation` `created` follows
  with the id. To write something of your own to a chat, such as a tag, wait for `finished`: at
  `created` the server may not have stored the chat yet.
- A reply can end without an event: the page was closed, or the server kept nothing of it.
- `code` is one of LibreChat's own error codes, or `target_unavailable`, or `stopped` for a turn the
  reader stopped before it ran, or `replaced` for a reply a newer turn took the place of. Other errors have none, because their text can repeat what was asked.

`action` tells what the reader did with a message in the open chat, once it has worked, and
`disclosure` what they opened or closed in a reply. Both carry `messageId` and `conversationId`, and no
text:

| `type`       | What it tells                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `action`     | `copy`; `edit`, saved in place; `feedback`, with the stored `rating`, `null` once cleared, and `hasText` when the reader wrote something with it; `siblings`, with the message the reader switched away from |
| `disclosure` | `kind`: `reasoning`, one `tool`, or a `group` of steps; `open`; and the `tool`'s name, also for a group with a single call                                                                                   |

Edit and rerun, Regenerate and Continue send a turn, so they are `turn` events, and a fork is a
`conversation` event. Your own `ChatPanelAction` calls its `onSelect` alone.

### Replacing backend calls

`extendBackend` gets the panel's stock `ChatBackend` and returns only what it replaces. It runs once
for each backend the panel creates, so read changing values inside the replacement:

```tsx
/* List only this workspace's chats. */
const extendBackend = (stock: ChatBackend) => ({
  async listConversations(cursor?: string, signal?: AbortSignal) {
    const page = await stock.listConversations(cursor, signal);
    return { ...page, conversations: page.conversations.filter(belongsHere) };
  },
});
```

| Calls                                                                                             | Replace them?                                                                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `listConversations`, `listAgents`                                                                 | Yes: filter or order them. Keep the cursor, or later pages are lost                                          |
| `getConversation`, `getAgent`                                                                     | Yes. `undefined` switches them off: the last reply then names the target                                     |
| `getStartupConfig`, `updateMessage`, `updateFeedback`, `forkConversation`, downloads and previews | Yes, with the same result shape; optional ones may be `undefined`                                            |
| `loadMessages`                                                                                    | With care: return the whole message tree, or branches and reruns break                                       |
| `loadMessage`                                                                                     | Yes. `undefined` switches it off: the ending of a reply that was left then says less                         |
| `sendMessages`, `reconnectToStream`, `getStatus`, `resume`, `abort`                               | No: the panel's recovery depends on how the stock calls behave. To add fields to a send, use `extendPayload` |

### Message actions

Each row has LibreChat's message toolbar, with the same keyboard and screen-reader behavior:

- `copy`: copies a prompt or a reply as text.
- `edit`: edits a prompt in place. Save stores the new text; Update & rerun (Ctrl/Cmd+Enter) sends
  it again under the same parent with the prompt's files, as a new branch; Escape cancels.
- `regenerate`: asks the reply's agent for a new answer to the same prompt, as a new branch.
- `continue`: offered on the last reply when it ended early, such as at the model's output limit.
  It sends the reply's prompt again as a continuation, and the new answer is stored as a branch
  beside the reply that was cut off.
- `feedback`: thumbs up or down with a reason, unless the deployment sets `interface.feedback: false`.
- `siblings`: steps between the branches that a rerun, a regeneration or a continuation made.

```tsx
/* Everything but editing; `messageActions={false}` draws read-only rows. */
<ChatPanel baseUrl={url} headers={headers} sessionKey={account} messageActions={{ edit: false }} />
```

Two more come as parts in `ChatPanelMessages`, so a host that wants them builds its panel from the
parts:

- `ChatPanelFork` copies the chat, up to or from a message, into a new one and opens it. The reader
  chooses what the copy holds. It stays out where the backend has no `forkConversation`.
- `ChatPanelAction` is a button of yours. Without `when`, every reply that did not fail offers it.
  It is never offered by a reply that is still being written. `when` and `onSelect` may be written
  inline.

Not yet in the panel: read aloud, delete, editing a reply, and removing a file from an edited prompt.

### Full chat migration

- **Session and requests:** wire the package's authenticated reads into a standalone session, and move the
  app adapters for selection, history cache, files, attachments, approvals and follow-up actions behind the package's
  authenticated backend and per-instance state.
- **Composer:** compose the package's field, frame and actions with the app's `ChatForm` turn and
  draft handling. Move the required providers, target readiness and keyboard behavior with it.
- **History and agent picker:** extract the chat-owned parts of `ConversationsSection` and
  `ModelSelectorContext`. Keep app navigation and account chrome outside the package.
- **Tool and result display:** make the built-in message and content renderers own the app-backed
  file previews, tool-result hydration, approvals and supported result cards. Use the same event
  applier in both surfaces. The host does not register or run tools.

The full embed will take only a backend URL, a request header hook, and theme mapping. Tool
calls, results, and UI resources come from the backend and use the same package renderers as
LibreChat. The low-level components above are not a substitute for that full surface.
