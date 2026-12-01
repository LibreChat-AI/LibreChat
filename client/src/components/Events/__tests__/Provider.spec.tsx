import React from 'react';
import { render, screen } from '@testing-library/react';
import english from '~/locales/en/translation.json';
import { ConnectionLabel } from '../Provider';

jest.mock('~/hooks', () => {
  const strings = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  const localize = (key: string, values?: Record<string, string>) =>
    (strings[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => values?.[name] ?? '');
  return { useLocalize: () => localize };
});

describe('ConnectionLabel', () => {
  it.each([
    ['github', 'danny-avila', 'GitHub · danny-avila'],
    ['linear', 'Acme', 'Linear · Acme'],
    ['webhook', 'Billing', 'Webhook · Billing'],
  ] as const)('names a %s connection with its provider', (provider, account, words) => {
    const { container } = render(<ConnectionLabel connection={{ provider, account }} />);
    const label = screen.getByTestId('event-connection-label');
    expect(label).toHaveTextContent(words);
    expect(label).toHaveAttribute('title', words);
    // The mark is decorative: the text carries the provider.
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('tells a GitHub account and a webhook source of the same name apart', () => {
    render(
      <>
        <ConnectionLabel connection={{ provider: 'github', account: 'acme' }} />
        <ConnectionLabel connection={{ provider: 'webhook', account: 'acme' }} />
      </>,
    );
    const labels = screen.getAllByTestId('event-connection-label').map((node) => node.textContent);
    expect(labels).toEqual(['GitHub · acme', 'Webhook · acme']);
  });

  it('reads as removed when the connection is gone', () => {
    render(<ConnectionLabel connection={undefined} />);
    expect(screen.getByText(english.com_ui_events_connection_gone)).toBeInTheDocument();
    expect(screen.queryByTestId('event-connection-label')).toBeNull();
  });
});
