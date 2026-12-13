import { generateKeyPairSync } from 'crypto';
import type { TspiActionDeps } from './actions';
import type { TspiUploadFile, TspiUploadLimits } from './upload';
import { resetTspiMcpTokenCache } from '../auth/tspiMcpToken';
import { createTspiBrainClient, TspiBrainError } from './brainClient';
import {
  safeFilename,
  tspiUploadLimits,
  listTspiKnowledge,
  uploadTspiDocument,
  uploadTspiKnowledge,
  TSPI_UPLOAD_DEFAULT_MAX_BYTES,
} from './upload';
import { tspiActionError } from './actions';

const { privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const CNV = '0b7f4c1e-5a8d-4f8e-9a51-2f0b6c3d1e77';
const user = { id: '66a1b2c3d4e5f60718293a4b', tspiRole: 'clinician' };
const PDF = Buffer.from('%PDF-1.7 test');
const ON: TspiUploadLimits = { documents: true, knowledge: true, maxBytes: 1024 };

const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;

interface Sent {
  url: string;
  headers: Record<string, string>;
  fields: Record<string, string>;
  file?: { name: string; type: string; text: string };
}

/** A fake Brain: records each multipart request and answers with `response`. */
function fakeBrain(status: number, response: unknown) {
  const sent: Sent[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const form = init.body as FormData;
    const fields: Record<string, string> = {};
    let file: Sent['file'];
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') {
        fields[key] = value;
        continue;
      }
      const blob = value as File;
      file = { name: blob.name, type: blob.type, text: await blob.text() };
    }
    sent.push({ url, headers: init.headers as Record<string, string>, fields, file });
    return new Response(JSON.stringify(response), { status });
  }) as unknown as typeof fetch;
  const deps: TspiActionDeps = {
    ownsConversation: async (_userId, conversationId) => conversationId === CNV,
    brain: (u, cnv) =>
      createTspiBrainClient(u, { baseUrl: 'https://brain.test', conversationId: cnv, fetch: impl }),
  };
  return { sent, deps };
}

const file = (over: Partial<TspiUploadFile> = {}): TspiUploadFile => ({
  buffer: PDF,
  originalname: 'Lab report.pdf',
  mimetype: 'application/pdf',
  size: PDF.length,
  ...over,
});

const knowledge = {
  conversationId: CNV,
  title: 'Formula K monograph',
  kind: 'module',
  citation: JSON.stringify({ authors: 'Lee K', year: '2023', doi: '' }),
  attestedNoPatientData: 'true',
};

beforeEach(() => {
  process.env.TSPI_MCP_JWT_PRIVATE_KEY_BASE64 = Buffer.from(PEM).toString('base64');
  delete process.env.TSPI_MCP_JWT_AUDIENCE;
  delete process.env.TSPI_BRAIN_JWT_AUDIENCE;
  resetTspiMcpTokenCache();
});

describe('tspiUploadLimits', () => {
  it('keeps patient uploads on and knowledge uploads off by default', () => {
    expect(tspiUploadLimits(undefined)).toEqual({
      documents: true,
      knowledge: false,
      maxBytes: TSPI_UPLOAD_DEFAULT_MAX_BYTES,
    });
    expect(
      tspiUploadLimits({ uploads: { enabled: false, knowledgeEnabled: true, maxBytes: 5 } }),
    ).toEqual({ documents: false, knowledge: true, maxBytes: 5 });
  });
});

describe('uploadTspiDocument', () => {
  it('sends the file for the open patient with an aud=tspi-api token for this chat', async () => {
    const { sent, deps } = fakeBrain(201, {
      id: 'doc-1',
      duplicate: false,
      current_version: { ingestion_status: 'awaiting_confirmation' },
    });
    const receipt = await uploadTspiDocument(
      user,
      { conversationId: CNV, patientId: 'p-1', kind: 'lab', title: 'Oct labs' },
      file(),
      ON,
      deps,
    );
    expect(receipt).toEqual({
      target: 'patient_document',
      id: 'doc-1',
      stage: 'awaiting_confirmation',
      duplicate: false,
    });
    const [req] = sent;
    expect(req.url).toBe('https://brain.test/api/v2/chat-contexts/current/documents');
    expect(req.fields).toEqual({ kind: 'lab', title: 'Oct labs', patient_id: 'p-1' });
    expect(req.file).toEqual({
      name: 'Lab report.pdf',
      type: 'application/pdf',
      text: '%PDF-1.7 test',
    });
    expect(req.headers['Content-Type']).toBeUndefined();
    const token = claims(req.headers.Authorization.replace('Bearer ', ''));
    expect(token.aud).toBe('tspi-api');
    expect(token.cnv).toBe(CNV);
  });

  it('refuses a conversation the user does not own before calling the Brain', async () => {
    const { sent, deps } = fakeBrain(201, {});
    await expect(
      uploadTspiDocument(user, { conversationId: 'someone-elses' }, file(), ON, deps),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(sent).toHaveLength(0);
  });

  it('checks size, type, kind and the setting before anything is sent', async () => {
    const { sent, deps } = fakeBrain(201, {});
    const input = { conversationId: CNV };
    const cases: Array<[TspiUploadFile, TspiUploadLimits, string]> = [
      [file({ size: 2048 }), ON, 'too_large'],
      [file({ buffer: Buffer.alloc(0), size: 0 }), ON, 'empty_file'],
      [
        file({ originalname: 'x.exe', mimetype: 'application/x-msdownload' }),
        ON,
        'unsupported_type',
      ],
      [file({ originalname: 'notes.md', mimetype: 'text/markdown' }), ON, 'unsupported_type'],
      [file(), { ...ON, documents: false }, 'uploads_disabled'],
    ];
    for (const [f, limits, problem] of cases) {
      const error = await uploadTspiDocument(user, input, f, limits, deps).catch((e) => e);
      expect(error).toBeInstanceOf(TspiBrainError);
      expect(tspiActionError(error).body.error).toBe(problem);
    }
    await expect(
      uploadTspiDocument(user, { ...input, kind: 'poem' }, file(), ON, deps),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      tspiActionError(
        await uploadTspiDocument(user, input, file({ size: 2048 }), ON, deps).catch((e) => e),
      ).status,
    ).toBe(413);
    expect(sent).toHaveLength(0);
  });

  it('passes on the Brain refusing a changed patient as its problem code', async () => {
    const { deps } = fakeBrain(409, {
      code: 'PATIENT_CONTEXT_MISMATCH',
      detail: 'Another patient',
    });
    const error = await uploadTspiDocument(
      user,
      { conversationId: CNV, patientId: 'p-2' },
      file(),
      ON,
      deps,
    ).catch((e) => e);
    expect(tspiActionError(error)).toEqual({
      status: 409,
      body: { error: 'PATIENT_CONTEXT_MISMATCH' },
    });
  });

  it('guesses the type from the extension when the browser sends none', async () => {
    const { sent, deps } = fakeBrain(201, { id: 'doc-2', current_version: null });
    await uploadTspiDocument(
      user,
      { conversationId: CNV },
      file({ originalname: 'scan.JPG', mimetype: 'application/octet-stream' }),
      ON,
      deps,
    );
    expect(sent[0].file?.type).toBe('image/jpeg');
  });
});

describe('uploadTspiKnowledge', () => {
  it('sends a knowledge document with its citation and the attestation', async () => {
    const { sent, deps } = fakeBrain(201, { id: 's-1', stage: 'queued', duplicate: false });
    const receipt = await uploadTspiKnowledge(
      user,
      { ...knowledge, collection: 'external', evidenceLevel: 'reference' },
      file({ originalname: 'formula-k.md', mimetype: 'text/markdown' }),
      ON,
      deps,
    );
    expect(receipt).toEqual({ target: 'knowledge', id: 's-1', stage: 'queued', duplicate: false });
    expect(sent[0].url).toBe('https://brain.test/api/v2/knowledge/documents');
    expect(sent[0].fields).toEqual({
      title: 'Formula K monograph',
      kind: 'module',
      collection: 'external',
      evidence_level: 'reference',
      citation: JSON.stringify({ authors: 'Lee K', year: '2023' }),
      attested_no_patient_data: 'true',
    });
    expect(sent[0].file?.type).toBe('text/markdown');
  });

  it('needs the attestation, a title, the setting and valid fields', async () => {
    const { sent, deps } = fakeBrain(201, {});
    const tries: Array<[Record<string, unknown>, TspiUploadLimits, number]> = [
      [{ ...knowledge, attestedNoPatientData: 'false' }, ON, 400],
      [{ ...knowledge, title: '  ' }, ON, 400],
      [knowledge, { ...ON, knowledge: false }, 403],
      [{ ...knowledge, collection: 'pending' }, ON, 400],
      [{ ...knowledge, evidenceLevel: 'gold' }, ON, 400],
      [{ ...knowledge, replaces: '../etc' }, ON, 400],
      [{ ...knowledge, citation: '{"journal":"x"}' }, ON, 400],
      [{ ...knowledge, citation: 'not json' }, ON, 400],
    ];
    for (const [input, limits, status] of tries) {
      await expect(uploadTspiKnowledge(user, input, file(), limits, deps)).rejects.toMatchObject({
        status,
      });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('safeFilename', () => {
  it('keeps a plain name and drops paths and control characters', () => {
    expect(safeFilename('C:\\Users\\dr\\Lab "Oct".pdf')).toBe('Lab Oct.pdf');
    expect(safeFilename('../../etc/passwd')).toBe('passwd');
    expect(safeFilename('\u0000')).toBe('upload');
  });
});

describe('the knowledge side panel', () => {
  it('uploads without a conversation: no ownership check and no cnv in the token', async () => {
    const { sent, deps } = fakeBrain(201, { id: 's-2', stage: 'queued' });
    const owns = jest.spyOn(deps, 'ownsConversation');
    const receipt = await uploadTspiKnowledge(
      user,
      { ...knowledge, conversationId: undefined },
      file(),
      ON,
      deps,
    );
    expect(receipt.id).toBe('s-2');
    expect(owns).not.toHaveBeenCalled();
    expect(claims(sent[0].headers.Authorization.replace('Bearer ', '')).cnv).toBeUndefined();
  });

  it('still checks a conversation that is given', async () => {
    const { sent, deps } = fakeBrain(201, {});
    await expect(
      uploadTspiKnowledge(user, { ...knowledge, conversationId: 'not-mine' }, file(), ON, deps),
    ).rejects.toMatchObject({ status: 403 });
    expect(sent).toHaveLength(0);
  });

  it("lists the user's own uploads with their stage", async () => {
    const urls: string[] = [];
    const impl = (async (url: string) => {
      urls.push(url);
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 's-1',
              title: 'Formula K',
              kind: 'module',
              version: 2,
              collection: 'pending',
              stage: 'review',
              needs_phi_ack: true,
              review_reason: null,
              created_at: '2026-12-11T08:00:00Z',
              storage_key: 'never-forwarded',
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const deps: TspiActionDeps = {
      ownsConversation: async () => false,
      brain: (u, cnv) =>
        createTspiBrainClient(u, {
          baseUrl: 'https://brain.test',
          conversationId: cnv,
          fetch: impl,
        }),
    };
    const items = await listTspiKnowledge(user, ON, deps);
    expect(urls).toEqual(['https://brain.test/api/v2/knowledge/documents?mine=true&limit=20']);
    expect(items).toEqual([
      {
        id: 's-1',
        title: 'Formula K',
        kind: 'module',
        version: 2,
        collection: 'pending',
        stage: 'review',
        needsPhiAck: true,
        reviewReason: null,
        createdAt: '2026-12-11T08:00:00Z',
      },
    ]);
    await expect(listTspiKnowledge(user, { ...ON, knowledge: false }, deps)).rejects.toMatchObject({
      status: 403,
    });
  });
});
