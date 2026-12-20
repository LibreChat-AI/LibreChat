import type { View } from './view.mts';
import { Stage } from './Stage';
import { Bar } from './Bar';

/** A third-party page around the panel, in the frame the view names. */
export function Host({ view }: { view: View }) {
  const { bar, ...stage } = view;
  return (
    <div className="host-page">
      {bar && <Bar view={view} />}
      <div className="host-body">
        {view.frame !== 'page' && (
          <main className="host-article">
            <h1>Quarterly planning</h1>
            <p>
              This column is the host page. It has its own reset, type and colors, and nothing the
              chat loads may change how it looks.
            </p>
            <table>
              <tbody>
                <tr>
                  <th>Draft</th>
                  <td>Ready for review</td>
                </tr>
                <tr>
                  <th>Owner</th>
                  <td>Unassigned</td>
                </tr>
              </tbody>
            </table>
            <p>
              <button type="button">A host button</button>
            </p>
          </main>
        )}
        <aside className="host-frame" data-frame={view.frame}>
          <Stage {...stage} />
        </aside>
      </div>
    </div>
  );
}
