import { Providers } from '@librechat/agents';
import { ErrorTypes } from 'librechat-data-provider';
import type { PagedContentPart, PdfImageLimitClient } from './pages';
import type { DocumentRecipient } from './document';
import {
  limitRequestPages,
  documentPageLimit,
  limitDocumentPages,
  DocumentPageLimitError,
  recordPdfImageLimitNote,
  collectPdfImageLimitNote,
  initializePdfImageLimitNote,
  persistPdfImageLimitMetadata,
  restorePdfImageLimitMetadata,
  resolveRePausePdfImageLimitMetadata,
} from './pages';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { getUserFacingGenerationError } from '~/agents/failures/terminal';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { buildAbortedResponseMetadata } from '~/agents/usage';
import { countFormattedMessageTokens } from '~/agents/client';
import { encodeAndFormatDocuments } from './document';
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

  it('gives Claude on Vertex AI its own limit, and Bedrock none', () => {
    expect(documentPageLimit([claude('claude-opus-5-5@20260901')])).toBe(600);
    expect(documentPageLimit([claude('claude-3-haiku@20240307')])).toBe(100);
    const bedrock = { provider: Providers.BEDROCK, model: 'us.anthropic.claude-opus-5-5' };
    expect(documentPageLimit([bedrock])).toBeUndefined();
  });

  it('reads the runtime model before the saved one, as the encoder does', () => {
    const agent = (saved: string, runtime: string): DocumentRecipient => ({
      provider: Providers.ANTHROPIC,
      model: saved,
      model_parameters: { model: runtime },
    });
    expect(documentPageLimit([agent(SMALL, LARGE)])).toBe(600);
    expect(documentPageLimit([agent(LARGE, SMALL)])).toBe(100);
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

/** A valid PDF with `pages` empty pages, as the page counter reads it. */
function createPdf(pages: number): Buffer {
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids: string[] = [];
  for (let page = 1; page <= pages; page++) {
    kids.push(`${objects.length} 0 R`);
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
  }
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let pdf = '%PDF-1.7\n';
  const offsets: number[] = [];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

describe('a PDF as the Anthropic encoder builds it', () => {
  it('is counted, and its note keeps the file name', async () => {
    const pdfBuffer = createPdf(3);
    const file = {
      file_id: 'file-report',
      filename: 'report.pdf',
      filepath: '/uploads/report.pdf',
      source: 'local',
      bytes: pdfBuffer.length,
      type: 'application/pdf',
    };
    const { documents } = await encodeAndFormatDocuments(
      {},
      [file],
      {
        provider: Providers.ANTHROPIC,
        model: SMALL,
        inlineContent: new Map([[file, pdfBuffer.toString('base64')]]),
      },
      jest.fn(),
    );
    expect(documents).toHaveLength(1);
    const messages = [
      { content: [...documents, text('Read this')] },
      { content: [pdf('new.pdf', 99)] },
    ];
    limitRequestPages(messages, [{ provider: Providers.ANTHROPIC, model: SMALL }]);
    expect(messages[0].content).toEqual([note('report.pdf'), text('Read this')]);
  });
});

describe('limitRequestPages', () => {
  it('lets a turn with no attachment through once earlier PDFs together pass the limit', () => {
    const messages = [
      { content: [pdf('first.pdf', 60), text('Read this')] },
      { content: [text('Done')] },
      { content: [pdf('second.pdf', 30), text('And this')] },
      { content: [text('Done')] },
      { content: [pdf('third.pdf', 50), text('And this one')] },
      { content: [text('Done')] },
      { content: [text('Compare them')] },
    ];
    expect(() =>
      limitRequestPages(messages, [{ provider: Providers.ANTHROPIC, model: SMALL }]),
    ).not.toThrow();
    expect(messages.map(({ content }) => content)).toEqual([
      [note('first.pdf'), text('Read this')],
      [text('Done')],
      [pdf('second.pdf', 30), text('And this')],
      [text('Done')],
      [pdf('third.pdf', 50), text('And this one')],
      [text('Done')],
      [text('Compare them')],
    ]);
  });

  it('leaves a request to a provider without a page limit as it is', () => {
    const content = [pdf('a.pdf', 400)];
    const messages = [{ content }, { content: [pdf('b.pdf', 400)] }];
    limitRequestPages(messages, [{ provider: Providers.OPENAI, model: 'gpt-4o' }]);
    expect(messages[0].content).toBe(content);
  });
});

describe('history pruning', () => {
  it('can only over-count: a note costs fewer tokens than the one-page PDF it replaces', () => {
    const name = 'a'.repeat(250) + '.pdf';
    for (const encoding of ['claude', 'o200k_base'] as const) {
      const counted = countFormattedMessageTokens(
        { role: 'user', content: [pdf(name, 1)] },
        encoding,
      );
      const sent = countFormattedMessageTokens({ role: 'user', content: [note(name)] }, encoding);
      expect(sent).toBeLessThan(counted);
    }
  });
});

describe('the error a reader sees', () => {
  it('is the typed payload the client maps to localized copy', () => {
    const error = new DocumentPageLimitError(130, 100);
    const shown = getUserFacingGenerationError(error, null, 'fallback');
    expect(JSON.parse(shown)).toEqual({ type: 'document_page_limit', pages: 130, limit: 100 });
  });
});

describe('collectPdfImageLimitNote', () => {
  it('notes >150-page OpenAI PDFs once per branch, repeats on regenerate, and combines multiple files', async () => {
    const pdf151 = createPdf(151);
    const pdf160 = createPdf(160);
    const first = {
      file_id: 'f1',
      filename: 'scan-a.pdf',
      filepath: '/uploads/scan-a.pdf',
      source: 'local',
      bytes: pdf151.length,
      type: 'application/pdf',
    };
    const second = {
      file_id: 'f2',
      filename: 'scan-b.pdf',
      filepath: '/uploads/scan-b.pdf',
      source: 'local',
      bytes: pdf160.length,
      type: 'application/pdf',
    };
    const { documents } = await encodeAndFormatDocuments(
      {},
      [first, second],
      {
        provider: Providers.OPENAI,
        useResponsesApi: true,
        inlineContent: new Map([
          [first, pdf151.toString('base64')],
          [second, pdf160.toString('base64')],
        ]),
      },
      jest.fn(),
    );

    const payload = [{ content: [...documents, text('Read both')] }];
    const firstTurn = collectPdfImageLimitNote(payload, [
      { messageId: 'u1', isCreatedByUser: true },
    ]);
    expect(firstTurn).toEqual({
      pdfImageLimit: [
        { file_id: 'f1', filename: 'scan-a.pdf' },
        { file_id: 'f2', filename: 'scan-b.pdf' },
      ],
    });

    // Second answer in the same branch skips files already noted on an earlier answer.
    const secondTurn = collectPdfImageLimitNote(payload, [
      { messageId: 'u1', isCreatedByUser: true },
      { messageId: 'a1', isCreatedByUser: false, metadata: firstTurn },
      { messageId: 'u2', isCreatedByUser: true },
    ]);
    expect(secondTurn).toBeUndefined();

    // Regenerating replaces a1, so a1 is not in the branch ancestors and the note shows again.
    const regenerated = collectPdfImageLimitNote(payload, [
      { messageId: 'u1', isCreatedByUser: true },
    ]);
    expect(regenerated).toEqual(firstTurn);
  });

  it('notes a >150-page PDF when a handoff or added-convo recipient is direct OpenAI', async () => {
    const pdf151 = createPdf(151);
    const file = {
      file_id: 'f3',
      filename: 'handoff.pdf',
      filepath: '/uploads/handoff.pdf',
      source: 'local',
      bytes: pdf151.length,
      type: 'application/pdf',
    };
    const { documents } = await encodeAndFormatDocuments(
      {},
      [file],
      {
        provider: Providers.GOOGLE,
        recipients: [{ provider: Providers.OPENAI, endpoint: Providers.OPENAI }],
        inlineContent: new Map([[file, pdf151.toString('base64')]]),
      },
      jest.fn(),
    );
    expect(collectPdfImageLimitNote([{ content: documents }], [])).toEqual({
      pdfImageLimit: [{ file_id: 'f3', filename: 'handoff.pdf' }],
    });

    // Earlier branch answer noted f3; Turn 2 pauses with NO initial over-limit PDF of its own,
    // resumes, skips steering f3 (already noted on the branch), notes newly steered f4, re-pauses
    // (preserving existing message metadata), and stops while preserving [f4] alongside usage.
    const branchMessages = [
      { messageId: 'u1', isCreatedByUser: true },
      {
        messageId: 'a1',
        isCreatedByUser: false,
        metadata: { pdfImageLimit: [{ file_id: 'f3', filename: 'handoff.pdf' }] },
      },
      { messageId: 'u2', isCreatedByUser: true },
    ];
    const turn2: PdfImageLimitClient = { responseMessageId: 'a2' };
    await initializePdfImageLimitNote(turn2, [{ content: documents }], branchMessages);
    expect(turn2.pdfImageLimitMetadata).toBeUndefined();
    expect(turn2.pdfImageLimitNoted).toEqual(['id:f3']);

    const steeredFile = {
      file_id: 'f4',
      filename: 'steered.pdf',
      filepath: '/uploads/steered.pdf',
      source: 'local',
      bytes: pdf151.length,
      type: 'application/pdf',
    };
    const { documents: steeredDocs } = await encodeAndFormatDocuments(
      {},
      [steeredFile],
      {
        provider: Providers.OPENAI,
        useResponsesApi: true,
        inlineContent: new Map([[steeredFile, pdf151.toString('base64')]]),
      },
      jest.fn(),
    );

    const jobStore = new InMemoryJobStore();
    GenerationJobManager.configure({
      jobStore,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
    try {
      const job = await GenerationJobManager.createJob('pdf-limit-hitl-stream', 'user-1');
      await jobStore.updateJob(
        'pdf-limit-hitl-stream',
        {
          tokenUsage: JSON.stringify([
            {
              input_tokens: 100,
              output_tokens: 25,
              total_tokens: 125,
              provider: Providers.OPENAI,
              cost: 0.002,
            },
          ]),
        },
        job.createdAt,
      );
      await persistPdfImageLimitMetadata(
        GenerationJobManager,
        'pdf-limit-hitl-stream',
        {
          pdfImageLimit: turn2.pdfImageLimitMetadata?.pdfImageLimit,
          pdfImageLimitNoted: turn2.pdfImageLimitNoted,
        },
        job.createdAt,
      );
      const loaded = await GenerationJobManager.getJob('pdf-limit-hitl-stream');
      expect(loaded?.metadata.pdfImageLimit).toBeUndefined();
      expect(loaded?.metadata.pdfImageLimitNoted).toEqual(['id:f3']);

      const resumed: PdfImageLimitClient = {};
      restorePdfImageLimitMetadata(resumed, loaded?.metadata);
      expect(resumed.pdfImageLimitMetadata).toBeUndefined();
      expect(resumed.pdfImageLimitNoted).toEqual(['id:f3']);

      // Steering f3 (already noted on an earlier branch answer) must not emit a duplicate note.
      await recordPdfImageLimitNote(resumed, documents);
      expect(resumed.pdfImageLimitMetadata).toBeUndefined();

      // Steering a new over-limit PDF f4 records it, then re-pause persists it while preserving
      // unrelated row metadata and keeping pdfImageLimitNoted intact across a second resume.
      await recordPdfImageLimitNote(resumed, steeredDocs);
      const getMessages = jest.fn(async () => [{ metadata: { mcpRefused: ['Calendar'] } }]);
      const rePauseMetadata = await resolveRePausePdfImageLimitMetadata({
        client: resumed,
        persisted: loaded?.metadata.pdfImageLimit,
        getMessages,
        messageId: 'a2',
        userId: 'user-1',
      });
      expect(getMessages).toHaveBeenCalledWith({ messageId: 'a2', user: 'user-1' });
      expect(rePauseMetadata).toEqual({
        mcpRefused: ['Calendar'],
        pdfImageLimit: [{ file_id: 'f4', filename: 'steered.pdf' }],
      });
      await persistPdfImageLimitMetadata(
        GenerationJobManager,
        'pdf-limit-hitl-stream',
        rePauseMetadata,
        job.createdAt,
      );
      const reloaded = await GenerationJobManager.getJob('pdf-limit-hitl-stream');
      const resumedAgain: PdfImageLimitClient = {};
      restorePdfImageLimitMetadata(resumedAgain, reloaded?.metadata);
      expect(resumedAgain.pdfImageLimitMetadata).toEqual({
        pdfImageLimit: [{ file_id: 'f4', filename: 'steered.pdf' }],
      });
      expect(resumedAgain.pdfImageLimitNoted).toEqual(['id:f3']);
      await recordPdfImageLimitNote(resumedAgain, documents);
      expect(resumedAgain.pdfImageLimitMetadata).toEqual({
        pdfImageLimit: [{ file_id: 'f4', filename: 'steered.pdf' }],
      });

      // Stopping the re-paused turn preserves pdfImageLimit in both the live FINAL event and DB metadata.
      await jobStore.updateJob(
        'pdf-limit-hitl-stream',
        { createdEventEmitted: true },
        job.createdAt,
      );
      const aborted = await GenerationJobManager.abortJob('pdf-limit-hitl-stream', {
        expectedCreatedAt: job.createdAt,
        stopped: true,
      });
      expect(aborted.success).toBe(true);
      expect(
        (aborted.finalEvent as { responseMessage?: { metadata?: unknown } } | undefined)
          ?.responseMessage?.metadata,
      ).toEqual({
        pdfImageLimit: [{ file_id: 'f4', filename: 'steered.pdf' }],
      });
      expect(buildAbortedResponseMetadata(aborted.jobData)).toEqual({
        usage: {
          input: 100,
          output: 25,
          cacheWrite: 0,
          cacheRead: 0,
          cost: 0.002,
        },
        pdfImageLimit: [{ file_id: 'f4', filename: 'steered.pdf' }],
      });

      // Stopping a never-paused running turn after initial + steered PDFs also preserves both notices.
      const liveJob = await GenerationJobManager.createJob('pdf-limit-live-stop', 'user-1');
      await jobStore.updateJob(
        'pdf-limit-live-stop',
        { createdEventEmitted: true },
        liveJob.createdAt,
      );
      const liveClient: PdfImageLimitClient = { responseMessageId: 'a-live' };
      const liveTarget = {
        manager: GenerationJobManager,
        streamId: 'pdf-limit-live-stop',
        createdAt: liveJob.createdAt,
      };
      await initializePdfImageLimitNote(liveClient, [{ content: documents }], [], liveTarget);
      await recordPdfImageLimitNote(liveClient, steeredDocs, liveTarget);
      const liveAborted = await GenerationJobManager.abortJob('pdf-limit-live-stop', {
        expectedCreatedAt: liveJob.createdAt,
        stopped: true,
      });
      const expectedLive = [
        { file_id: 'f3', filename: 'handoff.pdf' },
        { file_id: 'f4', filename: 'steered.pdf' },
      ];
      expect(
        (liveAborted.finalEvent as { responseMessage?: { metadata?: unknown } } | undefined)
          ?.responseMessage?.metadata,
      ).toEqual({ pdfImageLimit: expectedLive });
      expect(buildAbortedResponseMetadata(liveAborted.jobData)).toEqual({
        pdfImageLimit: expectedLive,
      });
    } finally {
      await GenerationJobManager.destroy();
    }
  });
});
