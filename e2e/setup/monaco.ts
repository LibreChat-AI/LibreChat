import fs from 'fs';
import path from 'path';

/** Where `@monaco-editor/loader` fetches the code editor from while the app runs. */
export const EDITOR_HOST = 'https://cdn.jsdelivr.net';

const root = path.resolve(__dirname, '../../node_modules/monaco-editor');
const EDITOR_FILE = /^\/npm\/monaco-editor@([^/]+)\/(.+)$/;

/**
 * The installed file behind an address on `EDITOR_HOST`, or why there is none. Another version
 * than the loader asks for is refused: the tests would pass on an editor nobody gets.
 */
export function editorFile(url: string): { path: string } | { error: string } {
  const [, version, name] = EDITOR_FILE.exec(new URL(url).pathname) ?? [];
  if (!name) {
    return { error: `The test requested ${url}, which only the internet can answer` };
  }
  const installed: string = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  ).version;
  if (version !== installed) {
    return {
      error:
        `The app loads monaco-editor ${version} (${url}), but ${installed} is installed: ` +
        'set "monaco-editor" in client/package.json to the version the loader asks for',
    };
  }
  const file = path.join(root, name);
  if (!fs.existsSync(file)) {
    return { error: `The test requested ${url}, which monaco-editor ${installed} does not have` };
  }
  return { path: file };
}
