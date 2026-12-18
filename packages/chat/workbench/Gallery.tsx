import type { View } from './view.mts';
import { catalog } from './scenarios';
import { Stage } from './Stage';
import { Bar } from './Bar';

/** Every scenario at one size on one page, for a visual sweep. */
export function Gallery({ view }: { view: View }) {
  const { bar, ...stage } = view;
  return (
    <>
      {bar && <Bar view={view} />}
      <div className="bench-gallery">
        {Object.keys(catalog).map((scenario) => (
          <section key={scenario} className="bench-cell">
            <h2>{scenario}</h2>
            <div>
              <Stage {...stage} scenario={scenario} />
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
