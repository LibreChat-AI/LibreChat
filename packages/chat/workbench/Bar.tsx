import type { View } from './view.mts';
import { backends, formatView, frames, layers, modes, panels, speeds, themes } from './view.mts';
import { catalog } from './scenarios';

const choices = {
  scenario: Object.keys(catalog),
  frame: frames,
  mode: modes,
  theme: themes,
  layer: layers,
  speed: speeds,
  panel: panels,
  ...(__LIVE__ && { backend: backends }),
};

/** The workbench's controls. Each one loads the view it names, so the address reproduces it. */
export function Bar({ view }: { view: View }) {
  return (
    <nav className="bench-bar" aria-label="Workbench">
      {Object.entries(choices).map(([name, values]) => (
        <label key={name}>
          {name}{' '}
          <select
            value={String(view[name as keyof View])}
            onChange={(event) => {
              location.search = formatView({ ...view, [name]: event.target.value });
            }}
          >
            {values.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
      ))}
      <button type="button" onClick={() => location.reload()}>
        replay
      </button>
      <a href={`/${formatView(view)}`}>page</a>
      <a href={`/gallery${formatView(view)}`}>gallery</a>
      <a href={`/compose${formatView(view)}`}>compose</a>
      <a href={`/history${formatView(view)}`}>history</a>
    </nav>
  );
}
