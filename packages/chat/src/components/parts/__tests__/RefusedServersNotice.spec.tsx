/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import type { TMessage } from 'librechat-data-provider';
import RefusedServersNotice from '../RefusedServersNotice';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string, values?: Record<string, string>) => `${key} ${values?.[0]}`,
}));

jest.mock('../../../react/host', () => ({
  ...jest.requireActual('../../../react/host'),
  useMessagePartsHost: () => ({
    useToolCallChrome: () => ({
      mcpServerTitle: (server: string) => (server === 'sales' ? 'Sales figures' : undefined),
    }),
  }),
}));

const reply = (metadata?: Record<string, unknown>) =>
  ({ messageId: 'response-1', metadata }) as TMessage;

describe('RefusedServersNotice', () => {
  it('names each server on its own line, by its title where it has one', () => {
    render(<RefusedServersNotice message={reply({ mcpRefused: ['sales', 'mail'] })} />);

    expect(screen.getByText('com_ui_mcp_refused_note Sales figures')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mcp_refused_note mail')).toBeInTheDocument();
  });

  it.each([[undefined], [{ usage: {} }], [{ mcpRefused: [] }], [{ mcpRefused: 'sales' }]])(
    'renders nothing for a reply without such a server (%j)',
    (metadata) => {
      const { container } = render(<RefusedServersNotice message={reply(metadata)} />);

      expect(container).toBeEmptyDOMElement();
    },
  );
});
