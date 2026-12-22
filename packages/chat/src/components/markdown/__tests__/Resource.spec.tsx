/**
 * @jest-environment jsdom
 */
import { Tools, ContentTypes } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TAttachment, TMessage, UIResource } from 'librechat-data-provider';
import type { ResourceSlotProps } from '../../../react/parts/resources';
import type { MarkdownExtensions } from '../../../react/host';
import type { ContentPartsProps } from '../../contentTypes';
import { createMessagePartsHost, MessagePartsHostProvider } from '../../../react/host';
import { ConversationFilesProvider } from '../../../react/parts/media';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ContentParts } from '../../ContentParts';

beforeAll(initEnglish);

const resource = (resourceId: string, mimeType = 'application/json'): UIResource => ({
  resourceId,
  uri: `ui://${resourceId}`,
  mimeType,
  text: `{"name":"${resourceId}"}`,
});
const returned = (...resources: UIResource[]): TAttachment => ({
  type: Tools.ui_resources,
  toolCallId: 'call',
  messageId: 'reply',
  conversationId: 'convo',
  [Tools.ui_resources]: resources,
});

/** A host that draws JSON resources and refuses everything else. */
const renderResource = jest.fn(({ resource: named, messageId }: ResourceSlotProps) =>
  named.mimeType === 'application/json' ? (
    <button type="button" data-message={messageId}>{`Open ${named.resourceId}`}</button>
  ) : null,
);
const slots = { renderResource };

type Extra = Partial<ContentPartsProps> & {
  messages?: TMessage[];
  extensions?: MarkdownExtensions;
};

const host = (extensions?: MarkdownExtensions) =>
  createMessagePartsHost({ markdownExtensions: () => extensions });
const stock = host();

const reply = (text: string, { messages, extensions, ...props }: Extra = {}) => (
  <MessagePartsHostProvider host={extensions ? host(extensions) : stock}>
    <ConversationFilesProvider messages={messages}>
      <ContentParts
        content={[{ type: ContentTypes.TEXT, text }]}
        messageId="reply"
        conversationId="convo"
        isCreatedByUser={false}
        showThinking={false}
        isLast
        isLatestMessage
        isSubmitting={false}
        slots={slots}
        {...props}
      />
    </ConversationFilesProvider>
  </MessagePartsHostProvider>
);

beforeEach(() => {
  renderResource.mockClear();
});

describe('a resource named in a reply', () => {
  it('is drawn by the host where its marker stands', () => {
    const { container } = render(
      reply('Sales by region: \\ui{a} as of today.', { attachments: [returned(resource('a'))] }),
    );
    const button = screen.getByRole('button', { name: 'Open a' });
    expect(container.querySelector('.markdown')).toHaveTextContent(
      'Sales by region: Open a as of today.',
    );
    expect(button).toHaveAttribute('data-message', 'reply');
    expect(renderResource).toHaveBeenCalledWith({
      resource: resource('a'),
      messageId: 'reply',
      conversationId: 'convo',
    });
    /* A host draws blocks, which a paragraph element cannot hold. */
    expect(button.closest('p')).toBeNull();
    expect(button.closest('.not-prose')).not.toBeNull();
  });

  it('is drawn from the turn that returned it, when this one only names it', () => {
    const turn = {
      conversationId: 'convo',
      parentMessageId: null,
      isCreatedByUser: false,
      text: '',
    };
    const messages: TMessage[] = [
      { ...turn, messageId: 'earlier', attachments: [returned(resource('a'))] },
      { ...turn, messageId: 'reply' },
    ];
    render(reply('Again: \\ui{a}', { messages }));
    expect(screen.getByRole('button', { name: 'Open a' })).toHaveAttribute('data-message', 'reply');
  });

  it('draws nothing while it is unknown, then appears when it arrives mid-stream', () => {
    const { container, rerender } = render(reply('Chart: \\ui{a}', { isSubmitting: true }));
    expect(container.querySelector('.markdown')).toHaveTextContent(/^Chart:$/);
    expect(renderResource).not.toHaveBeenCalled();

    rerender(
      reply('Chart: \\ui{a}', { isSubmitting: true, attachments: [returned(resource('a'))] }),
    );
    expect(screen.getByRole('button', { name: 'Open a' })).toBeVisible();
  });

  it('draws nothing, and leaves no gap, when the host returns null', () => {
    const { container } = render(
      reply('Before.\n\n\\ui{a}', { attachments: [returned(resource('a', 'text/html'))] }),
    );
    expect(renderResource).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-resources]')).toBeEmptyDOMElement();
  });

  it('never shows a marker that is still being written', () => {
    const attachments = [returned(resource('a'), resource('b'))];
    const { container, rerender } = render(reply('Chart: ', { isSubmitting: true, attachments }));
    for (const written of ['\\u', '\\ui', '\\ui{', '\\ui{a', '\\ui{a,', '\\ui{a,b']) {
      rerender(reply(`Chart: ${written}`, { isSubmitting: true, attachments }));
      expect(container.querySelector('.markdown')).toHaveTextContent(/^Chart:$/);
    }
    rerender(reply('Chart: \\ui{a,b}', { isSubmitting: true, attachments }));
    expect(screen.getAllByRole('button', { name: /^Open/ })).toHaveLength(2);
  });

  it('is not drawn again, nor remounted, by the text that streams in after it', () => {
    const attachments = [returned(resource('a'))];
    const { rerender } = render(reply('See \\ui{a} for', { isSubmitting: true, attachments }));
    const button = screen.getByRole('button', { name: 'Open a' });
    for (const text of ['See \\ui{a} for the', 'See \\ui{a} for the chart.\n\nNext']) {
      rerender(reply(text, { isSubmitting: true, attachments: [...attachments] }));
    }
    rerender(reply('See \\ui{a} for the chart.\n\nNext.', { attachments }));
    expect(renderResource).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open a' })).toBe(button);
  });

  it('stays text in code', () => {
    const { container } = render(
      reply('Write `\\ui{a}`.', { attachments: [returned(resource('a'))] }),
    );
    expect(container.querySelector('code')).toHaveTextContent('\\ui{a}');
    expect(renderResource).not.toHaveBeenCalled();
  });
});

describe('several resources in one marker', () => {
  const attachments = [returned(resource('a'), resource('html', 'text/html'), resource('b'))];

  it('share a carousel, in the order named, without those the host leaves out', () => {
    const { container } = render(reply('\\ui{b,html,missing,a}', { attachments }));
    expect(screen.getAllByRole('button', { name: /^Open/ }).map((b) => b.textContent)).toEqual([
      'Open b',
      'Open a',
    ]);
    expect(container.querySelectorAll('.group\\/carousel [data-message]')).toHaveLength(2);
    /* A card is as tall as what the host drew, unlike one that holds an app's frame. */
    expect(container.querySelector('[style*="width: 230px"]')).not.toHaveStyle({
      minHeight: '360px',
    });
  });

  it('is drawn in place when one is left, and not at all when none is', () => {
    const { container, rerender } = render(reply('\\ui{a,html}', { attachments }));
    expect(screen.getByRole('button', { name: 'Open a' })).toBeVisible();
    expect(container.querySelector('.group\\/carousel')).toBeNull();
    rerender(reply('\\ui{html,missing}', { attachments }));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('is drawn once when the marker repeats an id', () => {
    render(reply('\\ui{a,a}', { attachments }));
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('moves through the carousel with its own controls, not the host’s', () => {
    render(reply('\\ui{a,b}', { attachments }));
    fireEvent.click(screen.getByRole('button', { name: 'Open a' }));
    expect(screen.getByRole('button', { name: 'Open b' })).toBeVisible();
  });
});

describe('without the slot', () => {
  const attachments = [returned(resource('a'), resource('b'))];
  const text = 'One \\ui{a} two.\n\n\\ui{a,b}\n\n- \\ui{missing} and \\ui{a';
  const paragraph = '<p dir="auto" class="mb-2 whitespace-pre-wrap">';
  /** A word of a streaming reply, which fades in after the words before it. */
  const word = (written: string, index: number) =>
    `<span data-lc-fade=""${index ? ` style="--lc-delay: ${index * 25}ms;"` : ''}>${written}</span>`;
  const words = (...written: string[]) => written.map(word).join('');
  const saved = [
    `${paragraph}One \\ui{a} two.</p>`,
    `${paragraph}\\ui{a,b}</p>`,
    '<ul dir="ltr">\n<li>\\ui{missing} and \\ui{a</li>\n</ul>',
  ].join('\n');
  const streaming = [
    `${paragraph}${words('One ', '\\ui{a} ', 'two.')}</p>`,
    `${paragraph}${words('\\ui{a,b}')}</p>`,
    `<ul dir="ltr">\n<li>${words('\\ui{missing} ', 'and ', '\\ui{a')}</li>\n</ul>`,
  ].join('');

  it.each([
    ['a saved reply', false, saved],
    ['a streaming reply', true, streaming],
  ])('keeps the markers of %s as text', (_name, isSubmitting, html) => {
    const { container } = render(reply(text, { attachments, isSubmitting, slots: undefined }));
    expect(container.querySelector('.markdown')?.innerHTML).toBe(html);
  });

  it('leaves a host’s own elements for markers to the host', () => {
    const own: MarkdownExtensions = {
      elements: { 'mcp-ui-resource': () => <em>mine</em> },
    };
    render(reply('See \\ui{a}', { attachments, extensions: own }));
    expect(screen.getByText('mine')).toBeVisible();
    expect(renderResource).not.toHaveBeenCalled();
  });
});
