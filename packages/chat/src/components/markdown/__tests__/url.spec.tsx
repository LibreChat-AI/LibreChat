/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import { buildAttachmentsByName, buildFilesByName } from '../../../core/media';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { MediaContext } from '../../../react/parts/media';
import { initEnglish } from '../../../__fixtures__/i18n';
import MarkdownErrorBoundary from '../Boundary';
import { markdownElements } from '../elements';
import { MATH_REMARK } from '../plugins';
import MarkdownBlocks from '../Blocks';
import MarkdownLite from '../Lite';

beforeAll(initEnglish);

const attachment = (filename: string) =>
  ({
    filename,
    filepath: `/api/files/code/download/sess/${filename}`,
    conversationId: 'c1',
  }) as unknown as TAttachment;

const deck = attachment('deck.pptx');
const chart = attachment('chart.png');
const media = {
  filesByName: buildFilesByName([deck]),
  attachmentsByName: buildAttachmentsByName([chart]),
};

const Throws = () => {
  throw new Error('a plugin threw');
};

const renderers: Array<[string, (content: string) => React.ReactElement]> = [
  [
    'MarkdownBlocks',
    (content) => (
      <MarkdownBlocks
        content={content}
        streaming={false}
        rehypePlugins={[]}
        remarkPlugins={MATH_REMARK}
        components={markdownElements}
      />
    ),
  ],
  ['MarkdownLite', (content) => <MarkdownLite content={content} />],
  [
    'MarkdownErrorBoundary',
    (content) => (
      <MarkdownErrorBoundary content={content}>
        <Throws />
      </MarkdownErrorBoundary>
    ),
  ],
];

const forms: Array<[string, (address: string) => string]> = [
  ['by address', (address) => `[target](${address})`],
  ['by reference', (address) => `[target][ref]\n\n[ref]: ${address}`],
  ['in a footnote', (address) => `Text[^1]\n\n[^1]: [target](${address})`],
  [
    'by reference in a footnote',
    (address) => `Text[^1]\n\n[^1]: [target][ref]\n\n[ref]: ${address}`,
  ],
];

describe.each(renderers)('addresses in %s', (_name, view) => {
  let quiet: jest.SpyInstance;
  beforeEach(() => {
    quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => quiet.mockRestore());

  const draw = (content: string) =>
    render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <MediaContext.Provider value={media}>{view(content)}</MediaContext.Provider>
      </MessagePartsHostProvider>,
    );

  describe.each(forms)('%s', (_form, write) => {
    it.each([
      ['sandbox:/mnt/data/deck.pptx', deck.filepath],
      ['https://example.com/a', 'https://example.com/a'],
      ['mailto:person@example.com', 'mailto:person@example.com'],
      ['ftp://example.com/a', ''],
    ])('links %s to "%s"', (address, expected) => {
      draw(write(address));
      expect(screen.getByRole('link', { name: 'target' })).toHaveAttribute('href', expected);
    });

    it.each([
      ['sandbox:/mnt/data/chart.png', chart.filepath],
      ['ftp://example.com/a.png', ''],
    ])('draws the image %s from "%s"', (address, expected) => {
      draw(write(address).replace('[target]', '![target]'));
      expect(screen.getByAltText('target').getAttribute('src') ?? '').toBe(expected);
    });

    it('draws an external image once the reader loads it', () => {
      draw(write('https://example.com/a.png').replace('[target]', '![target]'));
      fireEvent.click(screen.getByRole('button', { name: /example\.com · target/ }));
      expect(screen.getByAltText('target')).toHaveAttribute('src', 'https://example.com/a.png');
    });
  });
});
