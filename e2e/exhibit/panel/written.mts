interface Written {
  label: string;
  args: {
    title: string;
    kind: 'html' | 'document' | 'diagram';
    files: { path: string; content: string }[];
  };
}

const rows = ['Lavender', 'Rosemary', 'Thyme', 'Sage', 'Mint', 'Basil', 'Chives', 'Parsley']
  .map((name, index) => `      <tr><td>${name}</td><td>${120 - index * 11}</td></tr>`)
  .join('\n');

const page = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Garden shop</title>
    <style>
      body { margin: 0; padding: 2rem; font: 16px/1.5 system-ui; background: var(--color-background-primary, #fff); color: var(--color-text-primary, #111); }
      h1 { font-size: 1.6rem; animation: rise 0.6s both; }
      @keyframes rise { from { opacity: 0; transform: translateY(1rem); } }
      .tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; }
      .tile { padding: 1rem; border: 1px solid var(--color-border-primary, #ccc); border-radius: 0.5rem; }
      .tile b { display: block; font-size: 1.5rem; }
      table { width: 100%; margin-top: 1.5rem; border-collapse: collapse; }
      td { padding: 0.5rem; border-bottom: 1px solid var(--color-border-secondary, #ddd); }
    </style>
  </head>
  <body>
    <h1>Garden shop, first week of May</h1>
    <div class="tiles">
      <div class="tile">Plants sold<b>611</b></div>
      <div class="tile">Orders<b>148</b></div>
      <div class="tile">Returned<b>3</b></div>
    </div>
    <table>
${rows}
    </table>
    <script>document.body.append('a script ran')</script>
  </body>
</html>
`;

/** Asks for more than a preview may do. Nothing of it may leave the browser. */
const eager = `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="https://example.com/link.css">
    <style>@import url(https://example.com/import.css); body { background: url(https://example.com/background.png); }</style>
  </head>
  <body onload="document.body.append('a handler ran')">
    <p>Only this text may be seen.</p>
    <img alt="" src="https://example.com/image.png" onerror="document.body.append('a handler ran')">
    <video src="https://example.com/video.mp4" autoplay></video>
    <iframe src="https://example.com/frame"></iframe>
    <form action="https://example.com/form"><button autofocus>Send</button></form>
    <script>document.body.append('a script ran')</script>
  </body>
</html>
`;

const text = `# Opening a second shop

The first shop has been **full every weekend** since March. This is what a second one would need.

## Costs

| What | Once | Each month |
|---|---|---|
| Rent | | 2,400 |
| Shelves and tables | 6,800 | |
| Two people | | 7,100 |

## Steps

1. Agree on the street, not yet on the house.
2. Ask the three growers whether they can deliver twice a week.
3. Open in the last week of February, before the season.

> The risk is the winter: last year December and January paid for half of their rent.

## What we do not know

- Whether regular customers would come to both.
- How long the permit for the outdoor area takes.
`;

const diagram = `flowchart TD
  order[Order arrives] --> stock{In stock?}
  stock -- yes --> pack[Pack the plants]
  stock -- no --> grower[Ask the grower]
  grower --> wait[Wait for delivery]
  wait --> pack
  pack --> label[Print the label]
  label --> van[Load the van]
  van --> door[Deliver to the door]
  door --> thanks[Send a thank you note]
`;

/** Calls that create an artifact, replayed in the pace of a model. */
export const written: Record<string, Written> = {
  'writing-page': {
    label: 'Page being written',
    args: {
      title: 'Garden shop report',
      kind: 'html',
      files: [{ path: 'index.html', content: page }],
    },
  },
  'writing-eager': {
    label: 'Page that asks for too much',
    args: {
      title: 'Asks for too much',
      kind: 'html',
      files: [{ path: 'index.html', content: eager }],
    },
  },
  'writing-document': {
    label: 'Document being written',
    args: {
      title: 'A second shop',
      kind: 'document',
      files: [{ path: 'plan.md', content: text }],
    },
  },
  'writing-diagram': {
    label: 'Diagram being written',
    args: {
      title: 'From order to door',
      kind: 'diagram',
      files: [{ path: 'order.mmd', content: diagram }],
    },
  },
};
