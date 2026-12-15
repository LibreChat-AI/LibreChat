import type { View } from './view.mts';
import { scenarios } from './view.mts';
import { Panel } from './Panel';
import { Bar } from './Bar';

/** Every scenario at one size on one page, for a visual sweep. */
export function Gallery({ view }: { view: View }) {
  const { bar, ...panel } = view;
  return (
    <>
      {bar && <Bar view={view} />}
      <div className="bench-gallery">
        {scenarios.map((scenario) => (
          <section key={scenario} className="bench-cell">
            <h2>{scenario}</h2>
            <div>
              <Panel {...panel} scenario={scenario} />
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
