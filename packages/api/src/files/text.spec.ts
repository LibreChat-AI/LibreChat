import { Readable } from 'stream';
import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('fs', () => ({
  readFileSync: jest.fn(),
  createReadStream: jest.fn(),
}));

jest.mock('../crypto/jwt', () => ({
  generateRagToken: jest.fn(),
}));

jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn(),
  interceptors: {
    request: { use: jest.fn(), eject: jest.fn() },
    response: { use: jest.fn(), eject: jest.fn() },
  },
}));

jest.mock('form-data', () => {
  return jest.fn().mockImplementation(() => ({
    append: jest.fn(),
    getHeaders: jest.fn().mockReturnValue({ 'content-type': 'multipart/form-data' }),
  }));
});

// Mock the utils module to avoid AWS SDK issues
jest.mock('../utils', () => ({
  logAxiosError: jest.fn((args) => {
    if (typeof args === 'object' && args.message) {
      return args.message;
    }
    return 'Error';
  }),
  readFileAsBuffer: jest.fn(),
}));

// Now import everything after mocks are in place
import { EmptyExtractedTextError } from './upload/errors';
import { parseTextNative, parseText } from './text';
import fs, { ReadStream } from 'fs';
import axios from 'axios';
import FormData from 'form-data';
import type { ServerRequest } from '~/types';
import { generateRagToken } from '~/crypto/jwt';
import { logAxiosError, readFileAsBuffer } from '~/utils';

const mockedFs = fs as jest.Mocked<typeof fs>;
const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockedFormData = FormData as jest.MockedClass<typeof FormData>;
const mockedGenerateRagToken = generateRagToken as jest.MockedFunction<typeof generateRagToken>;
const mockedReadFileAsBuffer = readFileAsBuffer as jest.MockedFunction<typeof readFileAsBuffer>;
const mockedLogAxiosError = logAxiosError as jest.MockedFunction<typeof logAxiosError>;
const mockedLoggerError = logger.error as jest.MockedFunction<typeof logger.error>;

describe('text', () => {
  const mockFile: Express.Multer.File = {
    fieldname: 'file',
    originalname: 'test.txt',
    encoding: '7bit',
    mimetype: 'text/plain',
    size: 100,
    destination: '/tmp',
    filename: 'test.txt',
    path: '/tmp/test.txt',
    buffer: Buffer.from('test content'),
    stream: new Readable(),
  };

  const mockReq = {
    user: { id: 'user123' },
  } as ServerRequest;

  const mockFileId = 'file123';

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.RAG_API_URL;
  });

  describe('parseTextNative', () => {
    it('should successfully parse a text file', async () => {
      const mockText = 'Hello, world!';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      const result = await parseTextNative(mockFile);

      expect(mockedReadFileAsBuffer).toHaveBeenCalledWith('/tmp/test.txt', {
        fileSize: 100,
      });
      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
    });

    it('should handle file read errors', async () => {
      const mockError = new Error('File not found');
      mockedReadFileAsBuffer.mockRejectedValue(mockError);

      await expect(parseTextNative(mockFile)).rejects.toThrow('File not found');
    });
  });

  describe('parseText', () => {
    beforeEach(() => {
      mockedGenerateRagToken.mockResolvedValue('mock-jwt-token');

      const mockFormDataInstance = {
        append: jest.fn(),
        getHeaders: jest.fn().mockReturnValue({ 'content-type': 'multipart/form-data' }),
      };
      mockedFormData.mockImplementation(() => mockFormDataInstance as unknown as FormData);

      mockedFs.createReadStream.mockReturnValue({} as unknown as ReadStream);
    });

    it('should fall back to native parsing when RAG_API_URL is not defined', async () => {
      const mockText = 'Native parsing result';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      const result = await parseText({
        req: mockReq,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('should reject Latin-1 text when fileConfig.text.allowWindows1252Fallback is false', async () => {
      const latin1Buf = Buffer.from('Cr\u00e8me br\u00fbl\u00e9e', 'latin1');
      mockedReadFileAsBuffer.mockResolvedValue({
        content: latin1Buf,
        bytes: latin1Buf.length,
      });

      const strictReq = {
        user: { id: 'user123' },
        config: { fileConfig: { text: { allowWindows1252Fallback: false } } },
      } as ServerRequest;

      await expect(
        parseText({
          req: strictReq,
          file: mockFile,
          file_id: mockFileId,
        }),
      ).rejects.toThrow('com_error_files_unsupported_text_encoding');
    });

    it('should fall back to native parsing when health check fails', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const mockText = 'Native parsing result';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      mockedAxios.get.mockRejectedValue(new Error('Health check failed'));

      const result = await parseText({
        req: mockReq,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(mockedAxios.get).toHaveBeenCalledWith('http://rag-api.test/health', {
        timeout: 10000,
      });
      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
    });

    it('should fall back to native parsing when health check returns non-OK status', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const mockText = 'Native parsing result';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      mockedAxios.get.mockResolvedValue({
        status: 500,
        statusText: 'Internal Server Error',
      });

      const result = await parseText({
        req: mockReq,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
    });

    it('falls back to native parsing when RAG returns empty or whitespace-only text, and rejects unreadable empty content', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const probeText = 'unique probe phrase from non-empty text file';
      const probeBytes = Buffer.byteLength(probeText, 'utf8');

      mockedAxios.get.mockResolvedValue({
        status: 200,
        statusText: 'OK',
      });

      for (const ragText of ['', '   \n\t ']) {
        mockedAxios.post.mockResolvedValueOnce({ data: { text: ragText } });
        mockedReadFileAsBuffer.mockResolvedValueOnce({
          content: Buffer.from(probeText),
          bytes: probeBytes,
        });

        const result = await parseText({
          req: mockReq,
          file: mockFile,
          file_id: mockFileId,
        });

        expect(result).toEqual({
          text: probeText,
          bytes: probeBytes,
          source: FileSources.text,
        });
      }

      mockedAxios.post.mockResolvedValueOnce({ data: { text: '' } });
      mockedReadFileAsBuffer.mockResolvedValueOnce({
        content: Buffer.from('   \n\t '),
        bytes: 6,
      });

      await expect(
        parseText({
          req: mockReq,
          file: mockFile,
          file_id: mockFileId,
        }),
      ).rejects.toThrow('com_error_files_no_readable_text');
    });

    it('should fall back to native parsing when RAG API response lacks text property', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const mockText = 'Native parsing result';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      mockedAxios.get.mockResolvedValue({
        status: 200,
        statusText: 'OK',
      });

      mockedAxios.post.mockResolvedValue({
        data: {},
      });

      const result = await parseText({
        req: mockReq,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
    });

    it('should fall back to native parsing when user is undefined', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const mockText = 'Native parsing result';
      const mockBytes = Buffer.byteLength(mockText, 'utf8');

      mockedReadFileAsBuffer.mockResolvedValue({
        content: Buffer.from(mockText),
        bytes: mockBytes,
      });

      const result = await parseText({
        req: { user: undefined } as ServerRequest,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(mockedGenerateRagToken).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(result).toEqual({
        text: mockText,
        bytes: mockBytes,
        source: FileSources.text,
      });
    });

    it.each([
      { mimetype: 'text/markdown', originalname: 'notes.md' },
      { mimetype: 'text/x-markdown', originalname: 'notes.md' },
      { mimetype: 'text/md', originalname: 'notes' },
      { mimetype: 'application/markdown', originalname: 'notes.md' },
      { mimetype: 'application/x-markdown', originalname: 'notes.md' },
      { mimetype: 'text/plain', originalname: 'notes.md' },
      { mimetype: 'application/octet-stream', originalname: 'README.md' },
      { mimetype: 'application/octet-stream', originalname: 'GUIDE.MARKDOWN' },
      { mimetype: 'application/octet-stream', originalname: 'post.mdown' },
      { mimetype: 'application/octet-stream', originalname: 'post.mkdn' },
      { mimetype: 'application/octet-stream', originalname: 'post.mkd' },
      { mimetype: 'application/octet-stream', originalname: 'docs.mdwn' },
      { mimetype: 'text/markdown; charset=utf-8', originalname: 'notes' },
      { mimetype: 'TEXT/MARKDOWN', originalname: 'notes' },
      { mimetype: '  text/markdown ; charset=UTF-8  ', originalname: 'notes' },
      { mimetype: '', originalname: 'notes.md' },
    ])(
      'should short-circuit to native parsing for markdown file (%o)',
      async ({ mimetype, originalname }) => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        const mockText = '# Heading\n\n**bold** text';
        const mockBytes = Buffer.byteLength(mockText, 'utf8');

        mockedReadFileAsBuffer.mockResolvedValue({
          content: Buffer.from(mockText),
          bytes: mockBytes,
        });

        const result = await parseText({
          req: mockReq,
          file: { ...mockFile, mimetype, originalname },
          file_id: mockFileId,
        });

        expect(mockedAxios.get).not.toHaveBeenCalled();
        expect(mockedAxios.post).not.toHaveBeenCalled();
        expect(mockedReadFileAsBuffer).toHaveBeenCalledWith('/tmp/test.txt', {
          fileSize: 100,
        });
        expect(result).toEqual({
          text: mockText,
          bytes: mockBytes,
          source: FileSources.text,
        });
      },
    );

    it('should still call the RAG API for non-markdown text files', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const mockText = 'plain text content';

      mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
      mockedAxios.post.mockResolvedValue({ data: { text: mockText } });

      await parseText({
        req: mockReq,
        file: mockFile,
        file_id: mockFileId,
      });

      expect(mockedAxios.post).toHaveBeenCalledWith(
        'http://rag-api.test/text',
        expect.any(Object),
        expect.objectContaining({ timeout: 300000 }),
      );
    });

    it('should forward original filename and resolved MIME type to the RAG text endpoint', async () => {
      process.env.RAG_API_URL = 'http://rag-api.test';
      const stream = {} as unknown as ReadStream;
      mockedFs.createReadStream.mockReturnValue(stream);
      mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
      mockedAxios.post.mockResolvedValue({ data: { text: 'profile content' } });

      await parseText({
        req: mockReq,
        file: {
          ...mockFile,
          path: '/tmp/staged-uuid-GeneralProfile.wprp',
          originalname: 'GeneralProfile.wprp',
          mimetype: 'application/octet-stream',
        },
        file_id: mockFileId,
      });

      const formInstance = mockedFormData.mock.results[0].value as { append: jest.Mock };
      expect(formInstance.append).toHaveBeenCalledWith('file', stream, {
        filename: 'GeneralProfile.wprp',
        contentType: 'application/xml',
      });
    });

    describe('allowNativeFallback: false', () => {
      const docFile = {
        ...mockFile,
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        originalname: 'report.docx',
      } as Express.Multer.File;

      it('should throw instead of native parsing when RAG_API_URL is not defined', async () => {
        await expect(
          parseText({
            req: mockReq,
            file: docFile,
            file_id: mockFileId,
            allowNativeFallback: false,
          }),
        ).rejects.toThrow('native fallback is disabled');
        expect(mockedReadFileAsBuffer).not.toHaveBeenCalled();
      });

      it('should throw instead of native parsing when the health check fails', async () => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        mockedAxios.get.mockRejectedValue(new Error('Health check failed'));

        await expect(
          parseText({
            req: mockReq,
            file: docFile,
            file_id: mockFileId,
            allowNativeFallback: false,
          }),
        ).rejects.toThrow('native fallback is disabled');
        expect(mockedReadFileAsBuffer).not.toHaveBeenCalled();
      });

      it('should throw instead of native parsing when the RAG text call fails', async () => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
        mockedAxios.post.mockRejectedValue(new Error('RAG boom'));

        await expect(
          parseText({
            req: mockReq,
            file: docFile,
            file_id: mockFileId,
            allowNativeFallback: false,
          }),
        ).rejects.toThrow('native fallback is disabled');
        expect(mockedReadFileAsBuffer).not.toHaveBeenCalled();
      });

      it('does not log protected filenames or provider response data', async () => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
        const providerError = Object.assign(new Error('PRIVATE provider response'), {
          response: { status: 502, data: 'PRIVATE document fragment' },
        });
        mockedAxios.post.mockRejectedValue(providerError);
        const protectedReq = {
          user: { id: 'user123' },
          config: {
            filters: {
              files: {
                pii: {
                  fields: ['extracted_text'],
                  uninspectable: 'block',
                },
              },
            },
          },
        } as ServerRequest;
        const protectedFile = {
          ...docFile,
          originalname: 'PRIVATE-report.docx',
        } as Express.Multer.File;

        let thrownError: unknown;
        try {
          await parseText({
            req: protectedReq,
            file: protectedFile,
            file_id: mockFileId,
            allowNativeFallback: false,
          });
        } catch (error) {
          thrownError = error;
        }

        expect(thrownError).toBeInstanceOf(Error);
        expect((thrownError as Error).message).toContain('file_id=file123');
        expect((thrownError as Error).message).not.toContain('PRIVATE');
        expect(mockedLogAxiosError).not.toHaveBeenCalled();
        expect(mockedLoggerError).toHaveBeenCalledWith('[parseText] RAG API text parsing failed', {
          type: 'Error',
          status: 502,
        });
        expect(JSON.stringify(mockedLoggerError.mock.calls)).not.toContain('PRIVATE');
      });

      it('rejects empty RAG text without native decoding when allowNativeFallback is false, including .md filenames', async () => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
        mockedAxios.post.mockResolvedValue({ data: { text: '' } });

        await expect(
          parseText({
            req: mockReq,
            file: { ...docFile, originalname: 'disguised.md' },
            file_id: mockFileId,
            allowNativeFallback: false,
          }),
        ).rejects.toBeInstanceOf(EmptyExtractedTextError);
        expect(mockedReadFileAsBuffer).not.toHaveBeenCalled();
      });

      it('should return the RAG result when RAG is available', async () => {
        process.env.RAG_API_URL = 'http://rag-api.test';
        const mockText = 'extracted docx text';
        mockedAxios.get.mockResolvedValue({ status: 200, statusText: 'OK' });
        mockedAxios.post.mockResolvedValue({ data: { text: mockText } });

        const result = await parseText({
          req: mockReq,
          file: docFile,
          file_id: mockFileId,
          allowNativeFallback: false,
        });

        expect(result).toEqual({
          text: mockText,
          bytes: Buffer.byteLength(mockText, 'utf8'),
          source: FileSources.text,
        });
      });
    });
  });
});
