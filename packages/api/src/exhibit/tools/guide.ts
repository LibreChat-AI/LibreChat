import type { ArtifactGuideArgs } from './schema';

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

export const artifactGuide = ({ topic }: ArtifactGuideArgs): string => TOPICS[topic];
