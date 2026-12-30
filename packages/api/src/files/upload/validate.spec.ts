import { mergeFileConfig } from 'librechat-data-provider';
import { validateUploadedFile } from './validate';
import { UploadRefusalError } from './errors';

const VALID_UUID = '00000000-0000-4000-8000-000000000000';

describe('validateUploadedFile', () => {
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

  it('throws 400 UploadRefusalError for missing or malformed file_id and empty files', () => {
    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'openAI' },
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        name: 'UploadRefusalError',
        userErrorStatusCode: 400,
        message: 'No file_id provided',
      }),
    );

    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: 'not-a-uuid' },
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        name: 'UploadRefusalError',
        userErrorStatusCode: 400,
        message: 'Invalid file_id provided',
      }),
    );

    expect(() =>
      validateUploadedFile({
        file: { size: 0, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        name: 'UploadRefusalError',
        userErrorStatusCode: 400,
        message: 'com_error_files_empty',
      }),
    );
  });

  it('enforces disabled endpoints (403), size limits (413), MIME allowlists (415), and image dimensions (400)', () => {
    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'text/plain' },
        body: { endpoint: 'agents', endpointType: 'agents', file_id: VALID_UUID },
        endpointOverride: 'disabledProvider',
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        userErrorStatusCode: 403,
        redactedMessage: 'com_ui_attach_error_disabled',
      }),
    );

    expect(() =>
      validateUploadedFile({
        file: { size: 2 * 1024 * 1024, mimetype: 'text/plain' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        userErrorStatusCode: 413,
        redactedMessage: 'com_error_files_server_size_limit',
      }),
    );

    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/svg+xml' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        fileConfig,
      }),
    ).toThrow(
      expect.objectContaining({
        userErrorStatusCode: 415,
        message: 'com_error_files_unsupported',
      }),
    );

    expect(() =>
      validateUploadedFile({
        file: { size: 10, mimetype: 'image/png' },
        body: { endpoint: 'openAI', file_id: VALID_UUID },
        image: true,
        fileConfig,
      }),
    ).toThrow(UploadRefusalError);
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
});
