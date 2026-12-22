/**
 * Stands in for the `artifact-build` program of the sandbox. It answers in the same format, with a
 * page that shows the first `<h1>` of the entry, so specs can follow sources through a build
 * without the real libraries.
 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="index.css">
</head>
<body>
<div id="root"></div>
<script src="index.js" crossorigin></script>
</body>
</html>
`;
const PACKAGES = ['react', 'recharts'];

function findErrors(files) {
  return files.flatMap(({ path, content, encoding }) =>
    encoding === 'base64'
      ? []
      : content.split('\n').flatMap((line, index) => {
          const name = line.match(/ from '([^'.][^']*)'/)?.[1];
          if (name === undefined || PACKAGES.includes(name)) {
            return [];
          }
          const message = `There is no package "${name}" for artifacts.`;
          const place = { path, line: index + 1, column: line.indexOf(`'${name}'`) + 1 };
          return [
            { code: 'unknown_package', message, ...place, package: name, available: PACKAGES },
          ];
        }),
  );
}

/** @param {Buffer} input */
function buildArtifact(input) {
  const { entry, files } = JSON.parse(input.toString('utf8'));
  const errors = findErrors(files);
  if (errors.length > 0) {
    return { ok: false, toolchain: 'e2e-1', errors };
  }
  const source = files.find(({ path }) => path === entry)?.content ?? '';
  const heading = source.match(/<h1>(.*?)<\/h1>/)?.[1] ?? '';
  const script = `const h1 = document.createElement('h1');
h1.textContent = ${JSON.stringify(heading)};
document.getElementById('root').append(h1);
`;
  return {
    ok: true,
    toolchain: 'e2e-1',
    entry: 'index.html',
    files: [
      { path: 'index.html', content: PAGE },
      { path: 'index.js', content: script },
      { path: 'index.css', content: 'h1 { color: rgb(1, 2, 3) }' },
    ],
  };
}

module.exports = { buildArtifact };
