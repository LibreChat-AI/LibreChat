/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import type { TMessage } from 'librechat-data-provider';
import PdfImageLimitNotice from '../PdfImageLimitNotice';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    `${key}[count=${values?.count}] ${values?.[0]}`,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' } }),
}));

const reply = (metadata?: Record<string, unknown>) =>
  ({ messageId: 'response-1', metadata }) as TMessage;

describe('PdfImageLimitNotice', () => {
  it('renders a single note for one long PDF and one combined note for several', () => {
    const { rerender } = render(
      <PdfImageLimitNotice
        message={reply({ pdfImageLimit: [{ file_id: 'f1', filename: 'scan.pdf' }] })}
      />,
    );
    expect(
      screen.getByText('com_ui_pdf_image_page_limit_note[count=1] "scan.pdf"'),
    ).toBeInTheDocument();

    rerender(
      <PdfImageLimitNotice
        message={reply({
          pdfImageLimit: [
            { file_id: 'f1', filename: 'first.pdf' },
            { file_id: 'f2', filename: 'second.pdf' },
          ],
        })}
      />,
    );
    expect(
      screen.getByText('com_ui_pdf_image_page_limit_note[count=2] "first.pdf" and "second.pdf"'),
    ).toBeInTheDocument();
  });

  it.each([[undefined], [{ usage: {} }], [{ pdfImageLimit: [] }], [{ pdfImageLimit: 'scan.pdf' }]])(
    'renders nothing without valid pdfImageLimit entries (%j)',
    (metadata) => {
      const { container } = render(<PdfImageLimitNotice message={reply(metadata)} />);
      expect(container).toBeEmptyDOMElement();
    },
  );
});
