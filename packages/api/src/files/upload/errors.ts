/** A direct audio attachment must be representable before the upload is persisted. */
export class UnsupportedProviderAudioError extends Error {
  readonly userErrorStatusCode = 415;

  constructor() {
    super('com_error_files_provider_audio_format');
    this.name = 'UnsupportedProviderAudioError';
  }
}

/** Expected admission pressure, not a malformed document or an internal failure. */
export class SpreadsheetBusyError extends Error {
  readonly code = 'SPREADSHEET_BUSY';
  readonly userErrorStatusCode = 503;

  constructor() {
    super('Spreadsheet processing is busy; retry later.');
    this.name = 'SpreadsheetBusyError';
  }
}

/** Uploaded text file cannot be decoded cleanly as supported plain text. */
export class UnsupportedTextEncodingError extends Error {
  readonly code = 'UNSUPPORTED_TEXT_ENCODING';
  readonly userErrorStatusCode = 400;

  constructor(reason?: string) {
    super(
      reason
        ? `Unable to extract text from file: ${reason}`
        : 'Unable to extract text from file: unsupported or unreadable text encoding.',
    );
    this.name = 'UnsupportedTextEncodingError';
    Object.setPrototypeOf(this, UnsupportedTextEncodingError.prototype);
  }
}
