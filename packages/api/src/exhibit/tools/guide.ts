import type { ArtifactGuideArgs, PageExtras } from './schema';

/** The variables are those `buildHostStyleVariables` in the client sends to every page. */
const HTML = `Files: the entry is index.html. Split large pages into files (app.js, style.css, data.json) and refer to them with relative paths. fetch('data.json') works for files of the artifact.

No network: nothing loads from other sites, so no CDN scripts, web fonts, remote images or APIs. Write plain JavaScript. eval and new Function are blocked. localStorage, cookies and pop-ups are not available; keep state in memory. Links to other sites open after the person confirms.

Theme: LibreChat sets data-theme="light" or "dark" on <html> and these variables. Use them with a fallback, so the page fits both themes and follows a change:
--color-background-primary, --color-background-secondary, --color-background-tertiary, --color-background-danger
--color-text-primary, --color-text-secondary, --color-text-tertiary, --color-text-danger, --color-text-warning
--color-border-primary, --color-border-secondary, --color-border-danger
Example: body { background: var(--color-background-primary, #fff); color: var(--color-text-primary, #111) }

Layout: the page opens in a panel beside the chat, often 400 to 700 pixels wide, and on phones. Use fluid widths, let wide tables scroll in their own container, and set <meta name="viewport" content="width=device-width, initial-scale=1">.

Charts: draw them with inline SVG or canvas. Give canvases a size, redraw on resize, label axes and units, and read theme colors with getComputedStyle.

Accessibility: use real buttons, labels and headings, keep visible focus, and respect prefers-reduced-motion.

Common mistakes: a file named in the page but not included in the artifact; a script that runs before its element exists; fixed colors that cannot be read in the dark theme; a page that is blank until a button is pressed.`;

/** What the `artifact-build` program of the Code API has. Anything else fails as `unknown_package`. */
const LIBRARIES =
  'react, react-dom, recharts, d3, three, lucide-react, date-fns, lodash, papaparse, clsx, class-variance-authority, tailwind-merge, embla-carousel-react, react-day-picker';
/** Not `drawer`, which exists in other collections of these components. */
const COMPONENTS =
  'accordion, alert, alert-dialog, avatar, badge, breadcrumb, button, calendar, card, carousel, checkbox, collapsible, dialog, dropdown-menu, hover-card, input, label, menubar, navigation-menu, pagination, popover, progress, radio-group, select, separator, skeleton, slider, switch, table, tabs, textarea, toast, toaster, toggle, toggle-group, tooltip, use-toast';

const REACT = `Files: the entry is App.tsx. Its default export is the component that is shown, without props. Split larger pages into files and import them with relative paths, also .json and .css files and pictures. Do not write index.html, a package.json, or a call that renders the component: the build makes the page.

Libraries, and no others: ${LIBRARIES}.

Components in the style of shadcn/ui, imported as "@/components/ui/button": ${COMPONENTS}. "@/lib/utils" has cn. For charts use recharts directly.

No network: nothing loads from other sites at any time, so no CDN scripts, web fonts, remote images or APIs. Put data into the artifact. eval and new Function are blocked. localStorage, cookies and pop-ups are not available; keep state in React. Links to other sites open after the person confirms.

Styles: Tailwind CSS 4 classes, without a configuration file or plugins. Write class names out in full, since names put together from parts are not found. Use the theme colors, which fit the light and the dark theme: background, foreground, card, muted, muted-foreground, primary, primary-foreground, secondary, accent, destructive, border, ring (bg-background, text-muted-foreground, border-border). For series in a chart use var(--chart-1) to var(--chart-5). dark: classes work.

Layout: the page opens in a panel beside the chat, often 400 to 700 pixels wide, and on phones. Start with one column and add columns from sm: or md:. Give every ResponsiveContainer of recharts a parent with a height.

Accessibility: use the components or real buttons, labels and headings, keep visible focus, and respect prefers-reduced-motion.

If the build fails, nothing is saved and the result lists each error with file and line. Correct all of them in one change.`;

const DOCUMENT = `One Markdown file, for example report.md. Give entry if there are several files.

Supported: headings, lists, task lists, tables, quotes, fenced code with a language, math between $$, links, and Mermaid in a \`\`\`mermaid block. HTML tags are not rendered.

Images: include the file in the artifact and use a relative path. Images from other sites are not loaded; they are shown as links. Links to other sites work, links to files of the artifact do not.

Structure: start with one # title, then a short summary, then ## sections. Keep tables narrow, because the document opens in a panel beside the chat. Put long data in its own file instead of a very long table.`;

const DIAGRAM = `One file: Mermaid (.mmd) or SVG (.svg).

Mermaid: start with the diagram type, such as flowchart TD, sequenceDiagram or erDiagram. Put labels with brackets, quotes or colons in double quotes: A["Parse (JSON)"]. Do not use "end" as a node name in lowercase. Set no theme and no colors; the theme of LibreChat is applied. Mermaid is not checked before saving, so keep the syntax simple. Beyond about 30 nodes, split it into several artifacts.

SVG: give a viewBox and no fixed width or height. It is shown as an image: scripts, links, outside files and theme variables do not work in it. Use a background of its own or colors that can be read on light and dark.`;

const TOPICS: Readonly<Record<ArtifactGuideArgs['topic'], string>> = {
  html: HTML,
  react: REACT,
  document: DOCUMENT,
  diagram: DIAGRAM,
};

/** The functions are those of `shim.js`, and the codes those of `TLiveCode`. */
const LIVE = `Live data: with live, a page reads current data through MCP tools, with the access of whoever looks at it. Nothing is stored in the artifact, so two people can see different data.

Declare each call in live and use its name in the page:
const answer = await librechat.call('sales', { region: 'EU' });
if (answer.ok) draw(answer.data); else explain(answer.code);
answer.data is the structured result of the tool if it gives one, otherwise its text, parsed when that is JSON.
librechat.watch('sales', { region: 'EU' }, (answer) => draw(answer)) calls listener now and again after each refresh, and returns a function that ends it. A third argument { fresh: true } of call skips results from a moment ago; use it only for a button. In React call it in useEffect and end it in the cleanup, and write window.librechat.

Look at a real result of the tool before you write the page: call it yourself with the same arguments, and read its fields from what it returns.

The page can send only what params allows, and nothing else of the call can change. Prefer enum with few values. Ask the tool for a summary, not for thousands of rows: a result over 256 KB is refused with too_large.

The page must work without data. Before the person has agreed every call waits, so draw the layout first and show that data is loading. Handle every code: declined (the person did not agree), needs_connection (they have to sign in to the server; LibreChat offers it below the page), not_allowed, off (live data does not work here, for example in Firefox, Safari or on a public link), busy, timeout and failed (offer a button to try again), too_large, invalid_params. Say in words what is missing, and never show made-up numbers in place of it. Say when the data was read.

Rules for the scripts of such a page of kind html: only classic script files, loaded with <script src="app.js"></script>. No script text in the HTML, no onclick or other code in attributes, no type="module". Links work only if their address is written out in the files.

LibreChat asks each viewer before the first call and shows them every call with its arguments. Tell the person what you declared. You do not see the data that the page shows, so do not claim that it is right.`;

/** The element is the one that `shim.js` defines. */
const EMBEDS = `Other artifacts in a page: declare each in embeds, and put it where it belongs by its name:
<librechat-artifact name="sales"></librechat-artifact>
It fills the width and is 320 pixels high. Give it another height with CSS: librechat-artifact { height: 480px }. In React write the same element. Give each a heading of your own that says what it is, because a viewer who may not open it sees only a short line there.

Every kind of artifact can be shown. It runs apart from the page: neither can read the other, and an artifact inside a page shows none of its own.

Who may open the page may not be able to open what is in it. Tell the person to share those artifacts as well. On a public link an artifact is shown only if it has a public link of its own.

On a page with live data, an artifact of kind html inside it runs only script files, no script text in its HTML. If an artifact reads live data itself, it does so inside the page only with live: true in its entry, and each viewer is asked for it separately. The whole page then follows the rules of a live page.`;

const RECORDS = `Shared records
On a new HTML or React app that needs persistent form entries, set records to true. This choice stays with the app. Every signed-in person with access to the app can read the same rows. Tell people that before they enter data. Public links and shared chats receive none. Do not put actual records in the files. Use no live or embeds. Put HTML scripts in a separate classic app.js, with no inline handlers or modules.

Use window.librechat.watch('records', {}, reply => { ... }) to get a snapshot and updates. It returns a function to stop watching. When reply.ok is true, reply.data contains rows, canAdd and canEdit. Each row has id, revision and values. Render values as plain text. Show an unavailable state on errors. Never reset a form just because another row changed.

When canAdd, a submit button can await window.librechat.call('add_record', {shipment: 'A', status: 'Sent'}). Pass the form values, up to eight string, number or boolean fields with simple names (letters first, then letters, digits or underscores, excluding id and revision). When canEdit, replace a row with window.librechat.call('replace_record', {...values, id: row.id, revision: row.revision}) or remove it with window.librechat.call('remove_record', {id: row.id, revision: row.revision}). Only call from a user action. LibreChat shows the change for confirmation. Wait for reply.ok before clearing the form. If refused, preserve the draft and let the person try again.`;

export function artifactGuide({ topic }: ArtifactGuideArgs, has?: PageExtras): string {
  const isPage = topic === 'html' || topic === 'react';
  const extras = isPage ? [has?.records && RECORDS, has?.live && LIVE, has?.embeds && EMBEDS] : [];
  return [TOPICS[topic], ...extras].filter(Boolean).join('\n\n');
}
