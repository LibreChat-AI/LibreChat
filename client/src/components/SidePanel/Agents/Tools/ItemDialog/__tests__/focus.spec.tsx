/* eslint-disable i18next/no-literal-string */
import { useState } from 'react';
import '@testing-library/jest-dom/extend-expect';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import type { AgentItem } from '../../items/types';
import { HEADING_ID } from '~/components/Secrets/shown';
import { makeSkill } from 'test/itemFactories';
import ItemDialog from '../ItemDialog';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../ItemDialogHeader', () => ({
  __esModule: true,
  default: () => null,
}));

let mockRemove: () => void = () => undefined;

jest.mock('../ItemDialogBody', () => ({
  __esModule: true,
  default: ({ onClose }: { onClose: () => void }) => (
    <>
      <button type="button" onClick={onClose}>
        Done
      </button>
      <button
        type="button"
        onClick={() => {
          mockRemove();
          onClose();
        }}
      >
        Delete
      </button>
    </>
  ),
}));

const tool = (id: string): AgentItem => ({
  kind: 'skill',
  id,
  name: id,
  description: '',
  iconKey: 'skill',
  skill: makeSkill({ _id: id, name: id }),
});

function Tools({ rows = ['first', 'second'] }: { rows?: string[] }) {
  const [ids, setIds] = useState(rows);
  const [item, setItem] = useState<AgentItem | null>(null);
  mockRemove = () => setIds((current) => current.filter((id) => id !== item?.id));
  return (
    <div>
      <button type="button">Add tools</button>
      <section>
        <button type="button" data-return-focus disabled>
          Add skill
        </button>
        <ul>
          {ids.map((id) => (
            <li key={id}>
              <button type="button" onClick={() => setItem(tool(id))}>
                Configure {id}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <ItemDialog item={item} agentId="agent" onClose={() => setItem(null)} />
    </div>
  );
}

const open = async (name: string, rows?: string[]) => {
  const user = userEvent.setup();
  render(<Tools rows={rows} />);
  await user.click(screen.getByRole('button', { name }));
  return user;
};

describe('ItemDialog focus', () => {
  it('goes to the page of the secrets where the dialog led there', async () => {
    const user = await open('Configure second');
    render(
      <h1 id={HEADING_ID} tabIndex={-1}>
        Secrets
      </h1>,
    );
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(document.getElementById(HEADING_ID)).toHaveFocus());
  });

  it('returns to the button that opened it', async () => {
    const user = await open('Configure second');

    await user.click(screen.getByRole('button', { name: 'Done' }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Configure second' })).toHaveFocus(),
    );
  });

  it('moves to what is left when the row that opened it is gone', async () => {
    const user = await open('Configure second');

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Configure first' })).toHaveFocus(),
    );
  });

  it('passes over a disabled add button when the last row is gone', async () => {
    const user = await open('Configure only', ['only']);

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Add tools' })).toHaveFocus());
  });
});
