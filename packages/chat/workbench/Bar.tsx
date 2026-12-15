import type { View } from './view.mts';
import { backends, formatView, frames, layers, modes, speeds, themes } from './view.mts';
import { catalog } from './scenarios';

const choices = {
  scenario: Object.keys(catalog),
  frame: frames,
  mode: modes,
  theme: themes,
  layer: layers,
  speed: speeds,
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
      <a href={`/gallery${formatView(view)}`}>gallery</a>
    </nav>
  );
}
