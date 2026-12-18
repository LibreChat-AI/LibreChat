import { Providers } from '@librechat/agents';
import { ErrorTypes } from 'librechat-data-provider';
import type { DocumentRecipient } from './document';
import type { PagedContentPart } from './pages';
import {
  limitRequestPages,
  documentPageLimit,
  limitDocumentPages,
  DocumentPageLimitError,
} from './pages';
import { getUserFacingGenerationError } from '~/agents/failures/terminal';
import { pdfPages } from '~/files/validation';

const SMALL = 'claude-3-haiku-20240307';
const LARGE = 'claude-opus-5-5';

function pdf(filename: string, pages: number): PagedContentPart {
  return { type: 'file', metadata: { name: filename, filename }, [pdfPages]: pages };
}

function text(value: string): PagedContentPart {
  return { type: 'text', text: value };
}

const note = (filename: string) => text(`[File: "${filename}" left out of this request]`);

describe('documentPageLimit', () => {
  const claude = (model: string): DocumentRecipient => ({ provider: Providers.ANTHROPIC, model });

  it('takes the lowest limit among the providers that have one', () => {
    expect(documentPageLimit([claude(LARGE)])).toBe(600);
    expect(documentPageLimit([claude(LARGE), claude(SMALL)])).toBe(100);
    expect(documentPageLimit([{ provider: Providers.OPENAI, model: 'gpt-4o' }])).toBeUndefined();
  });

  it('lowers the limit to the configured one, never raises it', () => {
    expect(documentPageLimit([claude(SMALL)], 40)).toBe(40);
    expect(documentPageLimit([claude(SMALL)], 400)).toBe(100);
    expect(documentPageLimit([{ provider: Providers.OPENAI }], 40)).toBe(40);
  });

  it('counts a subagent that may read the documents', () => {
    const parent: DocumentRecipient = {
      provider: Providers.OPENAI,
      subagentAgentConfigs: [claude(SMALL)],
    };
    expect(documentPageLimit([parent])).toBe(100);
  });
});

describe('limitDocumentPages', () => {
  it('leaves every message as it is when the PDFs fit', () => {
    const content = [pdf('a.pdf', 40), text('Hi')];
    const messages = [{ content }, { content: [pdf('b.pdf', 60), text('More')] }];
    limitDocumentPages(messages, 100);
    expect(messages[0].content).toBe(content);
  });

  it('keeps the newest PDFs and names each earlier one left out', () => {
    const first = [pdf('old.pdf', 50), text('First')];
    const messages = [
      { content: first },
      { content: [pdf('middle.pdf', 30), pdf('recent.pdf', 40), text('Second')] },
      { content: [pdf('new.pdf', 20), text('Third')] },
    ];
    limitDocumentPages(messages, 100);
    expect(messages[2].content).toEqual([pdf('new.pdf', 20), text('Third')]);
    expect(messages[1].content).toEqual([
      pdf('middle.pdf', 30),
      pdf('recent.pdf', 40),
      text('Second'),
    ]);
    expect(messages[0].content).toEqual([note('old.pdf'), text('First')]);
    /** The stored array is not changed in place. */
    expect(first[0]).toEqual(pdf('old.pdf', 50));
  });

  it('still keeps an earlier PDF small enough for the pages left', () => {
    const messages = [
      { content: [pdf('small.pdf', 5), pdf('big.pdf', 90)] },
      { content: [pdf('new.pdf', 90)] },
    ];
    limitDocumentPages(messages, 100);
    expect(messages[0].content).toEqual([pdf('small.pdf', 5), note('big.pdf')]);
  });

  it("counts the PDFs of a replayed steer's media", () => {
    const steer: PagedContentPart = { type: 'text', media: [pdf('steer.pdf', 80)] };
    const messages = [{ content: [steer] }, { content: [pdf('new.pdf', 30)] }];
    limitDocumentPages(messages, 100);
    expect(messages[0].content).toEqual([{ type: 'text', media: [note('steer.pdf')] }]);
  });

  it('fails the turn when the newest message alone passes the limit', () => {
    const messages = [{ content: [pdf('a.pdf', 70), pdf('b.pdf', 60)] }];
    expect(() => limitDocumentPages(messages, 100)).toThrow(DocumentPageLimitError);
    expect(() => limitDocumentPages(messages, 100)).toThrow(
      JSON.stringify({ type: ErrorTypes.DOCUMENT_PAGE_LIMIT, pages: 130, limit: 100 }),
    );
  });

  it('changes nothing without a limit', () => {
    const content = [pdf('a.pdf', 1000)];
    limitDocumentPages([{ content }], undefined);
    expect(content).toEqual([pdf('a.pdf', 1000)]);
  });
});

describe('limitRequestPages', () => {
  it('reads the configured limit from the file config', () => {
    const messages = [{ content: [pdf('old.pdf', 10)] }, { content: [pdf('new.pdf', 10)] }];
    limitRequestPages(messages, [{ provider: Providers.OPENAI }], {
      pdfPageCount: { timeoutMs: 3000, maxMemoryMiB: 256, maxPagesPerRequest: 15 },
    });
    expect(messages[0].content).toEqual([note('old.pdf')]);
  });
});

describe('the error a reader sees', () => {
  it('is the typed payload the client maps to localized copy', () => {
    const error = new DocumentPageLimitError(130, 100);
    const shown = getUserFacingGenerationError(error, null, 'fallback');
    expect(JSON.parse(shown)).toEqual({ type: 'document_page_limit', pages: 130, limit: 100 });
  });
});
