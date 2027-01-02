import express from 'express';
import request from 'supertest';
import {
  SKILL_IMPORT_EXTENSIONS,
  SKILL_IMPORT_TYPE_ERROR,
  skillImportFileFilter,
  skillUploadErrorHandler,
} from './middleware';

function runFilter(originalname: string): Promise<{ error: Error | null; accepted?: boolean }> {
  return new Promise((resolve) => {
    skillImportFileFilter(
      {} as express.Request,
      { originalname } as Express.Multer.File,
      (error: Error | null, accepted?: boolean) => resolve({ error, accepted }),
    );
  });
}

describe('skill upload middleware', () => {
  it.each(['guide.md', 'archive.zip', 'bundle.skill', 'README.MD', 'PACK.SKILL'])(
    'accepts allowed skill import extension: %s',
    async (originalname) => {
      const result = await runFilter(originalname);

      expect(result.error).toBeNull();
      expect(result.accepted).toBe(true);
    },
  );

  it.each(['notes.txt', 'archive.tar.gz', 'no-extension'])(
    'rejects unsupported skill import extension with fixed type error: %s',
    async (originalname) => {
      const result = await runFilter(originalname);

      expect(result.error).toBeInstanceOf(Error);
      expect(result.error?.message).toBe(SKILL_IMPORT_TYPE_ERROR);
      expect(SKILL_IMPORT_EXTENSIONS.has('.md')).toBe(true);
    },
  );

  it('returns 400 for MulterError and the type error, and forwards other errors', async () => {
    const app = express();
    app.get('/multer', (_req, _res, next) => {
      const err = new Error('File too large');
      err.name = 'MulterError';
      next(err);
    });
    app.get('/type', (_req, _res, next) => {
      next(new Error(SKILL_IMPORT_TYPE_ERROR));
    });
    app.get('/other-only', (_req, _res, next) => {
      next(new Error('Only primary replica can accept writes'));
    });
    app.use(skillUploadErrorHandler);
    app.use(
      (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ forwarded: err.message });
      },
    );

    const multerRes = await request(app).get('/multer');
    expect(multerRes.status).toBe(400);
    expect(multerRes.body).toEqual({ error: 'File too large' });

    const typeRes = await request(app).get('/type');
    expect(typeRes.status).toBe(400);
    expect(typeRes.body).toEqual({ error: SKILL_IMPORT_TYPE_ERROR });

    const forwardedRes = await request(app).get('/other-only');
    expect(forwardedRes.status).toBe(500);
    expect(forwardedRes.body).toEqual({ forwarded: 'Only primary replica can accept writes' });
  });
});
