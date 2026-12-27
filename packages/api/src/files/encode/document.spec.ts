import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import { FileContext, mbToBytes } from 'librechat-data-provider';
import type { AppConfig, IMongoFile } from '@librechat/data-schemas';
import type { BedrockDocumentBlock, ServerRequest } from '~/types';
import type { PayloadContentPart } from './document';
import {
  CONTENT_TRAVERSAL_MAX_DEPTH,
  CONTENT_TRAVERSAL_MAX_NODES,
  ContentTraversalLimitError,
} from '~/protection/adapters/nested';
import { encodeAndFormatDocuments, dedupeDocumentNames } from './document';

/** Mock the validation module */
jest.mock('~/files/validation', () => ({
  validatePdf: jest.fn(),
  validateBedrockDocument: jest.fn(),
  getBedrockDocumentLimit: jest.requireActual('~/files/validation').getBedrockDocumentLimit,
  getAnthropicPdfPageLimit: jest.requireActual('~/files/validation').getAnthropicPdfPageLimit,
}));

/** Mock the utils module */
jest.mock('./utils', () => ({
  getFileStream: jest.fn(),
  getConfiguredFileSizeLimit: jest.fn(),
  skipMissingAttachment: jest.requireActual('./utils').skipMissingAttachment,
  AttachmentObjectNotFoundError: jest.requireActual('./utils').AttachmentObjectNotFoundError,
  AttachmentSizeError: jest.requireActual('./utils').AttachmentSizeError,
  isConfiguredProviderMediaType: jest.requireActual('./utils').isConfiguredProviderMediaType,
}));

import { validatePdf, validateBedrockDocument } from '~/files/validation';
import {
  getFileStream,
  AttachmentSizeError,
  getConfiguredFileSizeLimit,
  AttachmentObjectNotFoundError,
} from './utils';
import { Types } from 'mongoose';

const mockedValidatePdf = validatePdf as jest.MockedFunction<typeof validatePdf>;
const mockedValidateBedrockDocument = validateBedrockDocument as jest.MockedFunction<
  typeof validateBedrockDocument
>;
const mockedGetFileStream = getFileStream as jest.MockedFunction<typeof getFileStream>;
const mockedGetConfiguredFileSizeLimit = getConfiguredFileSizeLimit as jest.MockedFunction<
  typeof getConfiguredFileSizeLimit
>;

describe('encodeAndFormatDocuments - fileConfig integration', () => {
  const mockStrategyFunctions = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    /** Default mock implementation for getConfiguredFileSizeLimit */
    mockedGetConfiguredFileSizeLimit.mockImplementation((req, params) => {
      if (!req.config?.fileConfig) {
        return undefined;
      }
      const { provider, endpoint } = params;
      const lookupKey = endpoint ?? provider;
      const fileConfig = req.config.fileConfig;
      const endpoints = fileConfig.endpoints;
      if (endpoints?.[lookupKey]) {
        const limit = endpoints[lookupKey].fileSizeLimit;
        return limit !== undefined ? mbToBytes(limit) : undefined;
      }
      if (endpoints?.default) {
        const limit = endpoints.default.fileSizeLimit;
        return limit !== undefined ? mbToBytes(limit) : undefined;
      }
      return undefined;
    });
  });

  /** Helper to create a mock request with file config */
  const createMockRequest = (
    fileSizeLimit?: number,
    provider: string = Providers.OPENAI,
  ): Partial<AppConfig> => ({
    config:
      fileSizeLimit !== undefined
        ? {
            fileConfig: {
              endpoints: {
                [provider]: {
                  fileSizeLimit,
                },
              },
            },
          }
        : undefined,
  });

  /** Helper to create a mock request whose endpoint lists its own `supportedMimeTypes` */
  const createOptInRequest = (
    supportedMimeTypes: string[],
    provider: string = Providers.OPENAI,
  ): Partial<AppConfig> => ({
    config: {
      fileConfig: {
        endpoints: {
          [provider]: {
            fileSizeLimit: 30,
            supportedMimeTypes,
          },
        },
      },
    },
  });

  /** Helper to create a mock PDF file */
  const createMockFile = (sizeInMB: number): IMongoFile =>
    ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      file_id: new Types.ObjectId().toString(),
      filename: 'test.pdf',
      type: 'application/pdf',
      bytes: Math.floor(sizeInMB * 1024 * 1024),
      object: 'file',
      usage: 0,
      source: 'test',
      filepath: '/test/path.pdf',
      createdAt: new Date(),
      updatedAt: new Date(),
    }) as unknown as IMongoFile;

  const createMockDocFile = (sizeInMB: number, mimeType: string, filename: string): IMongoFile =>
    ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      file_id: new Types.ObjectId().toString(),
      filename,
      type: mimeType,
      bytes: Math.floor(sizeInMB * 1024 * 1024),
      object: 'file',
      usage: 0,
      source: 'test',
      filepath: `/test/path/${filename}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }) as unknown as IMongoFile;

  describe('Configuration extraction and validation', () => {
    it('should pass configured file size limit to validatePdf for OpenAI', async () => {
      const configuredLimit = mbToBytes(15);
      const req = createMockRequest(15) as ServerRequest;
      const file = createMockFile(10);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        configuredLimit,
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should pass undefined when no fileConfig is provided', async () => {
      const req = {} as ServerRequest;
      const file = createMockFile(10);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        undefined,
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should pass undefined when fileConfig.endpoints is not defined', async () => {
      const req = {
        config: {
          fileConfig: {},
        },
      } as ServerRequest;
      const file = createMockFile(10);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      /** When fileConfig has no endpoints, getConfiguredFileSizeLimit returns undefined */
      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        undefined,
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should use endpoint-specific config for Anthropic', async () => {
      const parser = { timeoutMs: 5_000, maxMemoryMiB: 300 };
      const configuredLimit = mbToBytes(20);
      const req = {
        config: {
          fileConfig: {
            pdfPageCount: parser,
            endpoints: {
              [Providers.ANTHROPIC]: {
                fileSizeLimit: 20,
              },
            },
          },
        },
      } as unknown as ServerRequest;
      const file = createMockFile(15);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.ANTHROPIC,
        configuredLimit,
        undefined,
        parser,
        expect.any(Object),
      );
    });

    it('should use endpoint-specific config for Google', async () => {
      const configuredLimit = mbToBytes(25);
      const req = {
        config: {
          fileConfig: {
            endpoints: {
              [Providers.GOOGLE]: {
                fileSizeLimit: 25,
              },
            },
          },
        },
      } as unknown as ServerRequest;
      const file = createMockFile(18);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.GOOGLE },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.GOOGLE,
        configuredLimit,
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should pass undefined when provider-specific config not found and no default', async () => {
      const req = {
        config: {
          fileConfig: {
            endpoints: {
              /** Only configure a different provider, not OpenAI */
              [Providers.ANTHROPIC]: {
                fileSizeLimit: 25,
              },
            },
          },
        },
      } as unknown as ServerRequest;
      const file = createMockFile(20);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      /** When provider-specific config not found and no default, returns undefined */
      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        undefined,
        undefined,
        undefined,
        expect.any(Object),
      );
    });
  });

  describe('Validation failure handling', () => {
    it('should throw error when validation fails', async () => {
      const req = createMockRequest(10) as ServerRequest;
      const file = createMockFile(12);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({
        isValid: false,
        error: 'PDF file size (12MB) exceeds the 10MB limit',
      });

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        ),
      ).rejects.toThrow('PDF validation failed: PDF file size (12MB) exceeds the 10MB limit');
    });

    it('should not call validatePdf for non-PDF files', async () => {
      const req = createMockRequest(10) as ServerRequest;
      const file: IMongoFile = {
        ...createMockFile(5),
        type: 'image/jpeg',
        filename: 'test.jpg',
      };

      const mockContent = Buffer.from('test-image-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).not.toHaveBeenCalled();
    });
  });

  describe('Bug reproduction scenarios', () => {
    it('should respect user-configured lower limit (stricter than provider)', async () => {
      /**
       * Scenario: User sets openAI.fileSizeLimit = 5MB (stricter than 10MB provider limit)
       * Uploads 7MB PDF
       * Expected: Validation called with 5MB limit
       */
      const req = createMockRequest(5) as ServerRequest;
      const file = createMockFile(7);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({
        isValid: false,
        error: 'PDF file size (7MB) exceeds the 5MB limit',
      });

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        ),
      ).rejects.toThrow('PDF validation failed');

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        mbToBytes(5),
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should respect user-configured higher limit (allows API changes)', async () => {
      /**
       * Scenario: User sets openAI.fileSizeLimit = 50MB (higher than 10MB provider default)
       * Uploads 15MB PDF
       * Expected: Validation called with 50MB limit, allowing files between 10-50MB
       * This allows users to take advantage of API limit increases
       */
      const req = createMockRequest(50) as ServerRequest;
      const file = createMockFile(15);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        mbToBytes(50),
        undefined,
        undefined,
        expect.any(Object),
      );
    });

    it('should handle multiple files with different sizes', async () => {
      const req = createMockRequest(10) as ServerRequest;
      const file1 = createMockFile(5);
      const file2 = createMockFile(8);

      const mockContent1 = Buffer.from('pdf-content-1').toString('base64');
      const mockContent2 = Buffer.from('pdf-content-2').toString('base64');

      mockedGetFileStream
        .mockResolvedValueOnce({
          file: file1,
          content: mockContent1,
          metadata: file1,
        })
        .mockResolvedValueOnce({
          file: file2,
          content: mockContent2,
          metadata: file2,
        });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file1, file2],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(mockedValidatePdf).toHaveBeenCalledTimes(2);
      expect(mockedValidatePdf).toHaveBeenNthCalledWith(
        1,
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        mbToBytes(10),
        undefined,
        undefined,
        expect.any(Object),
      );
      expect(mockedValidatePdf).toHaveBeenNthCalledWith(
        2,
        expect.any(Buffer),
        expect.any(Number),
        Providers.OPENAI,
        mbToBytes(10),
        undefined,
        undefined,
        expect.any(Object),
      );
    });
  });

  describe('Document formatting after validation', () => {
    it('should format Anthropic document with valid PDF', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockFile(20);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'document',
        source: {
          type: 'base64',
          media_type: 'application/pdf',
          data: mockContent,
        },
        citations: { enabled: true },
      });
    });

    it('should format Bedrock document with valid PDF', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockFile(3);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'file',
        source_type: 'base64',
        mime_type: 'application/pdf',
        data: mockContent,
        metadata: { name: 'test_pdf' },
      });
    });

    it('refuses a Bedrock document over the limit from its recorded size, without reading it', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockFile(8);
      file.type = 'text/csv';

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.BEDROCK },
          mockStrategyFunctions,
        ),
      ).rejects.toBeInstanceOf(AttachmentSizeError);
      expect(mockedGetFileStream).not.toHaveBeenCalled();
    });

    it('bounds the Bedrock read at the limit and reports an object larger than its record', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockFile(1);
      file.type = 'text/csv';
      const limit = mbToBytes(4.5);
      mockedGetFileStream.mockRejectedValue(
        new AttachmentSizeError(file.file_id, 'data.csv', limit),
      );

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.BEDROCK },
          mockStrategyFunctions,
        ),
      ).rejects.toBeInstanceOf(AttachmentSizeError);
      expect(mockedGetFileStream.mock.calls[0][5]).toBe(limit);
    });

    it('reads a Bedrock document up to a limit the operator set above the provider default', async () => {
      const req = createMockRequest(10, Providers.BEDROCK) as ServerRequest;
      const file = createMockFile(8);
      file.type = 'text/csv';
      mockedGetFileStream.mockResolvedValue({
        file,
        content: Buffer.from('a,b').toString('base64'),
        metadata: file,
      });
      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );
      expect(result.documents).toHaveLength(1);
      expect(mockedGetFileStream.mock.calls[0][5]).toBe(mbToBytes(10));
    });

    it('leaves out a replayed Bedrock document that is gone, whatever size was recorded', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockFile(8);
      file.type = 'text/csv';
      const onMissingFile = jest.fn();
      mockedGetFileStream.mockRejectedValue(new AttachmentObjectNotFoundError(file.file_id));

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK, onMissingFile },
        mockStrategyFunctions,
      );
      expect(result.documents).toHaveLength(0);
      expect(onMissingFile).toHaveBeenCalledWith(file);
      expect(mockedGetFileStream.mock.calls[0][5]).toBe(mbToBytes(4.5));
    });

    it('reads a document under timeouts.fileFetchMs', async () => {
      const req = { config: { timeouts: { fileFetchMs: 1_234 } } } as unknown as ServerRequest;
      const file = createMockFile(3);
      mockedGetFileStream.mockResolvedValue({
        file,
        content: Buffer.from('%PDF-1.4 test').toString('base64'),
        metadata: file,
      });
      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );
      expect(mockedGetFileStream.mock.calls[0][4]).toMatchObject({
        timeout: 1_234,
        timeoutErrorMessage: expect.stringContaining('timeouts.fileFetchMs (1234 ms)'),
      });
    });

    it('leaves reads for other providers unbounded', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockFile(3);
      mockedGetFileStream.mockResolvedValue({
        file,
        content: Buffer.from('%PDF-1.4 test').toString('base64'),
        metadata: file,
      });
      mockedValidatePdf.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );
      expect(mockedGetFileStream.mock.calls[0][5]).toBeUndefined();
    });

    it('should format Bedrock CSV document', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockDocFile(1, 'text/csv', 'data.csv');

      const mockContent = Buffer.from('col1,col2\nval1,val2').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'file',
        source_type: 'base64',
        mime_type: 'text/csv',
        data: mockContent,
        metadata: { name: 'data_csv' },
      });
    });

    it('should format Bedrock DOCX document', async () => {
      const req = createMockRequest() as ServerRequest;
      const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const file = createMockDocFile(2, mimeType, 'report.docx');

      const mockContent = Buffer.from('docx-binary-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'file',
        source_type: 'base64',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: mockContent,
        metadata: { name: 'report_docx' },
      });
    });

    it('should format Bedrock plain text document', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockDocFile(0.5, 'text/plain', 'notes.txt');

      const mockContent = Buffer.from('plain text content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'file',
        source_type: 'base64',
        mime_type: 'text/plain',
        data: mockContent,
        metadata: { name: 'notes_txt' },
      });
    });

    it('should thread model to validateBedrockDocument when model is provided', async () => {
      const req = createMockRequest() as ServerRequest;
      const model = 'anthropic.claude-sonnet-4-20250514-v1:0';
      const file = createMockDocFile(1, 'text/csv', 'data.csv');

      const mockContent = Buffer.from('col1,col2\nval1,val2').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });

      await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK, model },
        mockStrategyFunctions,
      );

      expect(mockedValidateBedrockDocument).toHaveBeenCalledWith(
        expect.any(Number),
        'text/csv',
        expect.any(Buffer),
        undefined,
        model,
      );
    });

    it('should reject Bedrock document when validation fails', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockDocFile(3, 'text/csv', 'big.csv');

      const mockContent = Buffer.from('large-csv-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidateBedrockDocument.mockResolvedValue({
        isValid: false,
        error: 'File size (5.0MB) exceeds the 4.5MB limit for Bedrock',
      });

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.BEDROCK },
          mockStrategyFunctions,
        ),
      ).rejects.toThrow('Document validation failed');
    });

    it('should format OpenAI document with responses API', async () => {
      const req = createMockRequest(15) as ServerRequest;
      const file = createMockFile(10);

      const mockContent = Buffer.from('test-pdf-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      mockedValidatePdf.mockResolvedValue({ isValid: true });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, useResponsesApi: true },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'input_file',
        filename: 'test.pdf',
        file_data: `data:application/pdf;base64,${mockContent}`,
      });
    });

    it.each([Providers.GOOGLE, Providers.VERTEXAI] as const)(
      'should format %s PDF as media block when responses API is enabled',
      async (provider) => {
        const req = createMockRequest(15, provider) as ServerRequest;
        const file = createMockFile(10);

        const mockContent = Buffer.from('test-pdf-content').toString('base64');
        mockedGetFileStream.mockResolvedValue({
          file,
          content: mockContent,
          metadata: file,
        });

        mockedValidatePdf.mockResolvedValue({ isValid: true });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider, useResponsesApi: true },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(1);
        expect(result.documents[0]).toMatchObject({
          type: 'media',
          mimeType: 'application/pdf',
          data: mockContent,
        });
        expect(result.documents[0]).not.toHaveProperty('type', 'input_file');
      },
    );
  });

  describe('Generic document encoding path', () => {
    it('should format text/plain for Anthropic as a plain-text document source', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'text/plain', 'notes.txt');

      const mockContent = Buffer.from('plain text content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'document',
        source: {
          type: 'text',
          media_type: 'text/plain',
          data: 'plain text content',
        },
        citations: { enabled: true },
        context: 'File: "notes.txt"',
      });
      expect(result.files).toHaveLength(1);
    });

    it('should format text/html for Anthropic as a plain-text document source', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'text/html', 'page.html');

      const mockContent = Buffer.from('<html>content</html>').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: '<html>content</html>' },
        citations: { enabled: true },
      });
    });

    it('should format application/json for Anthropic as a plain-text document source', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'application/json', 'data.json');

      const mockContent = Buffer.from('{"key":"value"}').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: '{"key":"value"}' },
        citations: { enabled: true },
      });
    });

    it('should skip non-PDF binary documents for Anthropic without contacting storage', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(
        1,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'report.docx',
      );

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(0);
      expect(result.files).toHaveLength(0);
      expect(mockedGetFileStream).not.toHaveBeenCalled();
    });

    it('should apply Claude document restrictions through an OpenAI-compatible gateway', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(
        1,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'report.xlsx',
      );

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, model: 'anthropic/claude-sonnet-4-6' },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(0);
      expect(result.files).toHaveLength(0);
      expect(mockedGetFileStream).not.toHaveBeenCalled();
    });

    it('should send textual documents as text parts to Claude through an OpenAI-compatible gateway', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'text/plain', 'notes.txt');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: Buffer.from('hello from test').toString('base64'),
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, model: 'claude-auto-latest' },
        mockStrategyFunctions,
      );

      expect(result.documents).toEqual([
        { type: 'text', text: 'File: "notes.txt"\n\nhello from test' },
      ]);
      expect(result.files).toHaveLength(1);
    });

    it('should send textual documents as text parts for non-Claude OpenAI models on chat completions', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'text/html', 'page.html');
      const mockContent = Buffer.from('<p>hi</p>').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, model: 'gpt-5.4' },
        mockStrategyFunctions,
      );

      expect(result.documents).toEqual([{ type: 'text', text: 'File: "page.html"\n\n<p>hi</p>' }]);
    });

    it('should keep textual documents as input_file parts for non-Claude OpenAI models on the responses API', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(1, 'text/html', 'page.html');
      const mockContent = Buffer.from('<p>hi</p>').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, model: 'gpt-5.4', useResponsesApi: true },
        mockStrategyFunctions,
      );

      expect(result.documents).toEqual([
        {
          type: 'input_file',
          filename: 'page.html',
          file_data: `data:text/html;base64,${mockContent}`,
        },
      ]);
    });

    it('should retain XLSX support for non-Claude OpenAI models', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const file = createMockDocFile(
        1,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'report.xlsx',
      );
      const mockContent = Buffer.from('xlsx-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, model: 'gpt-5.4' },
        mockStrategyFunctions,
      );

      expect(result.documents).toMatchObject([
        {
          type: 'file',
          file: {
            filename: 'report.xlsx',
            file_data: `data:${file.type};base64,${mockContent}`,
          },
        },
      ]);
      expect(result.files).toEqual([file]);
      expect(mockedGetFileStream).toHaveBeenCalledTimes(1);
    });

    it('should still encode supported Anthropic documents when mixed with unsupported ones', async () => {
      const req = createMockRequest(30) as ServerRequest;
      const docxFile = createMockDocFile(1, 'application/vnd.ms-excel', 'sheet.xls');
      const textFile = createMockDocFile(1, 'text/markdown', 'readme.md');

      const mockContent = Buffer.from('# heading').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file: textFile,
        content: mockContent,
        metadata: textFile,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [docxFile, textFile],
        { provider: Providers.ANTHROPIC },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: '# heading' },
      });
      expect(result.files).toHaveLength(1);
      expect(mockedGetFileStream).toHaveBeenCalledTimes(1);
    });

    it('should format text/csv for OpenAI responses API', async () => {
      const req = createMockRequest(15) as ServerRequest;
      const file = createMockDocFile(1, 'text/csv', 'data.csv');

      const mockContent = Buffer.from('a,b\n1,2').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI, useResponsesApi: true },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'input_file',
        filename: 'data.csv',
        file_data: `data:text/csv;base64,${mockContent}`,
      });
      expect(result.files).toHaveLength(1);
    });

    describe('native Google/Vertex ignores the upload allowlist', () => {
      const officeTypes = [
        ['XLSX', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'r.xlsx'],
        [
          'DOCX',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'r.docx',
        ],
      ] as const;

      it.each(
        [Providers.GOOGLE, Providers.VERTEXAI].flatMap((provider) =>
          officeTypes.map(
            ([label, mimeType, filename]) =>
              [provider, label, mimeType, filename] as [Providers, string, string, string],
          ),
        ),
      )(
        'omits %s %s even when the endpoint lists it',
        async (provider, _label, mimeType, filename) => {
          const req = createOptInRequest([mimeType], provider) as ServerRequest;
          const file = createMockDocFile(1, mimeType, filename);

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider },
            mockStrategyFunctions,
          );

          expect(result.documents).toHaveLength(0);
          expect(result.files).toHaveLength(0);
          expect(result.omitted).toEqual([
            { file_id: file.file_id, filename, type: mimeType, reason: 'unsupported_type' },
          ]);
          expect(mockedGetFileStream).not.toHaveBeenCalled();
        },
      );

      it.each([Providers.GOOGLE, Providers.VERTEXAI])(
        'sends a listed application/sql to %s as a text part, not inline media',
        async (provider) => {
          const req = createOptInRequest(['^application/sql$'], provider) as ServerRequest;
          const file = createMockDocFile(1, 'application/sql', 'query.sql');
          const content = Buffer.from('SELECT 1;').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            { type: 'text', text: 'File: "query.sql"\n\nSELECT 1;' },
          ]);
        },
      );

      it('keeps a listed XLSX as a file part for Gemini behind a gateway', async () => {
        const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const req = createOptInRequest([mimeType]) as ServerRequest;
        const file = createMockDocFile(1, mimeType, 'report.xlsx');
        const content = Buffer.from('xlsx-binary').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI, model: 'gemini-auto-latest' },
          mockStrategyFunctions,
        );

        expect(result.documents).toEqual([
          {
            type: 'file',
            file: { filename: 'report.xlsx', file_data: `data:${mimeType};base64,${content}` },
          },
        ]);
        expect(result.omitted).toBeUndefined();
      });
    });

    it('should keep text/plain as a file block for a standard OpenAI-like provider when the endpoint lists it', async () => {
      const req = createOptInRequest(['^text/plain$']) as ServerRequest;
      const file = createMockDocFile(1, 'text/plain', 'readme.txt');

      const mockContent = Buffer.from('readme content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.OPENAI },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(1);
      expect(result.documents[0]).toMatchObject({
        type: 'file',
        file: {
          filename: 'readme.txt',
          file_data: `data:text/plain;base64,${mockContent}`,
        },
      });
      expect(result.files).toHaveLength(1);
    });

    describe('textual documents without an endpoint opt-in', () => {
      const sql = 'SELECT 1;';

      const encodeSql = async (
        req: ServerRequest,
        params: Parameters<typeof encodeAndFormatDocuments>[2],
      ) => {
        const file = createMockDocFile(1, 'application/sql', 'query.sql');
        mockedGetFileStream.mockResolvedValue({
          file,
          content: Buffer.from(sql).toString('base64'),
          metadata: file,
        });
        return encodeAndFormatDocuments(req, [file], params, mockStrategyFunctions);
      };

      it.each([
        ['OpenAI chat completions', Providers.OPENAI, false],
        ['OpenAI responses API', Providers.OPENAI, true],
        ['OpenRouter', Providers.OPENROUTER, false],
        ['Google', Providers.GOOGLE, false],
        ['Vertex AI', Providers.VERTEXAI, false],
      ])(
        'sends application/sql to %s as a text part under the inherited list',
        async (_label, provider, useResponsesApi) => {
          const req = createMockRequest(30, provider) as ServerRequest;

          const result = await encodeSql(req, { provider, useResponsesApi });

          expect(result.documents).toEqual([{ type: 'text', text: `File: "query.sql"\n\n${sql}` }]);
          expect(result.files).toHaveLength(1);
        },
      );

      it('sends a textual type as a text part when no fileConfig is set', async () => {
        const req = createMockRequest() as ServerRequest;

        const result = await encodeSql(req, { provider: Providers.OPENAI });

        expect(result.documents).toEqual([{ type: 'text', text: `File: "query.sql"\n\n${sql}` }]);
      });

      it('sends textual documents as text parts to Claude through a gateway on the responses API', async () => {
        const req = createMockRequest(30) as ServerRequest;

        const result = await encodeSql(req, {
          provider: Providers.OPENAI,
          model: 'claude-auto-latest',
          useResponsesApi: true,
        });

        expect(result.documents).toEqual([{ type: 'text', text: `File: "query.sql"\n\n${sql}` }]);
      });

      it('keeps application/sql as a file part when the endpoint lists it', async () => {
        const req = createOptInRequest(['^application/sql$']) as ServerRequest;

        const result = await encodeSql(req, { provider: Providers.OPENAI });

        expect(result.documents).toEqual([
          {
            type: 'file',
            file: {
              filename: 'query.sql',
              file_data: `data:application/sql;base64,${Buffer.from(sql).toString('base64')}`,
            },
          },
        ]);
      });

      it('keeps application/sql as an input_file on the responses API when the endpoint lists it', async () => {
        const req = createOptInRequest(['^application/sql$']) as ServerRequest;

        const result = await encodeSql(req, { provider: Providers.OPENAI, useResponsesApi: true });

        expect(result.documents).toMatchObject([{ type: 'input_file', filename: 'query.sql' }]);
      });

      it('keeps a PDF as a file part under the inherited list', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const file = createMockFile(1);
        const content = Buffer.from('%PDF-1.4').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });
        mockedValidatePdf.mockResolvedValue({ isValid: true });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );

        expect(result.documents).toMatchObject([
          { type: 'file', file: { file_data: `data:application/pdf;base64,${content}` } },
        ]);
      });

      it.each([
        ['text/plain', 'fixture.txt', 'plain text'],
        ['text/csv', 'fixture.csv', 'a,b\n1,2'],
        ['text/html', 'fixture.html', '<p>hi</p>'],
        ['application/json', 'fixture.json', '{"a":1}'],
      ])(
        'sends %s to OpenAI chat completions as a text part under the inherited list',
        async (mimeType, filename, text) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = createMockDocFile(1, mimeType, filename);
          const content = Buffer.from(text).toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI, model: 'gpt-5.1' },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            { type: 'text', text: `File: "${filename}"\n\n${text}` },
          ]);
          expect(result.files).toHaveLength(1);
        },
      );

      it.each([
        ['text/plain', 'fixture.txt'],
        ['text/csv', 'fixture.csv'],
        ['application/json', 'fixture.json'],
      ])(
        'keeps %s as an input_file on the OpenAI responses API under the inherited list',
        async (mimeType, filename) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = createMockDocFile(1, mimeType, filename);
          const content = Buffer.from('x').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI, useResponsesApi: true },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            { type: 'input_file', filename, file_data: `data:${mimeType};base64,${content}` },
          ]);
        },
      );

      it('keeps application/json as a file part for OpenAI when the endpoint lists it', async () => {
        const req = createOptInRequest(['^application/json$']) as ServerRequest;
        const file = createMockDocFile(1, 'application/json', 'data.json');
        const content = Buffer.from('{"a":1}').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );

        expect(result.documents).toMatchObject([
          { type: 'file', file: { file_data: `data:application/json;base64,${content}` } },
        ]);
      });

      it.each([Providers.GOOGLE, Providers.VERTEXAI])(
        'keeps text/csv as inline media for %s under the inherited list',
        async (provider) => {
          const req = createMockRequest(30, provider) as ServerRequest;
          const file = createMockDocFile(1, 'text/csv', 'data.csv');
          const content = Buffer.from('a,b\n1,2').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            { type: 'media', mimeType: 'text/csv', data: content },
          ]);
        },
      );

      it('sends application/xml to OpenAI as a text part under the inherited list', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const file = createMockDocFile(1, 'application/xml', 'data.xml');
        const content = Buffer.from('<a>1</a>').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );

        expect(result.documents).toEqual([{ type: 'text', text: 'File: "data.xml"\n\n<a>1</a>' }]);
      });

      it.each(['application/yaml', 'application/typescript'])(
        'sends %s to OpenAI chat completions as a text part under the inherited list',
        async (mimeType) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = createMockDocFile(1, mimeType, 'file');
          const content = Buffer.from('a: 1').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([{ type: 'text', text: 'File: "file"\n\na: 1' }]);
        },
      );

      it.each([
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ])('skips %s for Google under the inherited list', async (mimeType) => {
        const req = createMockRequest(30, Providers.GOOGLE) as ServerRequest;
        const file = createMockDocFile(1, mimeType, 'office-file');

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.GOOGLE },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(0);
        expect(mockedGetFileStream).not.toHaveBeenCalled();
      });

      it('skips XLSX for Gemini through an OpenAI-compatible gateway', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const file = createMockDocFile(
          1,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'report.xlsx',
        );

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI, model: 'gemini-auto-latest' },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(0);
        expect(mockedGetFileStream).not.toHaveBeenCalled();
      });

      it('sends application/json to Gemini through a gateway as a text part', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const file = createMockDocFile(1, 'application/json', 'data.json');
        const content = Buffer.from('{"a":1}').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI, model: 'gemini-auto-latest', useResponsesApi: true },
          mockStrategyFunctions,
        );

        expect(result.documents).toEqual([{ type: 'text', text: 'File: "data.json"\n\n{"a":1}' }]);
      });

      it.each([
        [Providers.GOOGLE, undefined],
        [Providers.OPENAI, 'gemini-auto-latest'],
      ])(
        'sends inherited application/vnd.coffeescript to Gemini (%s) as a text part',
        async (provider, model) => {
          const req = createMockRequest(30, provider) as ServerRequest;
          const file = createMockDocFile(1, 'application/vnd.coffeescript', 'app.coffee');
          const content = Buffer.from('x = 1').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider, model },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([{ type: 'text', text: 'File: "app.coffee"\n\nx = 1' }]);
        },
      );
    });

    describe('decoded text budgets', () => {
      const createBudgetRequest = (fileTokenLimit?: number, fileContextCharLimit?: number) =>
        ({
          body: fileTokenLimit != null ? { fileTokenLimit } : {},
          config: { fileConfig: { fileContextCharLimit } },
        }) as unknown as ServerRequest;

      const mockSqlFile = (filename: string, bytes: number) => {
        const file = createMockDocFile(bytes / (1024 * 1024), 'application/sql', filename);
        const content = Buffer.from('SELECT 1;\n'.repeat(bytes / 10)).toString('base64');
        mockedGetFileStream.mockResolvedValueOnce({ file, content, metadata: file });
        return file;
      };

      it('bounds a 2 MB SQL text part by the token and character limits', async () => {
        const req = createBudgetRequest(8, 100);
        const file = mockSqlFile('big.sql', 2_000_000);

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(1);
        const block = result.documents[0] as { type: string; text: string };
        expect(block.type).toBe('text');
        expect(block.text.startsWith('File: "big.sql"')).toBe(true);
        expect(block.text.length).toBeLessThanOrEqual(100);
        expect(result.files).toHaveLength(1);
      });

      it('shares the character limit across calls of one request and omits past it', async () => {
        const req = createBudgetRequest(undefined, 100);

        const first = await encodeAndFormatDocuments(
          req,
          [mockSqlFile('a.sql', 1000)],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );
        const secondFile = mockSqlFile('b.sql', 1000);
        const second = await encodeAndFormatDocuments(
          req,
          [secondFile],
          { provider: Providers.OPENAI },
          mockStrategyFunctions,
        );

        expect((first.documents[0] as { text: string }).text).toHaveLength(100);
        expect(second.documents).toHaveLength(0);
        expect(second.files).toHaveLength(0);
        expect(second.omitted).toEqual([
          {
            file_id: secondFile.file_id,
            filename: 'b.sql',
            type: 'application/sql',
            reason: 'text_limit',
          },
        ]);
      });

      it('bounds the plain-text source of a native Anthropic document', async () => {
        const req = createBudgetRequest(undefined, 50);
        const file = createMockDocFile(1, 'text/plain', 'notes.txt');
        const content = Buffer.from('x'.repeat(500)).toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.ANTHROPIC },
          mockStrategyFunctions,
        );

        expect(result.documents[0]).toMatchObject({
          type: 'document',
          source: { type: 'text', data: 'x'.repeat(50) },
        });
      });
    });

    it('should skip non-Bedrock-document types for Bedrock provider', async () => {
      const req = createMockRequest() as ServerRequest;
      const file = createMockDocFile(1, 'application/zip', 'archive.zip');

      const mockContent = Buffer.from('zip-content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.BEDROCK },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(0);
      expect(result.files).toHaveLength(0);
    });

    describe('generated files on OpenAI Chat Completions vs Responses API', () => {
      it.each([
        ['PNG code output', 'image/png', 'chart.png', FileContext.execute_code_snapshot],
        ['ZIP code output', 'application/zip', 'bundle.zip', FileContext.execute_code_snapshot],
        ['ZIP legacy code output', 'application/zip', 'bundle.zip', FileContext.execute_code],
        ['PNG tool artifact', 'image/png', 'plot.png', FileContext.run_artifact],
        ['ZIP tool artifact', 'application/zip', 'out.zip', FileContext.run_artifact],
        ['generated image', 'image/png', 'render.png', FileContext.image_generation],
      ])(
        'does not send generated %s as a file part to OpenAI Chat Completions',
        async (_label, mimeType, filename, context) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = { ...createMockDocFile(1, mimeType, filename), context };

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI, model: 'gpt-5.4' },
            mockStrategyFunctions,
          );

          expect(result.documents).toHaveLength(0);
          expect(result.files).toHaveLength(0);
          expect(result.omitted).toBeUndefined();
          expect(mockedGetFileStream).not.toHaveBeenCalled();
        },
      );

      it('reports an unreadable upload but not a generated file of the same type', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const zip = 'application/zip';
        const upload = createMockDocFile(1, zip, 'upload.zip');
        const generated = {
          ...createMockDocFile(1, zip, 'output.zip'),
          context: FileContext.execute_code_snapshot,
        };

        const result = await encodeAndFormatDocuments(
          req,
          [upload, generated],
          { provider: Providers.ANTHROPIC, model: 'claude-sonnet-4-5' },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(0);
        expect(result.omitted).toEqual([
          expect.objectContaining({ filename: 'upload.zip', reason: 'unsupported_type' }),
        ]);
      });

      it('skips a generated binary for Gemini behind a gateway even when the endpoint lists it', async () => {
        const zip = 'application/zip';
        const req = {
          body: {},
          config: {
            fileConfig: { endpoints: { [Providers.OPENAI]: { supportedMimeTypes: [zip] } } },
          },
        } as unknown as ServerRequest;
        const file = {
          ...createMockDocFile(1, zip, 'output.zip'),
          context: FileContext.execute_code_snapshot,
        };

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI, endpoint: Providers.OPENAI, model: 'gemini-2.5-flash' },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(0);
        expect(result.omitted).toBeUndefined();
        expect(mockedGetFileStream).not.toHaveBeenCalled();
      });

      it.each([FileContext.execute_code_snapshot, FileContext.run_artifact])(
        'still sends a generated PDF (%s) as a file part to OpenAI Chat Completions',
        async (context) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = { ...createMockFile(1), context };
          const mockContent = Buffer.from('%PDF-1.4 generated').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content: mockContent, metadata: file });
          mockedValidatePdf.mockResolvedValue({ isValid: true });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI, model: 'gpt-5.4' },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            {
              type: 'file',
              file: {
                filename: file.filename,
                file_data: `data:application/pdf;base64,${mockContent}`,
              },
            },
          ]);
          expect(result.files).toHaveLength(1);
        },
      );

      it('sends a generated CSV as a text part rather than a file part on OpenAI Chat Completions', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const file = {
          ...createMockDocFile(1, 'text/csv', 'report.csv'),
          context: FileContext.execute_code_snapshot,
        };
        const mockContent = Buffer.from('a,b\n1,2').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file, content: mockContent, metadata: file });

        const result = await encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.OPENAI, model: 'gpt-5.4' },
          mockStrategyFunctions,
        );

        expect(result.documents).toEqual([
          { type: 'text', text: 'File: "report.csv"\n\na,b\n1,2' },
        ]);
        expect(result.files).toHaveLength(1);
      });

      it.each([
        ['PNG', 'image/png', 'chart.png'],
        ['ZIP', 'application/zip', 'bundle.zip'],
        ['PDF', 'application/pdf', 'report.pdf'],
      ])(
        'leaves OpenAI Responses API behavior unchanged for generated %s',
        async (_label, mimeType, filename) => {
          const req = createMockRequest(30) as ServerRequest;
          const file = {
            ...createMockDocFile(1, mimeType, filename),
            context: FileContext.execute_code_snapshot,
          };
          const mockContent = Buffer.from('generated-bytes').toString('base64');
          mockedGetFileStream.mockResolvedValue({ file, content: mockContent, metadata: file });
          mockedValidatePdf.mockResolvedValue({ isValid: true });

          const result = await encodeAndFormatDocuments(
            req,
            [file],
            { provider: Providers.OPENAI, model: 'gpt-5.4', useResponsesApi: true },
            mockStrategyFunctions,
          );

          expect(result.documents).toEqual([
            {
              type: 'input_file',
              filename,
              file_data: `data:${mimeType};base64,${mockContent}`,
            },
          ]);
          expect(result.files).toHaveLength(1);
        },
      );

      it('skips generated non-PDF binaries in shared history when a recipient uses OpenAI Chat Completions', async () => {
        const req = createMockRequest(30) as ServerRequest;
        const zip = {
          ...createMockDocFile(1, 'application/zip', 'bundle.zip'),
          context: FileContext.run_artifact,
        };
        const pdf = { ...createMockFile(1), context: FileContext.run_artifact };
        const pdfContent = Buffer.from('%PDF-1.4 shared').toString('base64');
        mockedGetFileStream.mockResolvedValue({ file: pdf, content: pdfContent, metadata: pdf });
        mockedValidatePdf.mockResolvedValue({ isValid: true });

        const result = await encodeAndFormatDocuments(
          req,
          [zip, pdf],
          {
            provider: Providers.OPENAI,
            useResponsesApi: true,
            recipients: [{ provider: Providers.OPENAI, model_parameters: { model: 'gpt-5.4' } }],
          },
          mockStrategyFunctions,
        );

        expect(result.documents).toHaveLength(1);
        expect(result.files).toHaveLength(1);
        expect(result.files[0].file_id).toBe(pdf.file_id);
        expect(mockedGetFileStream).toHaveBeenCalledTimes(1);
      });
    });

    it('should throw when generic file exceeds configured size limit', async () => {
      const req = createMockRequest(1, Providers.ANTHROPIC) as ServerRequest;
      const file = createMockDocFile(2, 'text/plain', 'large.txt');

      const largeContent = Buffer.alloc(2 * 1024 * 1024).toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: largeContent,
        metadata: file,
      });

      await expect(
        encodeAndFormatDocuments(
          req,
          [file],
          { provider: Providers.ANTHROPIC },
          mockStrategyFunctions,
        ),
      ).rejects.toThrow('File size');
    });

    it('should not push metadata when provider has no handler', async () => {
      const req = createMockRequest(15) as ServerRequest;
      const file = createMockDocFile(1, 'text/plain', 'test.txt');

      const mockContent = Buffer.from('content').toString('base64');
      mockedGetFileStream.mockResolvedValue({
        file,
        content: mockContent,
        metadata: file,
      });

      const result = await encodeAndFormatDocuments(
        req,
        [file],
        { provider: Providers.AZURE as Providers },
        mockStrategyFunctions,
      );

      expect(result.documents).toHaveLength(0);
      expect(result.files).toHaveLength(0);
    });
  });

  describe('concurrency guard', () => {
    it('bounds parallel getFileStream calls and returns all documents unchanged', async () => {
      const req = createMockRequest(50) as ServerRequest;
      const files = Array.from({ length: 6 }, (_, i) =>
        createMockDocFile(1, 'text/plain', `doc-${i}.txt`),
      );

      let active = 0;
      let peak = 0;
      mockedGetFileStream.mockImplementation(async (_req, file) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return {
          file,
          content: Buffer.from(`content-${file.filename}`).toString('base64'),
          metadata: file,
        };
      });

      const result = await encodeAndFormatDocuments(
        req,
        files,
        { provider: Providers.OPENAI, useResponsesApi: true },
        mockStrategyFunctions,
      );

      expect(peak).toBe(3);
      expect(result.documents).toHaveLength(6);
      expect(result.files).toHaveLength(6);
    });
  });
});

describe('dedupeDocumentNames', () => {
  const bedrock = (name: string): BedrockDocumentBlock => ({
    type: 'file',
    source_type: 'base64',
    mime_type: 'application/pdf',
    data: Buffer.from(name).toString('base64'),
    metadata: { name },
  });
  type Message = { content?: string | PayloadContentPart[] | null };
  const names = (parts: PayloadContentPart[] = []): string[] =>
    parts.flatMap((part) => {
      const name = part.metadata?.name ?? part.document?.name;
      return name != null ? [name] : names(part.media ?? []);
    });
  const contentOf = (message: Message) => (Array.isArray(message.content) ? message.content : []);

  it('renames native Converse documents from imported history alongside base64 ones', () => {
    const native = (name: string): PayloadContentPart => ({ type: 'document', document: { name } });
    const imported = native('notes');
    const messages: Message[] = [
      { content: [imported, native('Notes')] },
      { content: [bedrock('notes')] },
    ];

    dedupeDocumentNames(messages);

    expect(names(contentOf(messages[0]))).toEqual(['notes', 'Notes (2)']);
    expect(names(contentOf(messages[1]))).toEqual(['notes (3)']);
    expect(imported.document?.name).toBe('notes');
  });

  it.each(Object.values(Providers).filter((provider) => provider !== Providers.BEDROCK))(
    'does not inspect replay content for %s',
    (provider) => {
      const content = jest.fn(() => {
        throw new Error('Non-Bedrock content must not be traversed');
      });
      const messages: Message[] = [
        {
          get content() {
            return content();
          },
        },
      ];
      messages.length = CONTENT_TRAVERSAL_MAX_NODES + 1;

      dedupeDocumentNames(messages, [{ provider }]);

      expect(content).not.toHaveBeenCalled();
    },
  );

  it('stops recipient traversal as soon as Bedrock naming is required', () => {
    const descendants = jest.fn(() => {
      throw new Error('Bedrock descendants must not be read');
    });
    const recipients = [
      {
        provider: Providers.BEDROCK,
        get lazySubagentConfigs() {
          return descendants();
        },
      },
    ];
    const messages: Message[] = [{ content: [bedrock('notes'), bedrock('notes')] }];

    dedupeDocumentNames(messages, recipients);

    expect(names(contentOf(messages[0]))).toEqual(['notes', 'notes (2)']);
    expect(descendants).not.toHaveBeenCalled();
  });

  it('renames documents for a Bedrock recipient after a non-Bedrock primary', () => {
    const messages: Message[] = [{ content: [bedrock('notes'), bedrock('notes')] }];
    const recipients = new Map([
      ['primary', { provider: Providers.OPENAI }],
      ['secondary', { provider: Providers.BEDROCK }],
    ]);

    dedupeDocumentNames(messages, recipients.values());

    expect(names(contentOf(messages[0]))).toEqual(['notes', 'notes (2)']);
  });

  it.each(['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const)(
    'includes Bedrock providers in %s without resolving them',
    (route) => {
      const messages: Message[] = [{ content: [bedrock('notes'), bedrock('notes')] }];
      const resolve = jest.fn();
      const child = { provider: Providers.BEDROCK, resolve };
      const recipients = [{ provider: Providers.OPENAI, [route]: [child] }];

      dedupeDocumentNames(messages, recipients);

      expect(names(contentOf(messages[0]))).toEqual(['notes', 'notes (2)']);
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it('handles cyclic metadata without losing distinct snapshots of the same agent', () => {
    const child = { id: 'shared-id', provider: Providers.BEDROCK };
    const root = {
      id: 'shared-id',
      provider: Providers.OPENAI,
      lazySubagentConfigs: [] as Array<{ provider: Providers }>,
    };
    root.lazySubagentConfigs.push(root, child, child);
    const messages: Message[] = [{ content: [bedrock('notes'), bedrock('notes')] }];

    dedupeDocumentNames(messages, [root]);

    expect(names(contentOf(messages[0]))).toEqual(['notes', 'notes (2)']);
  });

  it('leaves a large replay untouched without any Bedrock recipients', () => {
    const content: PayloadContentPart[] = new Array(CONTENT_TRAVERSAL_MAX_NODES);
    const messages: Message[] = [{ content }];
    const recipients = new Map([
      ['primary', { provider: Providers.OPENAI }],
      ['secondary', { provider: Providers.ANTHROPIC }],
    ]);

    const resolve = jest.fn();
    const lazy = {
      provider: Providers.GOOGLE,
      resolve,
      subagentGraphMemberMetadata: [{ provider: Providers.ANTHROPIC }],
      lazySubagentConfigs: [] as Array<{ provider: Providers }>,
    };
    lazy.lazySubagentConfigs.push(lazy);
    const root = { provider: Providers.OPENAI, lazySubagentConfigs: [lazy] };

    dedupeDocumentNames(messages, [...recipients.values(), root]);

    expect(messages[0].content).toBe(content);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('renames repeated Bedrock document names across the payload in order', () => {
    const first = bedrock('Stripe fees');
    const messages: Message[] = [
      { content: [{ type: 'text' }, first, bedrock('invoice')] },
      { content: 'A plain answer' },
      { content: [bedrock('Stripe fees'), bedrock('STRIPE FEES')] },
      { content: [{ type: 'text' }, bedrock('Stripe fees')] },
    ];

    dedupeDocumentNames(messages);

    expect(messages.map((message) => names(contentOf(message)))).toEqual([
      ['Stripe fees', 'invoice'],
      [],
      ['Stripe fees (2)', 'STRIPE FEES (3)'],
      ['Stripe fees (4)'],
    ]);
    /** The first occurrence keeps its own block object and its message keeps its array. */
    expect(contentOf(messages[0])[1]).toBe(first);
  });

  it('includes documents inside replayed steer media', () => {
    const steer: PayloadContentPart = {
      type: 'steer',
      media: [{ type: 'text' }, bedrock('notes')],
    };
    const messages: Message[] = [
      { content: [bedrock('notes')] },
      { content: [{ type: 'text' }, steer] },
    ];

    dedupeDocumentNames(messages);

    expect(names(contentOf(messages[1]))).toEqual(['notes (2)']);
    expect(names(steer.media)).toEqual(['notes']);
  });

  it('does not mutate the renamed source blocks or arrays', () => {
    const repeated = bedrock('report');
    const secondContent: PayloadContentPart[] = [repeated];
    const messages: Message[] = [{ content: [bedrock('report')] }, { content: secondContent }];

    dedupeDocumentNames(messages);

    expect(repeated.metadata.name).toBe('report');
    expect(secondContent[0]).toBe(repeated);
    expect(names(contentOf(messages[1]))).toEqual(['report (2)']);
  });

  it('skips past a name a later upload already uses and keeps names within the limit', () => {
    const long = 'a'.repeat(199) + ' ';
    const messages: Message[] = [
      { content: [bedrock('notes'), bedrock('notes (2)')] },
      { content: [bedrock('notes'), bedrock(long), bedrock(long)] },
    ];

    dedupeDocumentNames(messages);

    const second = names(contentOf(messages[1]));
    expect(names(contentOf(messages[0]))).toEqual(['notes', 'notes (2)']);
    expect(second[0]).toBe('notes (3)');
    expect(second[2]).toBe(`${'a'.repeat(196)} (2)`);
    expect(second[2].length).toBeLessThanOrEqual(200);
  });

  it.each([1000, 2000])('bounds collision lookups for %i shared-prefix documents', (count) => {
    const content = Array.from({ length: count / 2 }, (_, index) => {
      const name = 'a'.repeat(196) + index.toString(36).padStart(4, '0');
      return [bedrock(name), bedrock(name)];
    }).flat();
    const messages: Message[] = [{ content }];
    const has = jest.spyOn(Set.prototype, 'has');

    dedupeDocumentNames(messages);

    const lookups = has.mock.calls.length;
    has.mockRestore();
    const result = names(contentOf(messages[0]));
    expect(lookups).toBeLessThan(count * 6);
    expect(new Set(result.map((name) => name.toLowerCase())).size).toBe(count);
    expect(result.every((name) => name.length <= 200)).toBe(true);
    expect(names(content)).toEqual(content.map((part) => part.metadata.name));
  });

  it('shares progress after suffix digit widths change and skips occupied suffixes', () => {
    const prefix = 'A'.repeat(196);
    const occupied = Array.from({ length: 1000 }, (_, index) => {
      const suffix = ` (${index + 2})`;
      return bedrock(prefix.slice(0, 200 - suffix.length) + suffix);
    });
    const originals = [prefix + '0000', prefix.toLowerCase() + '0001', prefix + '    '];
    const content = [...occupied, ...originals.flatMap((name) => [bedrock(name), bedrock(name)])];
    const messages: Message[] = [{ content }];

    dedupeDocumentNames(messages);

    const result = names(contentOf(messages[0]));
    expect(result.slice(-6)).toEqual([
      originals[0],
      `${prefix.slice(0, 193)} (1002)`,
      originals[1],
      `${prefix.toLowerCase().slice(0, 193)} (1003)`,
      originals[2],
      `${prefix.slice(0, 193)} (1004)`,
    ]);
    expect(new Set(result.map((name) => name.toLowerCase())).size).toBe(content.length);
  });

  it('bounds imported names before case folding and resolves truncation collisions', () => {
    const prefix = 'a'.repeat(200);
    const messages: Message[] = [
      { content: [bedrock(prefix + 'x'.repeat(100000)), bedrock(prefix)] },
    ];

    dedupeDocumentNames(messages);

    expect(names(contentOf(messages[0]))).toEqual([prefix, `${prefix.slice(0, 196)} (2)`]);
  });

  it('rejects oversized replay arrays before copying or naming their parts', () => {
    const content = [bedrock('notes'), bedrock('notes')];
    content.length = CONTENT_TRAVERSAL_MAX_NODES;
    const messages: Message[] = [{ content }];

    expect(() => dedupeDocumentNames(messages)).toThrow(ContentTraversalLimitError);
    expect(() =>
      dedupeDocumentNames(messages, [
        { provider: Providers.OPENAI },
        { provider: Providers.BEDROCK },
      ]),
    ).toThrow(ContentTraversalLimitError);
    expect(messages[0].content).toBe(content);
    expect(content[1].metadata.name).toBe('notes');
  });

  it('allows long histories while keeping document names unique across messages', () => {
    const content: PayloadContentPart[] = [{ type: 'text' }, bedrock('notes')];
    const messages: Message[] = Array.from({ length: CONTENT_TRAVERSAL_MAX_NODES + 1 }, () => ({
      content,
    }));

    dedupeDocumentNames(messages, [{ provider: Providers.BEDROCK }]);

    expect(names(contentOf(messages[0]))).toEqual(['notes']);
    expect(names(contentOf(messages[messages.length - 1]))).toEqual([`notes (${messages.length})`]);
    expect(new Set(messages.flatMap((message) => names(contentOf(message)))).size).toBe(
      messages.length,
    );
    expect(names(content)).toEqual(['notes']);
  });

  it('resets the part budget for each message, including nested steer media', () => {
    const media: PayloadContentPart[] = new Array(CONTENT_TRAVERSAL_MAX_NODES - 2).fill({
      type: 'text',
    });
    const messages: Message[] = [
      { content: [{ type: 'steer', media }] },
      { content: [bedrock('x'), bedrock('x')] },
    ];

    dedupeDocumentNames(messages);

    expect(names(contentOf(messages[1]))).toEqual(['x', 'x (2)']);
  });

  it('shares a message budget across its top-level parts and nested steer media', () => {
    const media: PayloadContentPart[] = new Array(CONTENT_TRAVERSAL_MAX_NODES - 2);
    const content = [{ type: 'steer', media }, bedrock('x')];
    const messages: Message[] = [{ content }];

    expect(() => dedupeDocumentNames(messages)).toThrow(ContentTraversalLimitError);
    expect(messages[0].content).toBe(content);
  });

  it('accepts a message exactly at the node budget and rejects sparse histories', () => {
    const messages: Message[] = [{ content: new Array(CONTENT_TRAVERSAL_MAX_NODES - 1) }];

    expect(() => dedupeDocumentNames(messages)).not.toThrow();
    expect(() => dedupeDocumentNames(new Array(CONTENT_TRAVERSAL_MAX_NODES + 1))).toThrow(
      ContentTraversalLimitError,
    );
  });

  it('bounds recursive media and cycles without overflowing the stack', () => {
    const root: PayloadContentPart = { type: 'steer', media: [] };
    let part = root;
    for (let depth = 0; depth < CONTENT_TRAVERSAL_MAX_DEPTH; depth++) {
      const child: PayloadContentPart = { type: 'steer', media: [] };
      part.media = [child];
      part = child;
    }
    const messages: Message[] = [{ content: [root] }];

    expect(() => dedupeDocumentNames(messages)).toThrow(ContentTraversalLimitError);
    root.media = [root];
    expect(() => dedupeDocumentNames(messages)).toThrow(ContentTraversalLimitError);
  });

  it('leaves blocks without a Bedrock document name alone', () => {
    const anthropic = {
      type: 'document',
      title: 'report.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: 'x' },
    } as PayloadContentPart;
    const content = [anthropic, { ...anthropic }];
    const messages: Message[] = [{ content }];

    dedupeDocumentNames(messages);

    expect(messages[0].content).toBe(content);
  });
});

describe('encodeAndFormatDocuments - files missing from storage', () => {
  const pdf = (file_id: string, filename: string): IMongoFile =>
    ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      file_id,
      filename,
      type: 'application/pdf',
      bytes: 1024,
      object: 'file',
      usage: 0,
      source: 's3',
      filepath: `/uploads/${filename}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }) as unknown as IMongoFile;
  const missing = pdf('missing-1', 'expired.pdf');
  const present = pdf('present-1', 'kept.pdf');
  const req = { config: {} } as unknown as ServerRequest;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedValidatePdf.mockResolvedValue({ isValid: true });
    mockedGetFileStream.mockImplementation(async (_req, file) => {
      if (file.file_id === missing.file_id) {
        throw new AttachmentObjectNotFoundError(file.file_id);
      }
      return {
        file,
        content: Buffer.from('%PDF-1.4').toString('base64'),
        metadata: {
          file_id: file.file_id,
          filepath: file.filepath,
          filename: file.filename,
          type: file.type,
        },
      };
    });
  });

  it('fails the request when the caller did not opt into skipping', async () => {
    await expect(
      encodeAndFormatDocuments(
        req,
        [missing, present],
        { provider: Providers.ANTHROPIC },
        jest.fn(),
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_OBJECT_NOT_FOUND', fileId: missing.file_id });
  });

  it('reports the missing file and still encodes the rest', async () => {
    const onMissingFile = jest.fn();
    const result = await encodeAndFormatDocuments(
      req,
      [missing, present],
      { provider: Providers.ANTHROPIC, onMissingFile },
      jest.fn(),
    );

    expect(onMissingFile).toHaveBeenCalledTimes(1);
    expect(onMissingFile).toHaveBeenCalledWith(missing);
    expect(result.documents).toHaveLength(1);
    expect(result.files.map((file) => file.file_id)).toEqual([present.file_id]);
  });

  it('still drops other storage failures without reporting them as missing', async () => {
    mockedGetFileStream.mockRejectedValue(new Error('access denied'));
    const onMissingFile = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await encodeAndFormatDocuments(
      req,
      [present],
      { provider: Providers.ANTHROPIC, onMissingFile },
      jest.fn(),
    );
    expect(onMissingFile).not.toHaveBeenCalled();
    expect(result.documents).toEqual([]);
  });
});

describe('encodeAndFormatDocuments - agents sharing a history', () => {
  const file = (filename: string, type: string): IMongoFile =>
    ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      file_id: `file-${filename}`,
      filename,
      type,
      bytes: 1024,
      object: 'file',
      usage: 0,
      source: 'local',
      filepath: `/uploads/${filename}`,
    }) as unknown as IMongoFile;
  const req = { config: {} } as unknown as ServerRequest;
  const pdfData = Buffer.from('%PDF-1.4').toString('base64');
  const csv = 'a,b\n1,2';
  const pdf = file('Q3 report (final).pdf', 'application/pdf');
  const claude = { provider: Providers.ANTHROPIC, model_parameters: { model: 'claude-opus-4-1' } };
  const responses = { provider: Providers.OPENAI, model_parameters: { useResponsesApi: true } };
  const bedrock = { provider: Providers.BEDROCK, model_parameters: { model: 'amazon.nova-pro' } };
  const sharedPdf = {
    type: 'file',
    source_type: 'base64',
    mime_type: 'application/pdf',
    data: pdfData,
    metadata: {
      name: 'Q3 report (final)_pdf',
      filename: 'Q3 report (final).pdf',
      context: 'File: "Q3 report (final).pdf"',
      citations: { enabled: true },
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedValidatePdf.mockResolvedValue({ isValid: true });
    mockedValidateBedrockDocument.mockResolvedValue({ isValid: true });
    mockedGetFileStream.mockImplementation(async (_req, attachment) => ({
      file: attachment,
      content:
        attachment.type === 'application/pdf' ? pdfData : Buffer.from(csv).toString('base64'),
      metadata: attachment,
    }));
  });

  it.each([
    [
      'Claude agents',
      { provider: Providers.ANTHROPIC, recipients: [claude] },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfData },
      },
    ],
    [
      'Chat Completions agents',
      { provider: Providers.OPENAI, recipients: [{ provider: Providers.XAI }] },
      { type: 'file', file: { filename: pdf.filename, file_data: expect.any(String) } },
    ],
    [
      'Responses API agents',
      { provider: Providers.OPENAI, useResponsesApi: true, recipients: [responses] },
      { type: 'input_file', filename: pdf.filename },
    ],
    [
      'Gemini agents',
      { provider: Providers.GOOGLE, recipients: [{ provider: Providers.VERTEXAI }] },
      { type: 'media', mimeType: 'application/pdf', data: pdfData },
    ],
    [
      'Bedrock agents',
      { provider: Providers.BEDROCK, recipients: [bedrock] },
      { type: 'file', metadata: { name: 'Q3 report (final)_pdf' } },
    ],
  ])('keeps the native block when only %s read the history', async (_name, params, block) => {
    const result = await encodeAndFormatDocuments(req, [pdf], params, jest.fn());

    expect(result.documents).toEqual([expect.objectContaining(block)]);
    expect(result.documents[0]).not.toHaveProperty('metadata.filename');
  });

  it('builds a block every agent can read when an agent uses another API', async () => {
    const result = await encodeAndFormatDocuments(
      req,
      [pdf, file('data.csv', 'text/csv')],
      { provider: Providers.OPENAI, recipients: [responses] },
      jest.fn(),
    );

    expect(result.documents).toEqual([
      sharedPdf,
      { type: 'text', text: `File: "data.csv"\n\n${csv}` },
    ]);
    expect(result.files).toHaveLength(2);
  });

  it('treats Claude behind an OpenAI-compatible gateway as its own document format', async () => {
    const result = await encodeAndFormatDocuments(
      req,
      [file('data.csv', 'text/csv')],
      {
        provider: Providers.OPENAI,
        model: 'gpt-4.1',
        recipients: [{ provider: Providers.OPENROUTER, model_parameters: { model: 'claude-4' } }],
      },
      jest.fn(),
    );

    expect(result.documents).toEqual([{ type: 'text', text: `File: "data.csv"\n\n${csv}` }]);
  });

  it('leaves out a binary type a Bedrock agent cannot read and keeps the ones it can', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const docx = file(
      'brief.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const pptx = file(
      'deck.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );

    const result = await encodeAndFormatDocuments(
      req,
      [pptx, docx, pdf],
      { provider: Providers.OPENAI, recipients: [bedrock] },
      jest.fn(),
    );

    expect(result.documents).toEqual([
      expect.objectContaining({
        mime_type: docx.type,
        metadata: expect.objectContaining({ name: 'brief_docx' }),
      }),
      sharedPdf,
    ]);
    expect(result.files.map(({ filename }) => filename)).toEqual([docx.filename, pdf.filename]);
    expect(mockedGetFileStream).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"deck.pptx"'));
  });

  it("fails the turn with a reader's reason when a PDF exceeds that reader's limits", async () => {
    mockedValidatePdf.mockImplementation(async (_buffer, _size, provider) =>
      provider === Providers.ANTHROPIC
        ? { isValid: false, error: "PDF exceeds Anthropic's 100-page limit" }
        : { isValid: true },
    );

    await expect(
      encodeAndFormatDocuments(
        req,
        [pdf],
        { provider: Providers.OPENAI, recipients: [responses, claude] },
        jest.fn(),
      ),
    ).rejects.toThrow("PDF validation failed: PDF exceeds Anthropic's 100-page limit");
    expect(mockedValidatePdf.mock.calls.map((call) => call.slice(2))).toEqual([
      [Providers.OPENAI, undefined, undefined, undefined, { vertex: false }],
      [Providers.ANTHROPIC, undefined, 'claude-opus-4-1', undefined, { vertex: false }],
    ]);
  });

  it("checks a Bedrock reader's document limit for the binary types it reads", async () => {
    const docx = file(
      'brief.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    mockedValidateBedrockDocument.mockResolvedValue({ isValid: false, error: 'over 4.5MB' });

    await expect(
      encodeAndFormatDocuments(
        req,
        [docx],
        { provider: Providers.OPENAI, recipients: [bedrock] },
        jest.fn(),
      ),
    ).rejects.toThrow('Document validation failed: over 4.5MB');
    expect(mockedValidateBedrockDocument).toHaveBeenCalledWith(
      Buffer.from(csv).length,
      docx.type,
      undefined,
      undefined,
      'amazon.nova-pro',
    );
  });

  it("checks a reader on the primary agent's own format whose model has a stricter limit", async () => {
    const llama = 'meta.llama3-70b-instruct-v1:0';
    mockedValidatePdf.mockImplementation(async (_buffer, _size, _provider, _limit, model) =>
      model === llama ? { isValid: false, error: 'over 4.5MB' } : { isValid: true },
    );

    await expect(
      encodeAndFormatDocuments(
        req,
        [pdf],
        {
          provider: Providers.BEDROCK,
          model: 'anthropic.claude-sonnet-4-20250514-v1:0',
          recipients: [{ provider: Providers.BEDROCK, model_parameters: { model: llama } }],
        },
        jest.fn(),
      ),
    ).rejects.toThrow('PDF validation failed: over 4.5MB');
  });

  it("applies a reader's configured size limit to every document type", async () => {
    mockedGetConfiguredFileSizeLimit.mockImplementation((_req, params) =>
      params.endpoint === 'small-gateway' ? 4 : undefined,
    );
    const docx = file(
      'brief.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );

    await expect(
      encodeAndFormatDocuments(
        req,
        [docx],
        {
          provider: Providers.OPENAI,
          recipients: [{ provider: Providers.OPENAI, endpoint: 'small-gateway' }],
        },
        jest.fn(),
      ),
    ).rejects.toThrow('File size (~0.0MB) exceeds the configured limit for openAI');
  });

  it("refuses a file over a Bedrock reader's limit from its recorded size, without reading it", async () => {
    const large = { ...pdf, bytes: 8 * 1024 * 1024 } as IMongoFile;
    const llama = { provider: Providers.BEDROCK, model_parameters: { model: 'meta.llama3-70b' } };

    await expect(
      encodeAndFormatDocuments(
        req,
        [large],
        { provider: Providers.OPENAI, recipients: [llama] },
        jest.fn(),
      ),
    ).rejects.toBeInstanceOf(AttachmentSizeError);
    expect(mockedGetFileStream).not.toHaveBeenCalled();
  });

  it("does not repeat the primary agent's checks for a reader that shares them", async () => {
    await encodeAndFormatDocuments(
      req,
      [pdf],
      { provider: Providers.ANTHROPIC, model: 'claude-sonnet-4-5', recipients: [claude] },
      jest.fn(),
    );

    expect(mockedValidatePdf).toHaveBeenCalledTimes(1);
  });

  it("checks an Anthropic reader whose model has a different page limit than the primary's", async () => {
    const haiku = 'claude-haiku-4-5';
    mockedValidatePdf.mockImplementation(async (_buffer, _size, _provider, _limit, model) =>
      model === haiku ? { isValid: false, error: 'over 100 pages' } : { isValid: true },
    );

    await expect(
      encodeAndFormatDocuments(
        req,
        [pdf],
        {
          provider: Providers.ANTHROPIC,
          model: 'claude-opus-5-5',
          recipients: [{ provider: Providers.ANTHROPIC, model_parameters: { model: haiku } }],
        },
        jest.fn(),
      ),
    ).rejects.toThrow('PDF validation failed: over 100 pages');
  });

  it('does not count subagents, which never read the history, or agents without a provider', async () => {
    const result = await encodeAndFormatDocuments(
      req,
      [pdf],
      {
        provider: Providers.ANTHROPIC,
        recipients: [
          { ...claude, subagentAgentConfigs: [{ provider: Providers.OPENAI }] },
          { model_parameters: { useResponsesApi: true } },
        ],
      },
      jest.fn(),
    );

    expect(result.documents).toEqual([expect.objectContaining({ type: 'document' })]);
  });
});
