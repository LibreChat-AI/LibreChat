/**
 * @jest-environment jsdom
 */
import React from 'react';
import { useLocalize } from '@librechat/client';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import { MessagePartsHostProvider, emptyToolCallChrome } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { initEnglish } from '../../../__fixtures__/i18n';
import Elicitation from '../Elicitation';

beforeAll(initEnglish);

const respond = jest.fn();

function Host({ children }: { children: React.ReactNode }): React.ReactElement {
  const localize = useLocalize();
  return (
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        useToolCallChrome: () => ({
          ...emptyToolCallChrome(),
          localize,
          respondMCPElicitation: respond,
        }),
      })}
    >
      {children}
    </MessagePartsHostProvider>
  );
}

const confirmation: Agents.MCPElicitation = {
  id: 'form-1',
  serverName: 'gmail',
  message: 'Remove the label "Inbox"?',
  requestedSchema: {
    type: 'object',
    properties: {
      choice: {
        type: 'string',
        title: 'Choice',
        oneOf: [
          { const: 'ALLOW_ONCE', title: 'Allow once' },
          { const: 'DENY_ONCE', title: 'Deny once' },
        ],
      },
      count: { type: 'integer', title: 'Count' },
      notify: { type: 'boolean', title: 'Notify' },
      tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['a', 'b'] } },
    },
    required: ['choice'],
  },
};

describe('Elicitation', () => {
  beforeEach(() => {
    respond.mockReset();
    respond.mockResolvedValue({ success: true });
  });

  it('renders the requested fields and submits typed content once required ones are filled', async () => {
    render(
      <Host>
        <Elicitation elicitation={confirmation} />
      </Host>,
    );
    expect(screen.getByText('gmail is asking for your input')).toBeInTheDocument();
    expect(screen.getByText(confirmation.message)).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Submit' });
    expect(submit).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Allow once/ }));
    fireEvent.change(screen.getByLabelText('Count'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Notify' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /b/ }));
    fireEvent.click(submit);

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith('form-1', {
        action: 'accept',
        content: { choice: 'ALLOW_ONCE', count: 3, notify: true, tags: ['b'] },
      }),
    );
    expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled();
  });

  const form = (
    properties: Agents.MCPElicitation['requestedSchema']['properties'],
    required = Object.keys(properties),
  ): Agents.MCPElicitation => ({
    ...confirmation,
    requestedSchema: { type: 'object', properties, required },
  });

  it('accepts explicit empty defaults and checks size constraints instead', async () => {
    render(
      <Host>
        <Elicitation
          elicitation={form(
            {
              note: { type: 'string', title: 'Note', default: '' },
              picks: { type: 'array', items: { type: 'string', enum: ['a'] }, default: [] },
              name: { type: 'string', title: 'Name', minLength: 2 },
              count: { type: 'integer', title: 'Count' },
            },
            ['note', 'picks', 'name'],
          )}
        />
      </Host>,
    );
    const submit = screen.getByRole('button', { name: 'Submit' });
    expect(screen.getByLabelText('Note *')).not.toHaveAttribute('required');
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'a' } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'ab' } });
    fireEvent.change(screen.getByLabelText('Count'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Count'), { target: { value: '' } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith('form-1', {
        action: 'accept',
        content: { note: '', picks: [], name: 'ab' },
      }),
    );
  });

  it('rounds fractional bounds of integer fields inward', () => {
    render(
      <Host>
        <Elicitation
          elicitation={form({
            count: { type: 'integer', title: 'Count', minimum: 0.5, maximum: 9.5 },
          })}
        />
      </Host>,
    );
    const input = screen.getByLabelText('Count *');
    expect(input).toHaveAttribute('min', '1');
    expect(input).toHaveAttribute('max', '9');
  });

  it('shows a date-time default in local time and sends back the same instant', async () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Australia/Sydney';
    try {
      render(
        <Host>
          <Elicitation
            elicitation={form({
              when: {
                type: 'string',
                title: 'When',
                format: 'date-time',
                default: '2026-12-19T12:00:00Z',
              },
            })}
          />
        </Host>,
      );
      expect(screen.getByLabelText('When *')).toHaveValue('2026-12-19T23:00');
      expect(screen.getByLabelText('When *')).toHaveAttribute('step', 'any');
      fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
      await waitFor(() =>
        expect(respond).toHaveBeenCalledWith('form-1', {
          action: 'accept',
          content: { when: '2026-12-19T12:00:00.000Z' },
        }),
      );
    } finally {
      process.env.TZ = tz;
    }
  });

  it('declines without content', async () => {
    render(
      <Host>
        <Elicitation elicitation={confirmation} />
      </Host>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(respond).toHaveBeenCalledWith('form-1', { action: 'decline' }));
  });

  it('keeps the form usable and says so when the answer cannot be sent', async () => {
    respond.mockRejectedValueOnce(new Error('400'));
    render(
      <Host>
        <Elicitation elicitation={confirmation} />
      </Host>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(
      await screen.findByText("Your answer couldn't be sent. Check it and try again."),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
});
