import { cn } from '@librechat/client';
import type { VisualText as Text } from 'librechat-data-provider';
import type { ReactElement } from 'react';

/** A visual in words: its sentence and its values. `hidden` leaves it to screen readers. */
export function VisualText({
  title,
  summary,
  note,
  head,
  rows,
  hidden = false,
}: Text & { hidden?: boolean }): ReactElement {
  return (
    <div className={cn(hidden ? 'sr-only' : 'overflow-x-auto')}>
      {title && <p className="font-medium">{title}</p>}
      {summary && (
        <p dir="auto" className="text-text-secondary mb-2">
          {summary}
        </p>
      )}
      {note && (
        <p dir="auto" className="text-text-secondary mb-2">
          {note}
        </p>
      )}
      {rows.length > 0 && (
        <table className="w-full border-collapse text-start">
          {head && (
            <thead>
              <tr>
                {head.map((cell, index) =>
                  cell ? (
                    <th key={index} scope="col" className="py-1.5 pe-4 text-start font-medium">
                      {cell}
                    </th>
                  ) : (
                    <td key={index} />
                  ),
                )}
              </tr>
            </thead>
          )}
          <tbody>
            {rows.map(([name, ...cells], index) => (
              <tr key={index} className="border-border-light border-t">
                <th
                  scope="row"
                  className="text-text-secondary py-1.5 pe-4 text-start align-top font-normal"
                >
                  {name}
                </th>
                {cells.map((cell, at) => (
                  <td key={at} className="py-1.5 pe-4 align-top">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
