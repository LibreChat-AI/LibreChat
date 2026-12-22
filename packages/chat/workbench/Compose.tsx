import type { View } from './view.mts';
import { catalog } from './scenarios';
import { panels } from './view.mts';
import { Stage } from './Stage';
import { Bar } from './Bar';

/** One chat twice: put together by hand from the exported parts, and as the stock panel. */
export function Compose({ view }: { view: View }) {
  const { bar, ...stage } = view;
  return (
    <>
      {bar && <Bar view={view} />}
      {'draw' in catalog[view.scenario] ? (
        <p>This scenario draws no panel, so there is nothing to compare.</p>
      ) : (
        <div className="bench-gallery">
          {[...panels].reverse().map((panel) => (
            <section key={panel} className="bench-cell">
              <h2>{panel}</h2>
              <div>
                <Stage {...stage} panel={panel} />
              </div>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
