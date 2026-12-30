import { EToolResources, mergeFileConfig } from 'librechat-data-provider';
import {
  validateUploadedFile,
  assertImageUploadAllowed,
  assertTextUploadSupported,
  assertAgentUploadCapability,
  assertAgentUploadDestination,
  assertLegacyAgentToolResource,
} from './validate';
import { resolveUploadErrorMessage, resolveUploadErrorStatus } from '~/utils/files';
import { UploadRefusalError } from './errors';

const VALID_UUID = '00000000-0000-4000-8000-000000000000';

function catchError(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('upload validation and refusal contracts', () => {
  const fileConfig = mergeFileConfig({
    endpoints: {
      default: {
        fileSizeLimit: 1,
        supportedMimeTypes: ['^image/png$', '^text/plain$'],
      },
      disabledProvider: {
        disabled: true,
      },
    },
  });

  it('throws 400 UploadRefusalError with localizable user messages for malformed upload metadata and empty files', () => {
    const missingId = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'openAI' },
        fileConfig,
      }),
    );
    expect(missingId).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(missingId)).toBe(400);
    expect(resolveUploadErrorMessage(missingId as Error, undefined, false)).toBe(
      'com_error_files_upload',
    );

    const invalidId = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: 'not-a-uuid' },
        fileConfig,
      }),
    );
    expect(invalidId).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(invalidId)).toBe(400);
    expect(resolveUploadErrorMessage(invalidId as Error, undefined, false)).toBe(
      'com_error_files_upload',
    );

    const emptyFile = catchError(() =>
      validateUploadedFile({
        file: { size: 0, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    );
    expect(emptyFile).toBeInstanceOf(UploadRefusalError);
    expect(resolveUploadErrorStatus(emptyFile)).toBe(400);
    expect(resolveUploadErrorMessage(emptyFile as Error, undefined, false)).toBe(
      'com_error_files_empty',
    );
  });

  it('returns stable translation keys independently of redaction for disabled endpoints (403), size limits (413), MIME allowlists (415), and image dimensions (400)', () => {
    const disabled = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'agents', endpointType: 'agents', file_id: VALID_UUID },
        endpointOverride: 'disabledProvider',
        fileConfig,
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(disabled)).toBe(403);
    expect(resolveUploadErrorMessage(disabled, undefined, false)).toBe(
      'com_ui_attach_error_disabled',
    );
    expect(resolveUploadErrorMessage(disabled, undefined, true)).toBe(
      'com_ui_attach_error_disabled',
    );

    const oversized = catchError(() =>
      validateUploadedFile({
        file: { size: 2 * 1024 * 1024, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(oversized)).toBe(413);
    expect(resolveUploadErrorMessage(oversized, undefined, false)).toBe(
      'com_error_files_server_size_limit',
    );
    expect(resolveUploadErrorMessage(oversized, undefined, true)).toBe(
      'com_error_files_server_size_limit',
    );

    const unsupported = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/svg+xml' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(unsupported)).toBe(415);
    expect(resolveUploadErrorMessage(unsupported, undefined, false)).toBe(
      'com_error_files_unsupported',
    );

    const missingWidth = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/png' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        image: true,
        fileConfig,
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(missingWidth)).toBe(400);
    expect(resolveUploadErrorMessage(missingWidth, undefined, false)).toBe(
      'com_error_files_validation',
    );
  });

  it('allows avatar uploads without file_id or endpoint and bypasses endpoint disabled flags', () => {
    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/png' },
        body: {},
        image: true,
        isAvatar: true,
        fileConfig,
      }),
    ).not.toThrow();

    const customConfig = {
      ...fileConfig,
      endpoints: {
        ...fileConfig.endpoints,
        disabledWithMime: {
          ...fileConfig.endpoints.default,
          disabled: true,
        },
      },
    };
    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/png' },
        body: { endpoint: 'disabledWithMime' },
        image: true,
        isAvatar: true,
        fileConfig: customConfig,
      }),
    ).not.toThrow();
  });

  it('enforces agent destination, capability, text-parsing, and image delivery refusals in TypeScript', () => {
    const legacyErr = catchError(() =>
      assertLegacyAgentToolResource({
        agentId: 'agent_1',
        toolResource: undefined,
        messageAttachment: false,
        legacyUploadUX: true,
      }),
    );
    expect(resolveUploadErrorStatus(legacyErr)).toBe(400);

    const contextDisabled = catchError(() =>
      assertAgentUploadDestination({
        destination: { rejection: 'context-disabled' },
        mimeType: 'application/pdf',
        messageAttachment: false,
        agentId: 'agent_1',
      }),
    );
    expect(resolveUploadErrorStatus(contextDisabled)).toBe(403);
    expect(resolveUploadErrorMessage(contextDisabled as Error, undefined, true)).toBe(
      'The context capability is disabled for Agents',
    );

    const badResource = catchError(() =>
      assertAgentUploadDestination({
        destination: { toolResource: EToolResources.file_search },
        mimeType: 'image/png',
        messageAttachment: true,
      }),
    );
    expect(resolveUploadErrorStatus(badResource)).toBe(415);

    const ocrDisabled = catchError(() => assertAgentUploadCapability(false, 'ocr'));
    expect(resolveUploadErrorStatus(ocrDisabled)).toBe(403);
    expect((ocrDisabled as Error).message).toBe('OCR capability is not enabled for Agents');

    const unsupportedText = catchError(() => assertTextUploadSupported(false, 'text/plain'));
    expect(resolveUploadErrorStatus(unsupportedText)).toBe(415);
    expect(resolveUploadErrorMessage(unsupportedText as Error, undefined, false)).toBe(
      'com_error_files_unsupported',
    );

    const disallowedImage = catchError(() =>
      assertImageUploadAllowed({
        deliveryPath: 'none',
        effectiveToolResource: null,
        endpoint: 'openAI',
        mimeType: 'image/png',
      }),
    );
    expect(resolveUploadErrorStatus(disallowedImage)).toBe(415);
  });
});
