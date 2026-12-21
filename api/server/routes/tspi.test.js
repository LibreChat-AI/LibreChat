const express = require('express');
const request = require('supertest');

const mockCreatePdf = jest.fn();
const mockUploadDocument = jest.fn();
const mockUploadKnowledge = jest.fn();
const mockListKnowledge = jest.fn();
const mockListDomains = jest.fn();
const mockAddDomain = jest.fn();
const mockUpdateDomain = jest.fn();
let mockConfig = {};

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  generateCheckAccess: jest.fn(() => (_req, _res, next) => next()),
  createTspiReportPdf: (...args) => mockCreatePdf(...args),
  uploadTspiDocument: (...args) => mockUploadDocument(...args),
  uploadTspiKnowledge: (...args) => mockUploadKnowledge(...args),
  listTspiKnowledge: (...args) => mockListKnowledge(...args),
  listTspiWebDomains: (...args) => mockListDomains(...args),
  addTspiWebDomain: (...args) => mockAddDomain(...args),
  updateTspiWebDomain: (...args) => mockUpdateDomain(...args),
}));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
  configMiddleware: (req, _res, next) => {
    req.config = mockConfig;
    next();
  },
}));
jest.mock('~/server/controllers/UserController', () => ({ deleteUserAccount: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/models', () => ({ getRoleByName: jest.fn() }));

const REPORT_ID = '0f34c5c43a2a499598bef3a73e7aeb54';

const app = express();
app.use('/api/tspi', require('./tspi'));

describe('GET /api/tspi/reports/:reportId/pdf', () => {
  const { TspiReportError } = jest.requireActual('@librechat/api');

  beforeEach(() => mockCreatePdf.mockReset());

  it('returns the PDF the Brain made for the signed-in user', async () => {
    mockCreatePdf.mockResolvedValue({
      filename: `TSPI_${REPORT_ID}_DRAFT.pdf`,
      buffer: Buffer.from('%PDF-1.7'),
    });

    const res = await request(app).get(`/api/tspi/reports/${REPORT_ID}/pdf`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain(`TSPI_${REPORT_ID}_DRAFT.pdf`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockCreatePdf).toHaveBeenCalledWith(REPORT_ID, expect.any(Object));
  });

  it('maps report errors to HTTP statuses', async () => {
    mockCreatePdf.mockRejectedValue(new TspiReportError('not_found', 'Report not found'));
    const res = await request(app).get(`/api/tspi/reports/${REPORT_ID}/pdf`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
  });

  it('returns 502 when the Brain call fails', async () => {
    mockCreatePdf.mockRejectedValue(new Error('connection refused'));
    const res = await request(app).get(`/api/tspi/reports/${REPORT_ID}/pdf`);
    expect(res.status).toBe(502);
  });
});

describe('TSPI upload routes', () => {
  const { TspiBrainError } = jest.requireActual('@librechat/api');

  beforeEach(() => {
    mockUploadDocument.mockReset();
    mockUploadKnowledge.mockReset();
    mockConfig = {};
  });

  it('passes one in-memory file, the form fields and the limits to the upload module', async () => {
    mockUploadKnowledge.mockResolvedValue({ target: 'knowledge', id: 's-1', stage: 'queued' });
    mockConfig = { tspi: { uploads: { knowledgeEnabled: true } } };

    const res = await request(app)
      .post('/api/tspi/knowledge')
      .field('conversationId', 'cnv-1')
      .field('title', 'Formula K')
      .field('attestedNoPatientData', 'true')
      .attach('file', Buffer.from('# Formula K'), {
        filename: 'k.md',
        contentType: 'text/markdown',
      });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ target: 'knowledge', id: 's-1', stage: 'queued' });
    const [user, body, file, limits] = mockUploadKnowledge.mock.calls[0];
    expect(user).toEqual(expect.objectContaining({ id: 'user-1' }));
    expect(body).toEqual(expect.objectContaining({ conversationId: 'cnv-1', title: 'Formula K' }));
    expect(file.buffer.toString()).toBe('# Formula K');
    expect(file.originalname).toBe('k.md');
    expect(limits).toEqual({ documents: true, knowledge: true, maxBytes: 20 * 1024 * 1024 });
  });

  it('refuses a file over tspi.uploads.maxBytes before the upload module runs', async () => {
    mockConfig = { tspi: { uploads: { maxBytes: 10 } } };
    const res = await request(app)
      .post('/api/tspi/documents')
      .field('conversationId', 'cnv-1')
      .attach('file', Buffer.alloc(64), { filename: 'big.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'too_large' });
    expect(mockUploadDocument).not.toHaveBeenCalled();
  });

  it("returns the Brain's problem code and nothing else", async () => {
    mockUploadDocument.mockRejectedValue(
      new TspiBrainError('conflict', 409, 'Another patient is open', 'PATIENT_CONTEXT_MISMATCH'),
    );
    const res = await request(app)
      .post('/api/tspi/documents')
      .field('conversationId', 'cnv-1')
      .attach('file', Buffer.from('%PDF-'), { filename: 'r.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'PATIENT_CONTEXT_MISMATCH' });
  });
});

describe('GET /api/tspi/knowledge', () => {
  it("returns the user's uploads, with the limits from tspi.uploads", async () => {
    mockConfig = { tspi: { uploads: { knowledgeEnabled: true } } };
    mockListKnowledge.mockResolvedValue([{ id: 's-1', stage: 'review' }]);
    const res = await request(app).get('/api/tspi/knowledge');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [{ id: 's-1', stage: 'review' }] });
    const [user, limits] = mockListKnowledge.mock.calls[0];
    expect(user).toEqual(expect.objectContaining({ id: 'user-1' }));
    expect(limits.knowledge).toBe(true);
  });
});

describe('/api/tspi/web-domains', () => {
  const { TspiBrainError } = jest.requireActual('@librechat/api');

  it('lists the sites for the signed-in user', async () => {
    mockListDomains.mockResolvedValue({
      domains: [],
      effective: ['who.int'],
      source: 'environment',
    });
    const res = await request(app).get('/api/tspi/web-domains');
    expect(res.status).toBe(200);
    expect(res.body.effective).toEqual(['who.int']);
    expect(mockListDomains.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 'user-1' }));
  });

  it('adds a site with 201', async () => {
    mockAddDomain.mockResolvedValue({ id: 'd-1', domain: 'fda.gov', active: true });
    const res = await request(app).post('/api/tspi/web-domains').send({ domain: 'fda.gov' });
    expect(res.status).toBe(201);
    expect(mockAddDomain.mock.calls[0][1]).toEqual({ domain: 'fda.gov' });
  });

  it('takes the domain from the path when enabling or disabling', async () => {
    mockUpdateDomain.mockResolvedValue({ id: 'd-1', domain: 'who.int', active: false });
    const res = await request(app)
      .patch('/api/tspi/web-domains/who.int')
      .send({ active: false, domain: 'ignored.org' });
    expect(res.status).toBe(200);
    expect(mockUpdateDomain.mock.calls[0][1]).toEqual({ active: false, domain: 'who.int' });
  });

  it("returns the Brain's refusal code and nothing else", async () => {
    mockAddDomain.mockRejectedValue(new TspiBrainError('forbidden', 403, 'No', 'FORBIDDEN'));
    const res = await request(app).post('/api/tspi/web-domains').send({ domain: 'fda.gov' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'FORBIDDEN' });
  });
});
