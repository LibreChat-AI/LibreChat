import { EToolResources, mergeFileConfig } from 'librechat-data-provider';
import {
  validateUploadedFile,
  assertImageUploadAllowed,
  assertTextUploadSupported,
  assertAgentUploadCapability,
  assertAgentUploadDestination,
  assertLegacyAgentToolResource,
} from './validate';
import {
  resolveUploadErrorMessage,
  resolveUploadErrorParams,
  resolveUploadErrorStatus,
} from '~/utils/files';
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
      'com_error_files_endpoint_size_limit',
    );
    expect(resolveUploadErrorMessage(oversized, undefined, true)).toBe(
      'com_error_files_endpoint_size_limit',
    );
    expect(resolveUploadErrorParams(oversized)).toEqual({ 0: 1 });

    const oversizedAvatar = catchError(() =>
      validateUploadedFile({
        file: { size: 3 * 1024 * 1024, mimetype: 'image/png' },
        body: {},
        image: true,
        isAvatar: true,
        fileConfig: mergeFileConfig({ avatarSizeLimit: 2 }),
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(oversizedAvatar)).toBe(413);
    expect(resolveUploadErrorMessage(oversizedAvatar, undefined, false)).toBe(
      'com_error_files_avatar_size_limit',
    );
    expect(resolveUploadErrorMessage(oversizedAvatar, undefined, true)).toBe(
      'com_error_files_avatar_size_limit',
    );
    expect(resolveUploadErrorParams(oversizedAvatar)).toEqual({ 0: 2 });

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

  it('treats fileSizeLimit 0 as no admin per-file cap while keeping disabled endpoints turned off', () => {
    const unlimitedConfig = mergeFileConfig({
      endpoints: {
        openAI: { fileSizeLimit: 0, supportedMimeTypes: ['^text/plain$'] },
        anthropic: { disabled: true },
      },
    });

    expect(() =>
      validateUploadedFile({
        file: { size: 10 * 1024 * 1024, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig: unlimitedConfig,
      }),
    ).not.toThrow();

    const disabled = catchError(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'anthropic', file_id: VALID_UUID },
        fileConfig: unlimitedConfig,
      }),
    ) as UploadRefusalError;
    expect(resolveUploadErrorStatus(disabled)).toBe(403);
    expect(resolveUploadErrorMessage(disabled, undefined, false)).toBe(
      'com_ui_attach_error_disabled',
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

  it('enforces agent destination, capability, text-parsing, and image delivery refusals with stable translation keys', () => {
    const legacyErr = catchError(() =>
      assertLegacyAgentToolResource({
        agentId: 'agent_1',
        toolResource: undefined,
        messageAttachment: false,
        legacyUploadUX: true,
      }),
    );
    expect(resolveUploadErrorStatus(legacyErr)).toBe(400);
    expect(resolveUploadErrorMessage(legacyErr as Error, undefined, false)).toBe(
      'com_error_files_upload',
    );

    const contextDisabled = catchError(() =>
      assertAgentUploadDestination({
        destination: { rejection: 'context-disabled' },
        mimeType: 'application/pdf',
        messageAttachment: false,
        agentId: 'agent_1',
      }),
    );
    expect(resolveUploadErrorStatus(contextDisabled)).toBe(403);
    expect(resolveUploadErrorMessage(contextDisabled as Error, undefined, false)).toBe(
      'com_error_files_context_disabled',
    );
    expect(resolveUploadErrorMessage(contextDisabled as Error, undefined, true)).toBe(
      'com_error_files_context_disabled',
    );

    const noAgentResource = catchError(() =>
      assertAgentUploadDestination({
        destination: { rejection: 'no-agent-resource' },
        mimeType: 'image/png',
        messageAttachment: false,
        agentId: 'agent_1',
      }),
    );
    expect(resolveUploadErrorStatus(noAgentResource)).toBe(415);
    expect(resolveUploadErrorMessage(noAgentResource as Error, undefined, false)).toBe(
      'com_error_files_no_agent_resource',
    );

    const badResource = catchError(() =>
      assertAgentUploadDestination({
        destination: { toolResource: EToolResources.file_search },
        mimeType: 'image/png',
        messageAttachment: true,
      }),
    );
    expect(resolveUploadErrorStatus(badResource)).toBe(415);
    expect(resolveUploadErrorMessage(badResource as Error, undefined, false)).toBe(
      'com_error_files_unsupported',
    );

    const ocrDisabled = catchError(() => assertAgentUploadCapability(false, 'ocr'));
    expect(resolveUploadErrorStatus(ocrDisabled)).toBe(403);
    expect((ocrDisabled as Error).message).toBe('OCR capability is not enabled for Agents');
    expect(resolveUploadErrorMessage(ocrDisabled as Error, undefined, false)).toBe(
      'com_error_files_ocr_disabled',
    );
    expect(resolveUploadErrorMessage(ocrDisabled as Error, undefined, true)).toBe(
      'com_error_files_ocr_disabled',
    );

    const codeDisabled = catchError(() => assertAgentUploadCapability(false, 'execute_code'));
    expect(resolveUploadErrorMessage(codeDisabled as Error, undefined, false)).toBe(
      'com_error_files_code_disabled',
    );

    const searchDisabled = catchError(() => assertAgentUploadCapability(false, 'file_search'));
    expect(resolveUploadErrorMessage(searchDisabled as Error, undefined, false)).toBe(
      'com_error_files_file_search_disabled',
    );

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
    expect(resolveUploadErrorMessage(disallowedImage as Error, undefined, false)).toBe(
      'com_error_files_no_consumer',
    );
  });
});
