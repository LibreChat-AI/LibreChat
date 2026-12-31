import type { NextFunction, Request, Response } from 'express';
import { wrapFileUploadMiddleware } from './middleware';

function createResponse() {
  const status = jest.fn().mockReturnThis();
  const json = jest.fn().mockReturnThis();
  return { status, json } as unknown as Response & {
    status: jest.Mock;
    json: jest.Mock;
  };
}

describe('wrapFileUploadMiddleware', () => {
  it('returns 413 with a localized key on LIMIT_FILE_SIZE', () => {
    const parse = jest.fn((_req, _res, cb) =>
      cb(
        Object.assign(new Error('File too large'), {
          name: 'MulterError',
          code: 'LIMIT_FILE_SIZE',
        }),
      ),
    );
    const res = createResponse();
    const next = jest.fn() as NextFunction;

    wrapFileUploadMiddleware(parse)({} as Request, res, next);

    expect(res.status).toHaveBeenCalledWith(413);
    expect(res.json).toHaveBeenCalledWith({ message: 'com_error_files_server_size_limit' });
    expect(next).not.toHaveBeenCalled();
  });

  it('preserves the 400 Too many form fields refusal on LIMIT_FIELD_COUNT', () => {
    const parse = jest.fn((_req, _res, cb) =>
      cb(
        Object.assign(new Error('Too many fields'), {
          name: 'MulterError',
          code: 'LIMIT_FIELD_COUNT',
        }),
      ),
    );
    const res = createResponse();
    const next = jest.fn() as NextFunction;

    wrapFileUploadMiddleware(parse)({} as Request, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'Too many form fields' });
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 400 with a localized key for non-size Multer and malformed multipart errors', () => {
    const cases = [
      Object.assign(new Error('Unexpected field'), {
        name: 'MulterError',
        code: 'LIMIT_UNEXPECTED_FILE',
      }),
      new Error('Multipart: Boundary not found'),
    ];

    for (const err of cases) {
      const parse = jest.fn((_req, _res, cb) => cb(err));
      const res = createResponse();
      const next = jest.fn() as NextFunction;

      wrapFileUploadMiddleware(parse)({} as Request, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'com_error_files_upload' });
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('forwards unexpected server or OS errors to next()', () => {
    const osError = Object.assign(new Error('Multipart: EACCES'), { errno: -13 });
    const parse = jest.fn((_req, _res, cb) => cb(osError));
    const res = createResponse();
    const next = jest.fn() as NextFunction;

    wrapFileUploadMiddleware(parse)({} as Request, res, next);

    expect(next).toHaveBeenCalledWith(osError);
    expect(res.status).not.toHaveBeenCalled();
  });
});
