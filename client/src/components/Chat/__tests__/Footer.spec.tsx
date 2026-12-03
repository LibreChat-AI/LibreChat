import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import Footer from '../Footer';

jest.mock('react-gtm-module', () => ({
  __esModule: true,
  default: { initialize: jest.fn() },
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: jest.fn(() => ({ data: undefined, isFetching: false, error: null })),
}));

const mockTranslations: Record<string, string> = {
  com_ui_latest_footer: 'Every AI for Everyone.',
  com_ui_privacy_policy: 'Privacy policy',
  com_ui_terms_of_service: 'Terms of service',
  com_ui_footer_by_brand: 'by',
};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => mockTranslations[key] ?? key,
}));

describe('Footer', () => {
  test('opens the default LibreChat site link in a new tab', () => {
    render(<Footer startupConfig={null} />);
    const link = screen.getByRole('link', { name: /LibreChat/ });
    expect(link).toHaveAttribute('href', 'https://librechat.ai');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  test('opens custom footer markdown links in a new tab', () => {
    render(<Footer startupConfig={{ customFooter: '[Docs](https://example.com/docs)' }} />);
    const link = screen.getByRole('link', { name: 'Docs' });
    expect(link).toHaveAttribute('href', 'https://example.com/docs');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  test('keeps privacy policy and terms of service links in the same tab', () => {
    render(
      <Footer
        startupConfig={{
          interface: {
            privacyPolicy: { externalUrl: 'https://example.com/privacy' },
            termsOfService: { externalUrl: 'https://example.com/terms' },
          },
        }}
      />,
    );
    expect(screen.getByRole('link', { name: 'Privacy policy' })).not.toHaveAttribute('target');
    expect(screen.getByRole('link', { name: 'Terms of service' })).not.toHaveAttribute('target');
  });

  test('signs the main footer content with the Klima logo on the same line', () => {
    render(
      <Footer
        startupConfig={{
          customFooter: 'Klima Chat',
          interface: { privacyPolicy: { externalUrl: 'https://example.com/privacy' } },
        }}
      />,
    );
    const text = screen.getByText('Klima Chat');
    const signature = text.parentElement as HTMLElement;
    expect(signature).toHaveTextContent('Klima Chat by');
    const logo = screen.getByRole('img', { name: 'Klima' });
    expect(signature).toContainElement(logo);
    expect(text.compareDocumentPosition(logo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(signature).toContainElement(screen.getByText('by'));
    expect(signature).not.toContainElement(screen.getByRole('link', { name: 'Privacy policy' }));
  });

  test('renders no signature when there is no main footer content', () => {
    const { container } = render(<Footer startupConfig={{}} configuredOnly />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('img', { name: 'Klima' })).not.toBeInTheDocument();
  });

  test('renders no signature beside policy links alone', () => {
    render(
      <Footer
        startupConfig={{
          interface: { privacyPolicy: { externalUrl: 'https://example.com/privacy' } },
        }}
        configuredOnly
      />,
    );
    expect(screen.getByRole('link', { name: 'Privacy policy' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Klima' })).not.toBeInTheDocument();
    expect(screen.queryByText('by')).not.toBeInTheDocument();
  });
});
