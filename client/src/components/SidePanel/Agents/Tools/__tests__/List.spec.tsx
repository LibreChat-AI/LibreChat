import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { act, render, screen } from '@testing-library/react';
import List from '../List';

const getKey = (name: string) => name;

function Section({ names, confirming }: { names: string[]; confirming: boolean }) {
  return (
    <section>
      <button type="button" aria-label="Add" data-return-focus />
      <List
        items={names}
        getKey={getKey}
        renderItem={(name) => (
          <>
            <button type="button" aria-label={`Details of ${name}`} />
            {name !== 'Memory' && (
              <button type="button" aria-label={`Remove ${name}`} data-row-remove />
            )}
          </>
        )}
      />
      {confirming && (
        <div role="dialog">
          <button type="button" aria-label="Delete" />
        </div>
      )}
    </section>
  );
}

test('hands the focus on once the confirmation that removed a row has closed', async () => {
  const { rerender } = render(
    <Section names={['Calendar', 'Memory', 'Wiki']} confirming={false} />,
  );
  /** Memory is always listed and has no Remove button. */
  const remove = async (name: string, rest: string[]) => {
    act(() => screen.getByRole('button', { name: `Remove ${name}` }).focus());
    rerender(<Section names={[name, ...rest]} confirming={true} />);
    act(() => screen.getByRole('button', { name: 'Delete' }).focus());
    rerender(<Section names={rest} confirming={true} />);
    rerender(<Section names={[...rest]} confirming={true} />);
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
    await act(async () => rerender(<Section names={rest} confirming={false} />));
  };

  await remove('Calendar', ['Memory', 'Wiki']);
  expect(screen.getByRole('button', { name: 'Remove Wiki' })).toHaveFocus();

  await remove('Wiki', ['Memory']);
  expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus();
});
