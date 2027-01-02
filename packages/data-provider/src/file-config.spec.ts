import type { MimeUploadCapability } from './file-config';
import type { ResponsesApiRouting } from './types';
import type { FileConfig } from './types/files';
import {
  fileConfig as baseFileConfig,
  fileConfigSchema,
  resolveEffectiveUseResponsesApi,
  prefersResponsesApiByModel,
  isAnthropicTextDocumentType,
  isBedrockDocumentOrTextType,
  getConfiguredMimeAccept,
  getDocumentFileExtension,
  bedrockDocumentMimeTypes,
  codeInterpreterMimeTypes,
  isAnthropicDocumentType,
  isPermissiveMimeConfig,
  isExplicitMimeConfig,
  convertStringsToRegex,
  setFileConfigRegexCompiler,
  documentParserMimeTypes,
  getEndpointFileConfig,
  applicationMimeTypes,
  defaultOCRMimeTypes,
  supportedMimeTypes,
  retrievalMimeTypes,
  mergeFileConfig,
  bedrockMimeTypes,
  bedrockAccept,
  inferMimeType,
  textMimeTypes,
  defaultTextMimeTypes,
} from './file-config';
import { canToolResourceConsume, resolveDefaultLLMDeliveryPath } from './resolve-llm-delivery-path';
import { EToolResources } from './types/tools';
import { EModelEndpoint } from './schemas';

describe('opt-in document containers', () => {
  it.each([
    ['.zfo', 'application/vnd.software602.filler.form-xml-zip'],
    ['.asice', 'application/vnd.etsi.asic-e+zip'],
    ['.asics', 'application/vnd.etsi.asic-s+zip'],
  ])('recognizes %s but only allows it when configured', (ext, mimeType) => {
    expect(inferMimeType(`document${ext}`, '')).toBe(mimeType);
    expect(inferMimeType(`document${ext.toUpperCase()}`, 'application/octet-stream')).toBe(
      mimeType,
    );
    expect(getDocumentFileExtension(mimeType)).toBe(ext);
    expect(baseFileConfig.checkType(mimeType)).toBe(false);

    const escaped = mimeType.replace(/[.+]/g, '\\$&');
    const optedIn = convertStringsToRegex([`^${escaped}$`]);
    expect(baseFileConfig.checkType(mimeType, optedIn)).toBe(true);
    const accept = getConfiguredMimeAccept(optedIn, { categories: ['document'] });
    expect(new Set(accept?.split(','))).toEqual(new Set([ext, mimeType]));
  });
});

describe('inferMimeType', () => {
  it('should normalize text/x-python-script to text/x-python', () => {
    expect(inferMimeType('test.py', 'text/x-python-script')).toBe('text/x-python');
  });

  it('should normalize text/x-markdown to text/markdown', () => {
    expect(inferMimeType('test.md', 'text/x-markdown')).toBe('text/markdown');
  });

  it('should normalize application/x-zip-compressed to application/zip', () => {
    expect(inferMimeType('archive.zip', 'application/x-zip-compressed')).toBe('application/zip');
  });

  it('should normalize application/x-shellscript to application/x-sh', () => {
    expect(inferMimeType('test.sh', 'application/x-shellscript')).toBe('application/x-sh');
  });

  it('should normalize text/x-shellscript to application/x-sh', () => {
    expect(inferMimeType('test.sh', 'text/x-shellscript')).toBe('application/x-sh');
  });

  it('should return a type that matches textMimeTypes after normalization', () => {
    const normalized = inferMimeType('test.py', 'text/x-python-script');
    expect(textMimeTypes.test(normalized)).toBe(true);
  });

  it('should pass through standard browser types unchanged', () => {
    expect(inferMimeType('test.py', 'text/x-python')).toBe('text/x-python');
    expect(inferMimeType('doc.pdf', 'application/pdf')).toBe('application/pdf');
  });

  it.each([
    ['notes.txt', 'text/plain; charset=utf-8', 'text/plain'],
    ['notes.txt', 'TEXT/PLAIN; charset=UTF-8', 'text/plain'],
    ['doc.pdf', 'Application/PDF', 'application/pdf'],
    ['photo.jpg', 'IMAGE/JPEG', 'image/jpeg'],
    ['photo.jpg', 'image/jpeg; charset=binary', 'image/jpeg'],
    [
      'sheet.xlsx',
      'APPLICATION/VND.OPENXMLFORMATS-OFFICEDOCUMENT.SPREADSHEETML.SHEET',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
  ])(
    'should canonicalize %s reported as %s to %s so upload checks accept it',
    (fileName, browserType, expected) => {
      const inferred = inferMimeType(fileName, browserType);
      expect(inferred).toBe(expected);
      expect(baseFileConfig.checkType(inferred)).toBe(true);
      expect(baseFileConfig.checkType(browserType)).toBe(false);
    },
  );

  it('should infer from extension when browser type is empty', () => {
    expect(inferMimeType('test.py', '')).toBe('text/x-python');
    expect(inferMimeType('code.js', '')).toBe('text/javascript');
    expect(inferMimeType('archive.zip', '')).toBe('application/zip');
    expect(inferMimeType('photo.heic', '')).toBe('image/heic');
    expect(inferMimeType('Main.java', '')).toBe('text/x-java');
  });

  it.each([
    'script.ahk',
    'macro.vbs',
    'Module1.vb',
    'legacy.bas',
    'project.dpr',
    'form.dfm',
    'app.csproj',
    'SCRIPT.AHK',
    'APP.CSPROJ',
  ])('should infer text/plain from %s when the browser reports no type', (fileName) => {
    expect(inferMimeType(fileName, '')).toBe('text/plain');
  });

  it.each([
    'script.ahk',
    'macro.vbs',
    'Module1.vb',
    'legacy.bas',
    'project.dpr',
    'form.dfm',
    'app.csproj',
  ])('should accept the inferred type of %s for provider and text uploads alike', (fileName) => {
    const inferred = inferMimeType(fileName, '');
    expect(baseFileConfig.checkType(inferred)).toBe(true);
    expect(defaultTextMimeTypes.some((regex) => regex.test(inferred))).toBe(true);
  });

  it.each([
    ['macro.vbs', 'text/vbscript'],
    ['macro.vbs', 'text/vbs'],
    ['macro.vbs', 'text/x-vbscript'],
    ['macro.vbs', 'application/x-vbscript'],
    ['Module1.vb', 'text/x-vb'],
    ['legacy.bas', 'text/x-basic'],
  ])('should normalize %s browser MIME type %s to text/plain', (fileName, browserType) => {
    const normalized = inferMimeType(fileName, browserType);
    expect(normalized).toBe('text/plain');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
    expect(baseFileConfig.checkType(browserType)).toBe(false);
  });

  it.each(['docs.rst', 'README.RST'])(
    'should infer text/plain for %s when the browser reports no type',
    (fileName) => {
      const inferred = inferMimeType(fileName, '');
      expect(inferred).toBe('text/plain');
      expect(baseFileConfig.checkType(inferred)).toBe(true);
      expect(retrievalMimeTypes.some((regex) => regex.test(inferred))).toBe(true);
      expect(defaultTextMimeTypes.some((regex) => regex.test(inferred))).toBe(true);
    },
  );

  it.each(['text/x-rst', 'text/prs.fallenstein.rst'])(
    'should normalize .rst browser MIME type %s to text/plain',
    (browserType) => {
      const normalized = inferMimeType('docs.rst', browserType);
      expect(normalized).toBe('text/plain');
      expect(baseFileConfig.checkType(normalized)).toBe(true);
      expect(retrievalMimeTypes.some((regex) => regex.test(normalized))).toBe(true);
      expect(baseFileConfig.checkType(browserType)).toBe(false);
    },
  );

  it.each(['', 'text/vnd.typst', 'text/x-typst'])(
    'should accept a .typ file the browser reports as "%s" as text/plain',
    (browserType) => {
      const inferred = inferMimeType('figure.typ', browserType);
      expect(inferred).toBe('text/plain');
      expect(baseFileConfig.checkType(inferred)).toBe(true);
    },
  );

  it.each([
    ['GeneralProfile_boot_modified.wprp', '', 'application/xml'],
    ['GeneralProfile_boot_modified.wprp', 'application/octet-stream', 'application/xml'],
    [
      'GENERALPROFILE_BOOT_MODIFIED.WPRP',
      'APPLICATION/OCTET-STREAM; charset=binary',
      'application/xml',
    ],
    ['GeneralProfile_boot_modified.wprp', 'application/xml', 'application/xml'],
    ['GeneralProfile_boot_modified.wprp', 'text/xml', 'text/xml'],
  ])(
    'should infer and accept %s reported as "%s" as %s for file search',
    (fileName, browserType, expected) => {
      const inferred = inferMimeType(fileName, browserType);
      expect(inferred).toBe(expected);
      expect(baseFileConfig.checkType(inferred)).toBe(true);
      expect(canToolResourceConsume(EToolResources.file_search, inferred)).toBe(true);
    },
  );

  it('should return empty string for unknown extension with no browser type', () => {
    expect(inferMimeType('file.xyz', '')).toBe('');
  });

  it.each([
    ['settings.reg', 'application/octet-stream'],
    ['SETTINGS.REG', 'APPLICATION/OCTET-STREAM'],
    ['settings.reg', 'application/octet-stream; charset=binary'],
  ])('should infer text/plain for %s when browser reports %s', (fileName, browserType) => {
    const inferred = inferMimeType(fileName, browserType);
    expect(inferred).toBe('text/plain');
    expect(baseFileConfig.checkType(inferred)).toBe(true);
    expect(retrievalMimeTypes.some((regex) => regex.test(inferred))).toBe(true);
    expect(defaultTextMimeTypes.some((regex) => regex.test(inferred))).toBe(true);
  });

  it('should infer text/plain for .reg files when browser type is empty', () => {
    expect(inferMimeType('settings.reg', '')).toBe('text/plain');
    expect(inferMimeType('EXPORT.REG', '')).toBe('text/plain');
    expect(baseFileConfig.checkType(inferMimeType('settings.reg', ''))).toBe(true);
  });

  it.each(['text/x-ms-regedit', 'TEXT/X-MS-REGEDIT; charset=utf-8'])(
    'should normalize .reg browser MIME type %s to text/plain',
    (browserType) => {
      const normalized = inferMimeType('settings.reg', browserType);
      expect(normalized).toBe('text/plain');
      expect(baseFileConfig.checkType(normalized)).toBe(true);
      expect(retrievalMimeTypes.some((regex) => regex.test(normalized))).toBe(true);
      expect(baseFileConfig.checkType(browserType)).toBe(false);
    },
  );

  it('should fall back to extension mapping when browser reports application/octet-stream', () => {
    expect(inferMimeType('script.ps1', 'application/octet-stream')).toBe('text/plain');
    expect(inferMimeType('photo.heic', 'application/octet-stream')).toBe('image/heic');
    expect(inferMimeType('query.sql', 'application/octet-stream')).toBe('application/sql');
    expect(inferMimeType('Dockerfile', 'application/octet-stream')).toBe('text/plain');
    expect(inferMimeType('pkg.v1/Dockerfile', 'application/octet-stream')).toBe('text/plain');
    expect(inferMimeType('.env', 'application/octet-stream')).toBe('text/plain');
  });

  it('should retain application/octet-stream for unknown, extensionless, or prototype-named files', () => {
    expect(inferMimeType('unknown.xyz', 'application/octet-stream')).toBe(
      'application/octet-stream',
    );
    expect(inferMimeType('noextension', 'application/octet-stream')).toBe(
      'application/octet-stream',
    );
    expect(inferMimeType('reg', 'application/octet-stream')).toBe('application/octet-stream');
    expect(inferMimeType('dir.py/noext', 'application/octet-stream')).toBe(
      'application/octet-stream',
    );
    expect(inferMimeType('file.constructor', 'application/octet-stream')).toBe(
      'application/octet-stream',
    );
    expect(inferMimeType('file.__proto__', '')).toBe('');
  });

  it('should produce a type accepted by checkType after normalizing text/x-python-script', () => {
    const normalized = inferMimeType('test.py', 'text/x-python-script');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
  });

  it('should produce a type accepted by checkType after normalizing text/x-markdown', () => {
    const normalized = inferMimeType('test.md', 'text/x-markdown');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
  });

  it.each(['application/x-shellscript', 'text/x-shellscript'])(
    'should produce a type accepted by checkType after normalizing %s',
    (browserType) => {
      expect(baseFileConfig.checkType(inferMimeType('test.sh', browserType))).toBe(true);
    },
  );

  it.each(['application/x-shellscript', 'text/x-shellscript'])(
    'should reject raw %s without normalization',
    (browserType) => {
      expect(baseFileConfig.checkType(browserType)).toBe(false);
    },
  );

  it('should reject raw text/x-python-script without normalization', () => {
    expect(baseFileConfig.checkType('text/x-python-script')).toBe(false);
  });

  it('should reject raw text/x-markdown without normalization', () => {
    expect(baseFileConfig.checkType('text/x-markdown')).toBe(false);
  });

  it('should infer message/rfc822 from extension when browser type is empty', () => {
    expect(inferMimeType('email.eml', '')).toBe('message/rfc822');
  });

  it('should pass through message/rfc822 when browser reports it', () => {
    expect(inferMimeType('email.eml', 'message/rfc822')).toBe('message/rfc822');
  });

  it('should produce a type accepted by checkType for .eml files', () => {
    const normalized = inferMimeType('test.eml', '');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
  });

  it.each([
    ['email.msg', ''],
    ['EMAIL.MSG', ''],
    ['email.msg', 'application/octet-stream'],
    ['EMAIL.MSG', 'APPLICATION/OCTET-STREAM; charset=binary'],
  ])(
    'should infer application/vnd.ms-outlook for %s when browser reports "%s"',
    (fileName, browserType) => {
      expect(inferMimeType(fileName, browserType)).toBe('application/vnd.ms-outlook');
    },
  );

  it('should pass through application/vnd.ms-outlook when browser reports it', () => {
    expect(inferMimeType('email.msg', 'application/vnd.ms-outlook')).toBe(
      'application/vnd.ms-outlook',
    );
  });

  it.each(['application/x-msg', 'APPLICATION/X-MSG; charset=binary'])(
    'should normalize %s to application/vnd.ms-outlook',
    (browserType) => {
      expect(inferMimeType('email.msg', browserType)).toBe('application/vnd.ms-outlook');
    },
  );

  it('should reject .msg by default and accept it once an operator allows the type', () => {
    const normalized = inferMimeType('test.msg', '');
    const optedIn = convertStringsToRegex(['^application/vnd\\.ms-outlook$']);
    expect(baseFileConfig.checkType(normalized)).toBe(false);
    expect(baseFileConfig.checkType(normalized, optedIn)).toBe(true);
  });

  it('infers Office MIME types from extension when the browser reports none', () => {
    expect(inferMimeType('legacy.doc', '')).toBe('application/msword');
    expect(inferMimeType('report.docx', '')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(inferMimeType('legacy.xls', '')).toBe('application/vnd.ms-excel');
    expect(inferMimeType('sheet.xlsx', '')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(inferMimeType('workbook.xlsb', '')).toBe(
      'application/vnd.ms-excel.sheet.binary.macroenabled.12',
    );
    expect(inferMimeType('deck.pptx', '')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    expect(inferMimeType('template.potx', '')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.template',
    );
    expect(inferMimeType('macros.xlsm', '')).toBe('application/vnd.ms-excel.sheet.macroEnabled.12');
  });

  it('produces Office types accepted by checkType after inference', () => {
    expect(baseFileConfig.checkType(inferMimeType('report.docx', ''))).toBe(true);
    expect(baseFileConfig.checkType(inferMimeType('sheet.xlsx', ''))).toBe(true);
    expect(baseFileConfig.checkType(inferMimeType('legacy.doc', ''))).toBe(true);
    expect(baseFileConfig.checkType(inferMimeType('template.potx', ''))).toBe(true);
    expect(baseFileConfig.checkType(inferMimeType('macros.xlsm', ''))).toBe(true);
    expect(
      baseFileConfig.checkType(
        inferMimeType('macros.xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'),
      ),
    ).toBe(true);
    /* freedesktop shared-mime-info (Chrome and Firefox on Linux) lowercases the subtype */
    expect(inferMimeType('macros.xlsm', 'application/vnd.ms-excel.sheet.macroenabled.12')).toBe(
      'application/vnd.ms-excel.sheet.macroEnabled.12',
    );
    expect(
      baseFileConfig.checkType(
        inferMimeType('macros.xlsm', 'application/vnd.ms-excel.sheet.macroenabled.12'),
      ),
    ).toBe(true);
    expect(baseFileConfig.checkType('application/vnd.ms-excel.sheet.macroenabled.12')).toBe(true);
    expect(baseFileConfig.checkType(inferMimeType('workbook.xlsb', ''))).toBe(true);
  });

  it.each(['records.jsonl', 'records.ndjson', 'RECORDS.JSONL', 'RECORDS.NDJSON'])(
    'accepts JSON Lines, which browsers report with an empty type: %s',
    (fileName) => {
      const inferred = inferMimeType(fileName, '');
      expect(inferred).toBe('text/plain');
      expect(baseFileConfig.checkType(inferred)).toBe(true);
      expect(baseFileConfig.checkType(inferred, codeInterpreterMimeTypes)).toBe(true);
      expect(baseFileConfig.checkType(inferred, retrievalMimeTypes)).toBe(true);
    },
  );

  it.each([
    ['records.jsonl', 'application/jsonl'],
    ['records.jsonl', 'application/jsonlines'],
    ['records.jsonl', 'application/x-jsonlines'],
    ['records.ndjson', 'application/ndjson'],
    ['records.ndjson', 'application/x-ndjson'],
  ])('normalizes JSON Lines MIME alias %s (%s) to text/plain', (fileName, browserType) => {
    const normalized = inferMimeType(fileName, browserType);
    expect(normalized).toBe('text/plain');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
    expect(baseFileConfig.checkType(normalized, codeInterpreterMimeTypes)).toBe(true);
    expect(baseFileConfig.checkType(normalized, retrievalMimeTypes)).toBe(true);
  });

  it.each([
    ['records.jsonl', 'text/plain'],
    ['records.ndjson', 'application/json'],
  ])('passes through already-accepted browser MIME type for %s (%s)', (fileName, browserType) => {
    expect(inferMimeType(fileName, browserType)).toBe(browserType);
  });

  it('normalizes the mixed-case IANA/Windows XLSB MIME type to canonical lowercase', () => {
    const normalized = inferMimeType(
      'workbook.xlsb',
      'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
    );
    expect(normalized).toBe('application/vnd.ms-excel.sheet.binary.macroenabled.12');
    expect(baseFileConfig.checkType(normalized)).toBe(true);
  });
});

describe('applicationMimeTypes', () => {
  const odfTypes = [
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.graphics',
  ];

  it.each(odfTypes)('matches ODF type: %s', (mimeType) => {
    expect(applicationMimeTypes.test(mimeType)).toBe(true);
  });

  const existingTypes = [
    'application/pdf',
    'application/json',
    'application/csv',
    'application/msword',
    'application/xml',
    'application/zip',
    'application/x-zip-compressed',
    'application/epub+zip',
    'application/x-tar',
    'application/x-sh',
    'application/typescript',
    'application/sql',
    'application/yaml',
    'application/x-parquet',
    'application/vnd.apache.parquet',
    'application/vnd.coffeescript',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ];

  it.each(existingTypes)('matches existing type: %s', (mimeType) => {
    expect(applicationMimeTypes.test(mimeType)).toBe(true);
  });

  const invalidTypes = [
    'application/vnd.oasis.opendocument.text-template',
    'application/vnd.oasis.opendocument.texts',
    'application/vnd.oasis.opendocument.chart',
    'application/vnd.oasis.opendocument.formula',
    'application/vnd.oasis.opendocument.image',
    'application/vnd.oasis.opendocument.text-master',
    'text/plain',
    'image/png',
  ];

  it.each(invalidTypes)('does not match invalid type: %s', (mimeType) => {
    expect(applicationMimeTypes.test(mimeType)).toBe(false);
  });
});

describe('defaultOCRMimeTypes', () => {
  const checkOCRType = (mimeType: string): boolean =>
    defaultOCRMimeTypes.some((regex) => regex.test(mimeType));

  it.each([
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.graphics',
    'application/vnd.openxmlformats-officedocument.presentationml.template',
  ])('matches configured OCR type: %s', (mimeType) => {
    expect(checkOCRType(mimeType)).toBe(true);
  });

  it.each([
    'application/msword', // legacy .doc
    'application/vnd.ms-powerpoint', // legacy .ppt
  ])('matches legacy Office type for OCR: %s', (mimeType) => {
    expect(checkOCRType(mimeType)).toBe(true);
  });
});

describe('supportedMimeTypes', () => {
  const checkSupported = (mimeType: string): boolean =>
    supportedMimeTypes.some((regex) => regex.test(mimeType));

  it.each([
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.graphics',
    'application/vnd.openxmlformats-officedocument.presentationml.template',
  ])('document type flows through supportedMimeTypes: %s', (mimeType) => {
    expect(checkSupported(mimeType)).toBe(true);
  });
});

describe('documentParserMimeTypes', () => {
  const check = (mimeType: string): boolean =>
    documentParserMimeTypes.some((regex) => regex.test(mimeType));

  it.each([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel.sheet.binary.macroenabled.12',
    'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
    'application/vnd.ms-excel',
    'application/msexcel',
    'application/x-msexcel',
    'application/x-ms-excel',
    'application/vnd.ms-excel.sheet.macroEnabled.12',
    'application/vnd.ms-excel.sheet.macroenabled.12',
    'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.text',
  ])('matches natively parseable type: %s', (mimeType) => {
    expect(check(mimeType)).toBe(true);
  });

  it.each([
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.graphics',
    'text/plain',
    'image/png',
    // .msg has no built-in extractor, so it is not routed to the document parser
    'application/vnd.ms-outlook',
  ])('does not match OCR-only or unsupported type: %s', (mimeType) => {
    expect(check(mimeType)).toBe(false);
  });
});

describe('isAnthropicDocumentType', () => {
  it.each([
    'application/pdf',
    'text/plain',
    'text/html',
    'text/markdown',
    'text/csv',
    'text/x-python',
    'application/json',
    'application/xml',
    'application/yaml',
    'application/sql',
    'application/csv',
  ])('accepts type the Anthropic document path can send: %s', (mimeType) => {
    expect(isAnthropicDocumentType(mimeType)).toBe(true);
  });

  it.each([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/msword',
    'application/vnd.ms-excel',
    'application/epub+zip',
    'application/zip',
    'application/vnd.apache.parquet',
    'image/png',
    '',
  ])('rejects type Anthropic would 400 on: %s', (mimeType) => {
    expect(isAnthropicDocumentType(mimeType)).toBe(false);
  });

  it('rejects undefined', () => {
    expect(isAnthropicDocumentType(undefined)).toBe(false);
  });

  it('excludes PDF from the plain-text subset', () => {
    expect(isAnthropicTextDocumentType('application/pdf')).toBe(false);
    expect(isAnthropicTextDocumentType('text/plain')).toBe(true);
  });
});

describe('isBedrockDocumentOrTextType', () => {
  it.each([
    'application/pdf',
    'application/msword',
    'text/plain',
    'application/json',
    'text/x-ruby',
  ])('accepts %s', (mimeType) => expect(isBedrockDocumentOrTextType(mimeType)).toBe(true));

  it.each(['application/zip', 'audio/mpeg', 'image/png', '', undefined])('rejects %s', (mimeType) =>
    expect(isBedrockDocumentOrTextType(mimeType)).toBe(false),
  );
});

describe('getEndpointFileConfig', () => {
  describe('custom endpoint lookup', () => {
    it('should find custom endpoint by direct lookup', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          ollama: {
            disabled: true,
            fileLimit: 5,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'ollama',
        endpointType: EModelEndpoint.custom,
      });

      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(5);
    });

    it('should find custom endpoint by normalized lookup', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          ollama: {
            disabled: true,
            fileLimit: 7,
          },
        },
      };

      /** Test with non-normalized name */
      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'Ollama',
        endpointType: EModelEndpoint.custom,
      });

      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(7);
    });

    it('should fallback to generic custom config when specific endpoint not found', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.custom]: {
            disabled: false,
            fileLimit: 3,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'unknownCustomEndpoint',
        endpointType: EModelEndpoint.custom,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(3);
    });

    it('should fallback to agents config when custom and specific endpoint not found', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.agents]: {
            disabled: false,
            fileLimit: 8,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'unknownCustomEndpoint',
        endpointType: EModelEndpoint.custom,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(8);
    });

    it('should fall back to user-configured default for custom endpoints when agents is not configured', () => {
      const dynamicConfig = {
        endpoints: {
          default: {
            disabled: false,
            fileLimit: 12,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: 'unknownCustomEndpoint',
        endpointType: EModelEndpoint.custom,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(12);
    });

    it('should prioritize specific custom endpoint over generic custom config', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.custom]: {
            disabled: false,
            fileLimit: 20,
          },
          ollama: {
            disabled: true,
            fileLimit: 3,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'ollama',
        endpointType: EModelEndpoint.custom,
      });

      /** Should use ollama config, not generic custom */
      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(3);
    });

    it('should skip standard endpoint keys in normalized lookup', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          default: {
            disabled: false,
            fileLimit: 99,
          },
        },
      };

      /** "default" should not match via normalized lookup for custom endpoints */
      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'default',
        endpointType: EModelEndpoint.custom,
      });

      /** Should not use direct lookup, should fall back to default */
      expect(result.fileLimit).toBe(99);
    });

    it('should handle complete fallback chain: specific -> custom -> agents -> default', () => {
      const customConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          myOllama: {
            disabled: true,
            fileLimit: 1,
          },
          [EModelEndpoint.custom]: {
            disabled: false,
            fileLimit: 2,
          },
          [EModelEndpoint.agents]: {
            disabled: false,
            fileLimit: 3,
          },
          default: {
            disabled: false,
            fileLimit: 4,
          },
        },
      };

      /** 1. Should find specific config */
      const specific = getEndpointFileConfig({
        fileConfig: customConfig,
        endpoint: 'myOllama',
        endpointType: EModelEndpoint.custom,
      });
      expect(specific.fileLimit).toBe(1);

      /** 2. Should fallback to custom when specific not found */
      const customOnlyConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.custom]: {
            disabled: false,
            fileLimit: 2,
          },
          [EModelEndpoint.agents]: {
            disabled: false,
            fileLimit: 3,
          },
          default: {
            disabled: false,
            fileLimit: 4,
          },
        },
      };
      const customFallback = getEndpointFileConfig({
        fileConfig: customOnlyConfig,
        endpoint: 'unknownCustom',
        endpointType: EModelEndpoint.custom,
      });
      expect(customFallback.fileLimit).toBe(2);

      /** 3. Should fallback to agents */
      const agentsFallback = getEndpointFileConfig({
        fileConfig: {
          ...baseFileConfig,
          endpoints: {
            ...baseFileConfig.endpoints,
            [EModelEndpoint.agents]: {
              disabled: false,
              fileLimit: 3,
            },
            default: {
              disabled: false,
              fileLimit: 4,
            },
          },
        },
        endpoint: 'unknownCustom',
        endpointType: EModelEndpoint.custom,
      });
      expect(agentsFallback.fileLimit).toBe(3);

      /**
       * 4. Should use agents even if disabled (caller decides based on disabled flag)
       * getEndpointFileConfig returns the config, doesn't filter based on disabled
       */
      const agentsDisabledConfig = mergeFileConfig({
        endpoints: {
          [EModelEndpoint.agents]: {
            disabled: true,
          },
          default: {
            disabled: false,
            fileLimit: 4,
          },
        },
      });
      const agentsDisabled = getEndpointFileConfig({
        fileConfig: agentsDisabledConfig,
        endpoint: 'unknownCustom',
        endpointType: EModelEndpoint.custom,
      });
      /** Should return agents config (disabled: true), not skip to default */
      expect(agentsDisabled.disabled).toBe(true);
      expect(agentsDisabled.fileLimit).toBe(0); /** disabled: true sets fileLimit to 0 */
    });
  });

  describe('standard endpoint lookup', () => {
    it('should find endpoint by endpointType', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: true,
            fileLimit: 15,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'someOtherName',
        endpointType: EModelEndpoint.openAI,
      });

      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(15);
    });

    it.each([25, 10])('should read direct anthropic config with file limit %i', (fileLimit) => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.anthropic]: {
            disabled: false,
            fileLimit,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.anthropic,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(fileLimit);
    });

    it('should find endpoint by normalized name', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          ollama: {
            disabled: true,
            fileLimit: 6,
          },
        },
      };

      /** Test normalization (Ollama -> ollama) */
      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'Ollama',
      });

      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(6);
    });

    it.each([11, 9])('should read direct agents config with file limit %i', (fileLimit) => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.agents]: {
            disabled: false,
            fileLimit,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.agents,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(fileLimit);
    });

    it('should use agents fallback for unconfigured non-standard endpoint', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.agents]: {
            disabled: false,
            fileLimit: 10,
          },
          default: {
            disabled: false,
            fileLimit: 100,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'unconfiguredEndpoint',
      });

      /**
       * With new logic, unconfigured endpoints are treated as custom
       * and fall back through: specific -> custom -> agents -> default
       * So this should use agents (fileLimit: 10), not default
       */
      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(10);
    });

    it('should prioritize endpointType over endpoint name', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: true,
            fileLimit: 5,
          },
          [EModelEndpoint.anthropic]: {
            disabled: false,
            fileLimit: 10,
          },
        },
      };

      /** endpointType should take priority */
      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.openAI,
        endpointType: EModelEndpoint.anthropic,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(10);
    });
  });

  describe('edge cases', () => {
    it('should return default when fileConfig is null', () => {
      const result = getEndpointFileConfig({
        fileConfig: null,
        endpoint: EModelEndpoint.openAI,
      });

      expect(result).toBeDefined();
      expect(result.disabled).toBe(false);
    });

    it('should return default when fileConfig is undefined', () => {
      const result = getEndpointFileConfig({
        fileConfig: undefined,
        endpoint: EModelEndpoint.openAI,
      });

      expect(result).toBeDefined();
      expect(result.disabled).toBe(false);
    });

    it('should handle empty endpoint gracefully', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          default: {
            disabled: false,
            fileLimit: 50,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: '',
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(50);
    });

    it('should handle null endpoint gracefully', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          default: {
            disabled: false,
            fileLimit: 50,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: null,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(50);
    });

    it('should handle undefined endpoint gracefully', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          default: {
            disabled: false,
            fileLimit: 50,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: undefined,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(50);
    });

    it('should not mutate the input fileConfig', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: false,
            fileLimit: 10,
          },
        },
      };

      const originalDisabled = fileConfig.endpoints[EModelEndpoint.openAI]!.disabled;

      getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.openAI,
      });

      /** Config should not be mutated */
      expect(fileConfig.endpoints[EModelEndpoint.openAI]!.disabled).toBe(originalDisabled);
    });
  });

  describe('mergeFileConfig integration', () => {
    it('should work with mergeFileConfig output for disabled endpoint', () => {
      const dynamicConfig = {
        endpoints: {
          [EModelEndpoint.openAI]: {
            disabled: true,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.openAI,
      });

      expect(result.disabled).toBe(true);
      /** When disabled: true, merge sets these to 0 */
      expect(result.fileLimit).toBe(0);
      expect(result.fileSizeLimit).toBe(0);
      expect(result.totalSizeLimit).toBe(0);
      expect(result.supportedMimeTypes).toEqual([]);
    });

    it('should work with mergeFileConfig output for enabled endpoint', () => {
      const dynamicConfig = {
        endpoints: {
          [EModelEndpoint.anthropic]: {
            disabled: false,
            fileLimit: 5,
            fileSizeLimit: 10,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.anthropic,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(5);
      /** Should convert MB to bytes */
      expect(result.fileSizeLimit).toBe(10 * 1024 * 1024);
    });

    it('should convert skills fileSizeLimit from MB to bytes', () => {
      const merged = mergeFileConfig({
        skills: {
          fileSizeLimit: 15,
        },
      });

      expect(merged.skills?.fileSizeLimit).toBe(15 * 1024 * 1024);
    });

    it('defaults skill rollback concurrency and preserves configured overrides', () => {
      expect(mergeFileConfig(undefined).skills?.importCleanupConcurrency).toBe(8);
      const parsed = fileConfigSchema.parse({ skills: { importCleanupConcurrency: 3 } });
      const merged = mergeFileConfig(parsed);
      expect(merged.skills?.importCleanupConcurrency).toBe(3);
      expect(merged.skills?.fileSizeLimit).toBe(50 * 1024 * 1024);
    });

    it('defaults whole-Skill deletion concurrency and preserves configured overrides', () => {
      expect(mergeFileConfig(undefined).skills?.deletionCleanupConcurrency).toBe(8);
      const parsed = fileConfigSchema.parse({ skills: { deletionCleanupConcurrency: 3 } });
      expect(mergeFileConfig(parsed).skills?.deletionCleanupConcurrency).toBe(3);
      expect(
        fileConfigSchema.safeParse({ skills: { deletionCleanupConcurrency: 0 } }).success,
      ).toBe(false);
    });

    it.each([0, -1, 1.5])('rejects invalid rollback concurrency %s', (concurrency) => {
      expect(
        fileConfigSchema.safeParse({ skills: { importCleanupConcurrency: concurrency } }).success,
      ).toBe(false);
    });

    it('should default skills fileSizeLimit to 50 MB', () => {
      const merged = mergeFileConfig(undefined);

      expect(merged.skills?.fileSizeLimit).toBe(50 * 1024 * 1024);
    });

    it('limits PDF page-count budgets and defaults partial configuration', () => {
      expect(fileConfigSchema.parse({ pdfPageCount: { timeoutMs: 5_000 } }).pdfPageCount).toEqual({
        timeoutMs: 5_000,
        maxMemoryMiB: 256,
      });
      expect(fileConfigSchema.safeParse({ pdfPageCount: { timeoutMs: 10_001 } }).success).toBe(
        false,
      );
      expect(fileConfigSchema.safeParse({ pdfPageCount: { maxMemoryMiB: 385 } }).success).toBe(
        false,
      );
    });

    it('defaults pptxMetafile conversion limits and preserves configured overrides', () => {
      const defaults = mergeFileConfig(undefined).pptxMetafile;
      expect(defaults).toEqual({
        maxEntries: 64,
        maxEntryBytes: 512 * 1024,
        maxTotalBytes: 8 * 1024 * 1024,
        maxRecords: 10_000,
        maxCanvasDimension: 2048,
        maxSvgBytes: 256 * 1024,
        maxTotalSvgBytes: 384 * 1024,
        maxConvertMs: 1000,
        maxStartupMs: 10_000,
        maxIdleWorkers: 1,
        idleWorkerMs: 30_000,
      });

      const parsed = fileConfigSchema.parse({
        pptxMetafile: {
          maxEntries: 0,
          maxConvertMs: 2500,
          maxRecords: 20_000,
          maxStartupMs: 15_000,
          maxIdleWorkers: 0,
          idleWorkerMs: 0,
        },
      });
      const merged = mergeFileConfig(parsed);
      expect(merged.pptxMetafile).toEqual({
        ...defaults,
        maxEntries: 0,
        maxConvertMs: 2500,
        maxRecords: 20_000,
        maxStartupMs: 15_000,
        maxIdleWorkers: 0,
        idleWorkerMs: 0,
      });

      expect(fileConfigSchema.safeParse({ pptxMetafile: { maxEntries: -1 } }).success).toBe(false);
      expect(fileConfigSchema.safeParse({ pptxMetafile: { maxConvertMs: 0 } }).success).toBe(false);
      expect(fileConfigSchema.safeParse({ pptxMetafile: { maxRecords: 1.5 } }).success).toBe(false);
      expect(fileConfigSchema.safeParse({ pptxMetafile: { maxStartupMs: 0 } }).success).toBe(false);
      expect(fileConfigSchema.safeParse({ pptxMetafile: { maxIdleWorkers: -1 } }).success).toBe(
        false,
      );
      expect(fileConfigSchema.safeParse({ pptxMetafile: { idleWorkerMs: -1 } }).success).toBe(
        false,
      );
    });

    it('should preserve disabled: false in merged config', () => {
      const dynamicConfig = {
        endpoints: {
          [EModelEndpoint.anthropic]: {
            disabled: false,
            fileLimit: 8,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.anthropic,
      });

      expect(result.disabled).toBe(false);
      expect(result.fileLimit).toBe(8);
    });

    it('should not mutate base fileConfig during merge', () => {
      const originalBaseDefaultConfig = { ...baseFileConfig.endpoints.default };

      const dynamicConfig = {
        endpoints: {
          default: {
            disabled: true,
            fileLimit: 1,
          },
          [EModelEndpoint.agents]: {
            disabled: true,
            fileLimit: 1,
          },
        },
      };

      mergeFileConfig(dynamicConfig);

      /** Base config should not be mutated */
      expect(baseFileConfig.endpoints.default).toEqual(originalBaseDefaultConfig);
      expect(Object.keys(baseFileConfig.endpoints)).toEqual(['default']);
    });
  });

  describe('lookup priority verification', () => {
    it('should check endpointType before endpoint for standard endpoints', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: true,
            fileLimit: 1,
          },
          wrongEndpoint: {
            disabled: false,
            fileLimit: 99,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'wrongEndpoint',
        endpointType: EModelEndpoint.openAI,
      });

      /** Should use endpointType config, not endpoint */
      expect(result.fileLimit).toBe(1);
    });

    it('should check endpoint when endpointType not found', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          myCustomEndpoint: {
            disabled: true,
            fileLimit: 7,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: 'myCustomEndpoint',
        endpointType: 'notFound',
      });

      expect(result.fileLimit).toBe(7);
    });
  });

  describe('disabled handling', () => {
    it('should properly handle disabled: true', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: true,
            fileLimit: 0,
            fileSizeLimit: 0,
            totalSizeLimit: 0,
            supportedMimeTypes: [],
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.openAI,
      });

      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(0);
      expect(result.fileSizeLimit).toBe(0);
      expect(result.totalSizeLimit).toBe(0);
      expect(result.supportedMimeTypes).toEqual([]);
    });

    it('should treat undefined disabled as enabled', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.google]: {
            fileLimit: 10,
          },
        },
      };

      const result = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.google,
      });

      /** disabled should not be explicitly true */
      expect(result.disabled).not.toBe(true);
    });
  });

  describe('partial config merging', () => {
    it('should merge partial endpoint config with default config', () => {
      const dynamicConfig = {
        endpoints: {
          google: {
            fileSizeLimit: 500,
            /** Note: supportedMimeTypes not configured */
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.google,
      });

      /** Should have the configured fileSizeLimit */
      expect(result.fileSizeLimit).toBe(500 * 1024 * 1024);
      /** Should have supportedMimeTypes from default config */
      expect(result.supportedMimeTypes).toBeDefined();
      expect(Array.isArray(result.supportedMimeTypes)).toBe(true);
      expect(result.supportedMimeTypes!.length).toBeGreaterThan(0);
      /** Should have other fields from default */
      expect(result.fileLimit).toBeDefined();
      expect(result.totalSizeLimit).toBeDefined();
    });

    it('should not override explicitly set fields with default', () => {
      const dynamicConfig = {
        endpoints: {
          anthropic: {
            disabled: true,
            fileLimit: 3,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.anthropic,
      });

      /** Should keep explicitly configured values */
      expect(result.disabled).toBe(true);
      expect(result.fileLimit).toBe(0); /** disabled: true sets to 0 in merge */
      /** But still get supportedMimeTypes from... wait, disabled: true clears this */
      expect(result.supportedMimeTypes).toEqual([]);
    });

    it('should handle endpoint with only fileSizeLimit configured', () => {
      const dynamicConfig = {
        endpoints: {
          openAI: {
            fileSizeLimit: 100,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.openAI,
      });

      expect(result.fileSizeLimit).toBe(100 * 1024 * 1024);
      /** Should get these from default */
      expect(result.supportedMimeTypes).toBeDefined();
      expect(result.fileLimit).toBeDefined();
      expect(result.disabled).not.toBe(true);
    });

    it('should merge supportedMimeTypes from default when only fileSizeLimit is configured', () => {
      /** This tests the exact scenario from the issue */
      const dynamicConfig = {
        endpoints: {
          google: {
            fileSizeLimit: 1000000024,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.google,
      });

      /** Should have the massive fileSizeLimit configured */
      expect(result.fileSizeLimit).toBe(1000000024 * 1024 * 1024);
      /** CRITICAL: Should have supportedMimeTypes from default, not undefined or [] */
      expect(result.supportedMimeTypes).toBeDefined();
      expect(Array.isArray(result.supportedMimeTypes)).toBe(true);
      expect(result.supportedMimeTypes!.length).toBeGreaterThan(0);
      /** Should have other default fields */
      expect(result.fileLimit).toBe(10);
      expect(result.disabled).toBe(false);
    });
  });

  describe('real-world scenarios', () => {
    it('should handle multi-provider custom endpoint configuration', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          ollama: {
            disabled: false,
            fileLimit: 5,
          },
          lmstudio: {
            disabled: true,
            fileLimit: 3,
          },
          [EModelEndpoint.custom]: {
            disabled: false,
            fileLimit: 10,
          },
        },
      };

      const ollamaResult = getEndpointFileConfig({
        fileConfig,
        endpoint: 'ollama',
        endpointType: EModelEndpoint.custom,
      });
      expect(ollamaResult.fileLimit).toBe(5);

      const lmstudioResult = getEndpointFileConfig({
        fileConfig,
        endpoint: 'lmstudio',
        endpointType: EModelEndpoint.custom,
      });
      expect(lmstudioResult.disabled).toBe(true);
      expect(lmstudioResult.fileLimit).toBe(3);

      const unknownResult = getEndpointFileConfig({
        fileConfig,
        endpoint: 'unknownProvider',
        endpointType: EModelEndpoint.custom,
      });
      expect(unknownResult.fileLimit).toBe(10);
    });

    it('should handle switching between endpoints correctly', () => {
      const fileConfig: FileConfig = {
        ...baseFileConfig,
        endpoints: {
          ...baseFileConfig.endpoints,
          [EModelEndpoint.openAI]: {
            disabled: true,
          },
          [EModelEndpoint.anthropic]: {
            disabled: false,
            fileLimit: 15,
          },
        },
      };

      const openaiResult = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.openAI,
      });
      expect(openaiResult.disabled).toBe(true);

      const anthropicResult = getEndpointFileConfig({
        fileConfig,
        endpoint: EModelEndpoint.anthropic,
      });
      expect(anthropicResult.disabled).toBe(false);
      expect(anthropicResult.fileLimit).toBe(15);
    });
  });

  describe('user-configured default behavior', () => {
    it('should use user-configured default as effective default when endpoint not found', () => {
      const dynamicConfig = {
        endpoints: {
          default: {
            fileLimit: 7,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.google,
      });

      expect(result.fileLimit).toBe(7);
      expect(result.disabled).toBe(false);
      expect(result.supportedMimeTypes).toBeDefined();
      expect(Array.isArray(result.supportedMimeTypes)).toBe(true);
      expect(result.supportedMimeTypes!.length).toBeGreaterThan(0);
    });

    it('should merge endpoint config against user default (not base default)', () => {
      const dynamicConfig = {
        endpoints: {
          default: {
            fileLimit: 7,
          },
          google: {
            fileSizeLimit: 123,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      const result = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.google,
      });

      /** fileLimit should come from user default */
      expect(result.fileLimit).toBe(7);
      /** fileSizeLimit should come from endpoint (converted to bytes) */
      expect(result.fileSizeLimit).toBe(123 * 1024 * 1024);
    });

    it('should respect user-configured default supportedMimeTypes override', () => {
      const dynamicConfig = {
        endpoints: {
          default: {
            supportedMimeTypes: ['^text\\/plain$'],
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      for (const params of [
        {},
        { endpoint: EModelEndpoint.agents },
        { endpoint: EModelEndpoint.anthropic },
        { endpoint: 'MyCustom', endpointType: EModelEndpoint.custom },
      ]) {
        const result = getEndpointFileConfig({ fileConfig: merged, ...params });

        /** Only text/plain should be allowed */
        expect(result.supportedMimeTypes).toBeDefined();
        expect(result.supportedMimeTypes!.length).toBe(1);
        const [onlyRegex] = result.supportedMimeTypes as RegExp[];
        expect(onlyRegex.test('text/plain')).toBe(true);
        expect(onlyRegex.test('image/png')).toBe(false);
      }
    });

    it('should propagate disabled from user default across fallbacks', () => {
      const dynamicConfig = {
        endpoints: {
          default: {
            disabled: true,
          },
        },
      };

      const merged = mergeFileConfig(dynamicConfig);
      for (const params of [
        { endpoint: EModelEndpoint.google },
        { endpoint: EModelEndpoint.anthropic },
        { endpoint: EModelEndpoint.agents },
        { endpoint: 'unknownCustomEndpoint', endpointType: EModelEndpoint.custom },
      ]) {
        const result = getEndpointFileConfig({ fileConfig: merged, ...params });
        expect(result.disabled).toBe(true);
        expect(result.fileLimit).toBe(0);
        expect(result.fileSizeLimit).toBe(0);
        expect(result.totalSizeLimit).toBe(0);
        expect(result.supportedMimeTypes).toEqual([]);
      }
    });

    it.each([
      { label: 'agents', endpoint: EModelEndpoint.agents },
      { label: 'anthropic', endpoint: EModelEndpoint.anthropic },
      {
        label: 'anthropic agent provider',
        endpoint: EModelEndpoint.anthropic,
        endpointType: EModelEndpoint.anthropic,
      },
      { label: 'custom', endpoint: 'MyCustom', endpointType: EModelEndpoint.custom },
      { label: 'openAI', endpoint: EModelEndpoint.openAI },
      { label: 'google', endpoint: EModelEndpoint.google },
    ])(
      'applies admin default limits per field to $label without altering unset limits',
      ({ endpoint, endpointType }) => {
        const defaultBytes = 512 * 1024 * 1024;

        const unconfigured = getEndpointFileConfig({
          fileConfig: mergeFileConfig(undefined),
          endpoint,
          endpointType,
        });
        expect(unconfigured).toMatchObject({
          fileLimit: 10,
          fileSizeLimit: defaultBytes,
          totalSizeLimit: defaultBytes,
          disabled: false,
        });
        expect(unconfigured.supportedMimeTypes).toBe(supportedMimeTypes);

        const limitOnly = getEndpointFileConfig({
          fileConfig: mergeFileConfig({ endpoints: { default: { fileLimit: 50 } } }),
          endpoint,
          endpointType,
        });
        expect(limitOnly).toMatchObject({
          fileLimit: 50,
          fileSizeLimit: defaultBytes,
          totalSizeLimit: defaultBytes,
          disabled: false,
        });
        expect(limitOnly.supportedMimeTypes).toBe(supportedMimeTypes);

        const fileSizeOnly = getEndpointFileConfig({
          fileConfig: mergeFileConfig({ endpoints: { default: { fileSizeLimit: 20 } } }),
          endpoint,
          endpointType,
        });
        expect(fileSizeOnly).toMatchObject({
          fileLimit: 10,
          fileSizeLimit: 20 * 1024 * 1024,
          totalSizeLimit: defaultBytes,
          disabled: false,
        });

        const totalSizeOnly = getEndpointFileConfig({
          fileConfig: mergeFileConfig({ endpoints: { default: { totalSizeLimit: 200 } } }),
          endpoint,
          endpointType,
        });
        expect(totalSizeOnly).toMatchObject({
          fileLimit: 10,
          fileSizeLimit: defaultBytes,
          totalSizeLimit: 200 * 1024 * 1024,
          disabled: false,
        });

        const zeroLimit = getEndpointFileConfig({
          fileConfig: mergeFileConfig({ endpoints: { default: { fileLimit: 0 } } }),
          endpoint,
          endpointType,
        });
        expect(zeroLimit.fileLimit).toBe(0);
      },
    );

    it('merges partial agents and anthropic configs over admin default per field', () => {
      const merged = mergeFileConfig({
        endpoints: {
          default: {
            fileLimit: 50,
            fileSizeLimit: 20,
            totalSizeLimit: 200,
          },
          agents: {
            fileSizeLimit: 10,
          },
          anthropic: {
            fileLimit: 25,
          },
        },
      });

      const anthropic = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.anthropic,
        endpointType: EModelEndpoint.anthropic,
      });
      expect(anthropic).toMatchObject({
        fileLimit: 25,
        fileSizeLimit: 20 * 1024 * 1024,
        totalSizeLimit: 200 * 1024 * 1024,
        disabled: false,
      });

      const agents = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: EModelEndpoint.agents,
      });
      expect(agents).toMatchObject({
        fileLimit: 50,
        fileSizeLimit: 10 * 1024 * 1024,
        totalSizeLimit: 200 * 1024 * 1024,
        disabled: false,
      });

      const custom = getEndpointFileConfig({
        fileConfig: merged,
        endpoint: 'MyCustom',
        endpointType: EModelEndpoint.custom,
      });
      expect(custom).toMatchObject({
        fileLimit: 50,
        fileSizeLimit: 10 * 1024 * 1024,
        totalSizeLimit: 200 * 1024 * 1024,
        disabled: false,
      });
    });

    it('applies admin default to anthropic even when agents is also configured', () => {
      const merged = mergeFileConfig({
        endpoints: {
          default: { fileLimit: 50 },
          agents: { fileLimit: 50 },
        },
      });

      expect(
        getEndpointFileConfig({
          fileConfig: merged,
          endpoint: EModelEndpoint.anthropic,
          endpointType: EModelEndpoint.anthropic,
        }).fileLimit,
      ).toBe(50);
    });
  });
});

describe('isExplicitMimeConfig', () => {
  it('is false for undefined or empty lists', () => {
    expect(isExplicitMimeConfig(undefined)).toBe(false);
    expect(isExplicitMimeConfig([])).toBe(false);
  });

  it('is false for the built-in default list (inherited, not configured)', () => {
    expect(isExplicitMimeConfig(supportedMimeTypes)).toBe(false);
    const endpointConfig = getEndpointFileConfig({
      fileConfig: mergeFileConfig({ endpoints: { Other: { fileLimit: 1 } } }),
      endpoint: 'MyGateway',
      endpointType: 'custom',
    });
    expect(isExplicitMimeConfig(endpointConfig.supportedMimeTypes)).toBe(false);
  });

  it('is true for an admin-configured list, permissive or not', () => {
    const endpointConfig = getEndpointFileConfig({
      fileConfig: mergeFileConfig({
        endpoints: { MyGateway: { supportedMimeTypes: ['image/.*', 'video/.*'] } },
      }),
      endpoint: 'MyGateway',
      endpointType: 'custom',
    });
    expect(isExplicitMimeConfig(endpointConfig.supportedMimeTypes)).toBe(true);
    expect(isExplicitMimeConfig([/.*/])).toBe(true);
  });
});

describe('isPermissiveMimeConfig', () => {
  it('returns true for wildcard .* pattern', () => {
    expect(isPermissiveMimeConfig([/.*/])).toBe(true);
  });

  it('returns true for .+ pattern', () => {
    expect(isPermissiveMimeConfig([/.+/])).toBe(true);
  });

  it('returns true for anchored ^.*$ pattern', () => {
    expect(isPermissiveMimeConfig([/^.*$/])).toBe(true);
  });

  it('returns true for anchored ^.+$ pattern', () => {
    expect(isPermissiveMimeConfig([/^.+$/])).toBe(true);
  });

  it('returns true when at least one pattern is permissive', () => {
    expect(isPermissiveMimeConfig([/^image\/.*$/, /.*/])).toBe(true);
  });

  it('returns false for image-only patterns', () => {
    expect(isPermissiveMimeConfig([/^image\/(jpeg|png)$/])).toBe(false);
  });

  it('returns false for category patterns', () => {
    expect(isPermissiveMimeConfig([/^image\/.*$/, /^text\/.*$/])).toBe(false);
  });

  it('returns false for specific MIME type patterns', () => {
    expect(isPermissiveMimeConfig([/^application\/pdf$/])).toBe(false);
  });

  it('returns false for broad application category pattern', () => {
    expect(isPermissiveMimeConfig([/^application\/.*$/])).toBe(false);
  });

  it('returns false for multi-category pattern', () => {
    expect(isPermissiveMimeConfig([/^(application|text)\/.*$/])).toBe(false);
  });

  it('returns false for default supportedMimeTypes', () => {
    expect(isPermissiveMimeConfig(supportedMimeTypes)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isPermissiveMimeConfig(undefined)).toBe(false);
  });

  it('returns false for empty array', () => {
    expect(isPermissiveMimeConfig([])).toBe(false);
  });

  it('returns true for regex produced by convertStringsToRegex with .*', () => {
    const converted = convertStringsToRegex(['.*']);
    expect(isPermissiveMimeConfig(converted)).toBe(true);
  });
});

describe('getConfiguredMimeAccept', () => {
  const toSet = (accept?: string) => new Set((accept ?? '').split(',').filter(Boolean));

  /** Provider capability tiers: image-only, document providers, Google/OpenRouter, and Bedrock. */
  const IMAGE_ONLY: MimeUploadCapability = { categories: ['image'] };
  const IMAGE_DOC: MimeUploadCapability = { categories: ['image', 'document'] };
  const ALL: MimeUploadCapability = { categories: ['image', 'document', 'audio', 'video'] };
  const BEDROCK: MimeUploadCapability = {
    categories: ['image', 'document'],
    documentMimeTypes: bedrockDocumentMimeTypes,
  };
  const GOOGLE: MimeUploadCapability = {
    categories: ['image', 'document', 'audio', 'video'],
    documentMimeTypes: ['application/pdf'],
  };

  it('returns undefined for undefined', () => {
    expect(getConfiguredMimeAccept(undefined, ALL)).toBeUndefined();
  });

  it('returns undefined for empty array', () => {
    expect(getConfiguredMimeAccept([], ALL)).toBeUndefined();
  });

  it('returns undefined for the built-in default supportedMimeTypes (keep provider filter)', () => {
    expect(getConfiguredMimeAccept(supportedMimeTypes, ALL)).toBeUndefined();
  });

  it("returns '' for permissive configs so the picker stays unrestricted", () => {
    expect(getConfiguredMimeAccept(convertStringsToRegex(['.*']), ALL)).toBe('');
    expect(getConfiguredMimeAccept([/^.+$/], ALL)).toBe('');
  });

  it('translates the finite Office + image allowlist from issue #14162', () => {
    const config = convertStringsToRegex([
      '^image/.*',
      '^application/pdf$',
      '^application/msword$',
      '^application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.document$',
      '^application/vnd\\.ms-excel$',
      '^application/vnd\\.openxmlformats-officedocument\\.spreadsheetml\\.sheet$',
    ]);
    const accept = toSet(getConfiguredMimeAccept(config, IMAGE_DOC));

    for (const token of [
      'image/*',
      '.pdf',
      'application/pdf',
      '.doc',
      'application/msword',
      '.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls',
      'application/vnd.ms-excel',
      '.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]) {
      expect(accept.has(token)).toBe(true);
    }
    expect(accept.has('.pptx')).toBe(false);
    expect(accept.has('audio/*')).toBe(false);
    expect(accept.has('video/*')).toBe(false);
  });

  it('translates a PowerPoint template allowlist to the template extension and MIME', () => {
    const templateMime = 'application/vnd.openxmlformats-officedocument.presentationml.template';
    const accept = toSet(
      getConfiguredMimeAccept(
        convertStringsToRegex([
          '^application/vnd\\.openxmlformats-officedocument\\.presentationml\\.template$',
        ]),
        IMAGE_DOC,
      ),
    );

    expect(accept).toEqual(new Set(['.potx', templateMime]));
  });

  it('translates an XLSB allowlist to the xlsb extension and MIME', () => {
    const xlsbMime = 'application/vnd.ms-excel.sheet.binary.macroenabled.12';
    const accept = toSet(
      getConfiguredMimeAccept(
        convertStringsToRegex([
          '^application/vnd\\.ms-excel\\.sheet\\.binary\\.macroenabled\\.12$',
        ]),
        IMAGE_DOC,
      ),
    );

    expect(accept).toEqual(new Set(['.xlsb', xlsbMime]));
  });

  it('translates an opted-in Outlook allowlist to the .msg extension and MIME', () => {
    const accept = toSet(
      getConfiguredMimeAccept(convertStringsToRegex(['^application/vnd\\.ms-outlook$']), IMAGE_DOC),
    );

    expect(accept).toEqual(new Set(['.msg', 'application/vnd.ms-outlook']));
  });

  it('emits image/* for an image-only allowlist', () => {
    const accept = toSet(getConfiguredMimeAccept([/^image\/(jpeg|png)$/], IMAGE_DOC));
    expect(accept.has('image/*')).toBe(true);
    expect(accept.has('.pdf')).toBe(false);
  });

  it('emits media wildcards for audio and video allowlists on a media-capable path', () => {
    const accept = toSet(getConfiguredMimeAccept([/^audio\/.*$/, /^video\/.*$/], ALL));
    expect(accept.has('audio/*')).toBe(true);
    expect(accept.has('video/*')).toBe(true);
  });

  it('returns undefined for a finite config with no recognized types (fall back to provider filter)', () => {
    expect(getConfiguredMimeAccept([/^application\/x-librechat-unknown$/], ALL)).toBeUndefined();
  });

  it('falls back when any configured type is unrepresentable, rather than emitting a partial accept', () => {
    expect(
      getConfiguredMimeAccept([/^application\/pdf$/, /^text\/x-python$/], IMAGE_DOC),
    ).toBeUndefined();
  });

  it('translates a fully-representable mixed pdf + audio allowlist on a media-capable path', () => {
    const accept = toSet(getConfiguredMimeAccept([/^application\/pdf$/, /^audio\/mp3$/], ALL));
    expect(accept.has('.pdf')).toBe(true);
    expect(accept.has('application/pdf')).toBe(true);
    expect(accept.has('audio/*')).toBe(true);
    expect(accept.has('video/*')).toBe(false);
    expect(accept.has('image/*')).toBe(false);
  });

  it('keeps the image upload path image-only even when the allowlist adds documents', () => {
    const config = convertStringsToRegex([
      '^image/.*',
      '^application/pdf$',
      '^application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.document$',
    ]);
    const accept = toSet(getConfiguredMimeAccept(config, IMAGE_ONLY));
    expect(accept.has('image/*')).toBe(true);
    expect(accept.has('.pdf')).toBe(false);
    expect(accept.has('.docx')).toBe(false);
  });

  it('excludes audio/video for document providers that cannot send them', () => {
    const accept = toSet(
      getConfiguredMimeAccept([/^image\/.*$/, /^application\/pdf$/, /^audio\/mp3$/], IMAGE_DOC),
    );
    expect(accept.has('image/*')).toBe(true);
    expect(accept.has('.pdf')).toBe(true);
    expect(accept.has('audio/*')).toBe(false);
  });

  it('falls back for a broad application/.* regex that reaches unrepresentable types', () => {
    expect(getConfiguredMimeAccept([/^application\/.*$/], IMAGE_DOC)).toBeUndefined();
  });

  it('restricts Bedrock document accepts to Bedrock-supported formats', () => {
    const config = convertStringsToRegex([
      '^application/pdf$',
      '^application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.document$',
      '^application/vnd\\.openxmlformats-officedocument\\.presentationml\\.presentation$',
    ]);
    const accept = toSet(getConfiguredMimeAccept(config, BEDROCK));
    expect(accept.has('.pdf')).toBe(true);
    expect(accept.has('.docx')).toBe(true);
    expect(accept.has('.pptx')).toBe(false);
    expect(
      accept.has('application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    ).toBe(false);
  });

  it('includes both .html and .htm when translating text/html', () => {
    const accept = toSet(getConfiguredMimeAccept([/^text\/html$/], BEDROCK));
    expect(accept.has('.html')).toBe(true);
    expect(accept.has('.htm')).toBe(true);
    expect(accept.has('text/html')).toBe(true);
  });

  it('restricts Google/OpenRouter documents to PDF while keeping media categories', () => {
    const config = convertStringsToRegex([
      '^image/.*$',
      '^application/pdf$',
      '^application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.document$',
      '^audio/.*$',
    ]);
    const accept = toSet(getConfiguredMimeAccept(config, GOOGLE));
    expect(accept.has('image/*')).toBe(true);
    expect(accept.has('.pdf')).toBe(true);
    expect(accept.has('audio/*')).toBe(true);
    expect(accept.has('.docx')).toBe(false);
  });

  it('translates a sampled audio subtype (audio/webm) rather than hiding it', () => {
    const accept = toSet(getConfiguredMimeAccept([/^image\/.*$/, /^audio\/webm$/], GOOGLE));
    expect(accept.has('image/*')).toBe(true);
    expect(accept.has('audio/*')).toBe(true);
  });

  it('falls back when a configured pattern matches no known MIME type', () => {
    expect(
      getConfiguredMimeAccept([/^image\/.*$/, /^audio\/x-librechat-unknown$/], GOOGLE),
    ).toBeUndefined();
  });

  it('translates a finite Excel allowlist that includes legacy MIME aliases', () => {
    const config = convertStringsToRegex([
      '^application/(vnd\\.ms-excel|msexcel|x-msexcel|x-ms-excel|x-excel|x-dos_ms_excel|xls|x-xls|vnd\\.openxmlformats-officedocument\\.spreadsheetml\\.sheet|vnd\\.ms-excel\\.sheet\\.macro[Ee]nabled\\.12)$',
    ]);
    const accept = toSet(getConfiguredMimeAccept(config, IMAGE_DOC));
    expect(accept.has('.xls')).toBe(true);
    expect(accept.has('.xlsx')).toBe(true);
    expect(accept.has('.xlsm')).toBe(true);
    expect(accept.has('application/vnd.ms-excel.sheet.macroEnabled.12')).toBe(true);
    const bedrockAccept = toSet(getConfiguredMimeAccept(config, BEDROCK));
    expect(bedrockAccept.has('.xlsx')).toBe(true);
    expect(bedrockAccept.has('.xlsm')).toBe(false);
  });

  it('offers for Bedrock what the server sends it, and nothing else', () => {
    expect(bedrockMimeTypes).toEqual(expect.arrayContaining([...bedrockDocumentMimeTypes]));
    const tokens = bedrockAccept.split(',');
    expect(tokens).toEqual(expect.arrayContaining(['text/*', '.json', '.py', '.sh', '.docx']));
    const types = tokens.map((token) =>
      token.startsWith('.') ? inferMimeType(`file${token}`, '') : token,
    );
    expect(types.filter((type) => !isBedrockDocumentOrTextType(type))).toEqual([]);
  });

  it('translates finite epub and parquet document allowlists', () => {
    const accept = toSet(
      getConfiguredMimeAccept(
        [/^application\/epub\+zip$/, /^application\/vnd\.apache\.parquet$/],
        IMAGE_DOC,
      ),
    );
    expect(accept.has('.epub')).toBe(true);
    expect(accept.has('.parquet')).toBe(true);
  });
});

describe('setFileConfigRegexCompiler (MIME pattern compiler seam)', () => {
  afterEach(() => {
    setFileConfigRegexCompiler((pattern) => new RegExp(pattern));
  });

  it('defaults to a native RegExp compiler', () => {
    const [regex] = convertStringsToRegex(['^text/']);
    expect(regex.test('text/csv')).toBe(true);
    expect(regex.test('image/png')).toBe(false);
  });

  it('routes patterns through an injected compiler', () => {
    const seen: string[] = [];
    setFileConfigRegexCompiler((pattern) => {
      seen.push(pattern);
      return { test: () => false };
    });
    const compiled = convertStringsToRegex(['application/pdf', 'text/*']);
    expect(seen).toEqual(['application/pdf', 'text/*']);
    expect(compiled.every((matcher) => matcher.test('anything') === false)).toBe(true);
  });

  it('returns a single reject-all matcher when every pattern fails to compile', () => {
    setFileConfigRegexCompiler(() => {
      throw new Error('unsupported pattern');
    });
    const compiled = convertStringsToRegex(['application/pdf', 'text/*']);
    expect(compiled).toHaveLength(1);
    expect(compiled[0].test('application/pdf')).toBe(false);
    expect(compiled[0].test('anything')).toBe(false);
  });
});

describe('mergeFileConfig clientImageResize', () => {
  it('leaves the user in control when no dynamic config is provided', () => {
    const merged = mergeFileConfig(undefined);
    expect(merged.clientImageResize?.enabled).toBe(false);
    expect(merged.clientImageResize?.enforced).toBe(false);
  });

  it('leaves the user in control when the admin config omits clientImageResize', () => {
    const merged = mergeFileConfig({ serverFileSizeLimit: 100 });
    expect(merged.clientImageResize?.enforced).toBe(false);
  });

  it('enforces an admin-enabled value', () => {
    const merged = mergeFileConfig({ clientImageResize: { enabled: true } });
    expect(merged.clientImageResize?.enabled).toBe(true);
    expect(merged.clientImageResize?.enforced).toBe(true);
  });

  it('enforces an admin-disabled value', () => {
    const merged = mergeFileConfig({ clientImageResize: { enabled: false } });
    expect(merged.clientImageResize?.enabled).toBe(false);
    expect(merged.clientImageResize?.enforced).toBe(true);
  });

  it('applies admin resize parameters without enforcing the toggle', () => {
    const merged = mergeFileConfig({
      clientImageResize: { maxWidth: 1024, maxHeight: 1024, quality: 0.8 },
    });
    expect(merged.clientImageResize?.maxWidth).toBe(1024);
    expect(merged.clientImageResize?.maxHeight).toBe(1024);
    expect(merged.clientImageResize?.quality).toBe(0.8);
    expect(merged.clientImageResize?.enforced).toBe(false);
  });
});

describe('fileConfig stt', () => {
  it('keeps stt.supportedMimeTypes when librechat.yaml is validated', () => {
    const result = fileConfigSchema.safeParse({
      stt: { supportedMimeTypes: ['^audio/(ogg|webm)$'] },
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.stt).toEqual({
      supportedMimeTypes: ['^audio/(ogg|webm)$'],
    });
  });

  it('rejects an stt MIME pattern that is not a valid regex', () => {
    const result = fileConfigSchema.safeParse({ stt: { supportedMimeTypes: ['('] } });
    expect(result.success).toBe(false);
  });

  it('replaces the default stt MIME types with the configured ones', () => {
    const merged = mergeFileConfig({ stt: { supportedMimeTypes: ['^audio/ogg$'] } });
    const types = merged.stt?.supportedMimeTypes ?? [];
    expect(merged.checkType?.('audio/ogg', types)).toBe(true);
    expect(merged.checkType?.('audio/mpeg', types)).toBe(false);
  });

  it('keeps the default stt MIME types when stt is not configured', () => {
    const merged = mergeFileConfig({ serverFileSizeLimit: 100 });
    const types = merged.stt?.supportedMimeTypes ?? [];
    expect(merged.checkType?.('audio/mpeg', types)).toBe(true);
  });
});

describe('fileConfigSchema clientImageResize', () => {
  it.each(['maxWidth', 'maxHeight'] as const)('rejects a non-positive %s', (dimension) => {
    const result = fileConfigSchema.safeParse({
      clientImageResize: { [dimension]: 0 },
    });

    expect(result.success).toBe(false);
  });
});

describe('defaultLLMDeliveryPath config merging', () => {
  it('should include defaultLLMDeliveryPath and legacyFileUploadUX in merged endpoint config', () => {
    const merged = mergeFileConfig({
      endpoints: {
        [EModelEndpoint.agents]: {
          defaultLLMDeliveryPath: {
            fallback: 'none',
            overrides: { 'image/*': 'text' },
          },
          legacyFileUploadUX: true,
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.agents,
    });
    expect(endpointConfig.defaultLLMDeliveryPath).toEqual({
      fallback: 'none',
      overrides: { 'image/*': 'text' },
    });
    expect(endpointConfig.legacyFileUploadUX).toBe(true);
  });

  it('inherits the global fallback when an endpoint supplies only overrides', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: { fallback: 'none' },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'image/*': 'provider' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(endpointConfig.defaultLLMDeliveryPath).toEqual({
      fallback: 'none',
      overrides: { 'image/*': 'provider' },
    });
  });

  it('lets an endpoint wildcard outrank a global exact override', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: {
        fallback: 'text',
        overrides: { 'image/png': 'text', 'audio/mpeg': 'none' },
      },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'image/*': 'provider' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(
      resolveDefaultLLMDeliveryPath(
        'image/png',
        endpointConfig.defaultLLMDeliveryPath,
        merged.defaultLLMDeliveryPath,
        EModelEndpoint.openAI,
      ),
    ).toBe('provider');
    expect(
      resolveDefaultLLMDeliveryPath(
        'audio/mpeg',
        endpointConfig.defaultLLMDeliveryPath,
        merged.defaultLLMDeliveryPath,
        EModelEndpoint.openAI,
      ),
    ).toBe('none');
  });

  it('keeps a global exact override the endpoint wildcard does not cover', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: { overrides: { 'image/png': 'text' } },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'audio/*': 'none' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(endpointConfig.defaultLLMDeliveryPath?.overrides?.['image/png']).toBe('text');
  });

  it('lets an endpoint exact override win inside its own wildcard family', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: { overrides: { 'image/png': 'none' } },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'image/*': 'provider', 'image/png': 'text' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(
      resolveDefaultLLMDeliveryPath(
        'image/png',
        endpointConfig.defaultLLMDeliveryPath,
        merged.defaultLLMDeliveryPath,
        EModelEndpoint.openAI,
      ),
    ).toBe('text');
  });

  it('merges override maps with the endpoint winning per key', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: {
        fallback: 'text',
        overrides: { 'image/*': 'provider', 'audio/*': 'none' },
      },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'audio/*': 'text' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(endpointConfig.defaultLLMDeliveryPath).toEqual({
      fallback: 'text',
      overrides: { 'image/*': 'provider', 'audio/*': 'text' },
    });
  });

  it('keeps an endpoint fallback ahead of inherited default overrides', () => {
    const merged = mergeFileConfig({
      endpoints: {
        default: { defaultLLMDeliveryPath: { overrides: { 'image/*': 'text' } } },
        [EModelEndpoint.openAI]: { defaultLLMDeliveryPath: { fallback: 'provider' } },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(endpointConfig.defaultLLMDeliveryPath?.overrides?.['image/*']).toBeUndefined();
    expect(endpointConfig.defaultLLMDeliveryPath?.fallback).toBe('provider');
  });

  it('lets an endpoint fallback override the global fallback', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: { fallback: 'none' },
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { fallback: 'text' },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });

    expect(endpointConfig.defaultLLMDeliveryPath?.fallback).toBe('text');
  });

  it('should merge global defaultLLMDeliveryPath into mergedConfig', () => {
    const merged = mergeFileConfig({
      defaultLLMDeliveryPath: {
        fallback: 'provider',
        overrides: { 'audio/*': 'none' },
      },
      legacyFileUploadUX: true,
    });
    expect(merged.defaultLLMDeliveryPath).toEqual({
      fallback: 'provider',
      overrides: { 'audio/*': 'none' },
    });
    expect(merged.legacyFileUploadUX).toBe(true);
  });

  it('should inherit global legacyFileUploadUX into endpoint config', () => {
    const merged = mergeFileConfig({
      legacyFileUploadUX: true,
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });
    expect(endpointConfig.legacyFileUploadUX).toBe(true);
  });

  it('should allow endpoint legacyFileUploadUX to override global legacyFileUploadUX', () => {
    const merged = mergeFileConfig({
      legacyFileUploadUX: true,
      endpoints: {
        [EModelEndpoint.openAI]: {
          legacyFileUploadUX: false,
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });
    expect(endpointConfig.legacyFileUploadUX).toBe(false);
  });

  it('should pass through endpoint defaultLLMDeliveryPath in mergeWithDefault', () => {
    const merged = mergeFileConfig({
      endpoints: {
        [EModelEndpoint.openAI]: {
          defaultLLMDeliveryPath: { overrides: { 'application/pdf': 'text' } },
        },
      },
    });
    const endpointConfig = getEndpointFileConfig({
      fileConfig: merged,
      endpoint: EModelEndpoint.openAI,
    });
    expect(endpointConfig.defaultLLMDeliveryPath?.overrides?.['application/pdf']).toBe('text');
  });

  it('should default legacyFileUploadUX to undefined when not set', () => {
    const merged = mergeFileConfig(undefined);
    expect(merged.legacyFileUploadUX).toBeUndefined();
  });
});

describe('textFallbackWithoutTools config merging', () => {
  const resolveFor = (dynamic: Parameters<typeof mergeFileConfig>[0], endpoint: string) =>
    getEndpointFileConfig({ fileConfig: mergeFileConfig(dynamic), endpoint })
      .textFallbackWithoutTools;

  it('is off unless configured', () => {
    expect(mergeFileConfig(undefined).textFallbackWithoutTools).toBeUndefined();
    expect(resolveFor(undefined, EModelEndpoint.openAI)).toBeUndefined();
    expect(resolveFor({ endpoints: { default: {} } }, EModelEndpoint.openAI)).toBeUndefined();
  });

  it('accepts the setting at the top level and on an endpoint', () => {
    expect(
      fileConfigSchema.safeParse({
        textFallbackWithoutTools: true,
        endpoints: { openAI: { textFallbackWithoutTools: false } },
      }).success,
    ).toBe(true);
    expect(fileConfigSchema.safeParse({ textFallbackWithoutTools: 'yes' }).success).toBe(false);
  });

  it('reaches an endpoint configured for it', () => {
    expect(
      resolveFor(
        { endpoints: { [EModelEndpoint.openAI]: { textFallbackWithoutTools: true } } },
        EModelEndpoint.openAI,
      ),
    ).toBe(true);
  });

  it('is inherited from the top level and from the default endpoint', () => {
    expect(resolveFor({ textFallbackWithoutTools: true }, EModelEndpoint.anthropic)).toBe(true);
    expect(
      resolveFor({ endpoints: { default: { textFallbackWithoutTools: true } } }, 'MyGateway'),
    ).toBe(true);
  });

  it('lets an endpoint turn off what it would inherit', () => {
    expect(
      resolveFor(
        {
          endpoints: {
            default: { textFallbackWithoutTools: true },
            [EModelEndpoint.openAI]: { textFallbackWithoutTools: false },
          },
        },
        EModelEndpoint.openAI,
      ),
    ).toBe(false);
  });
});

describe('text.allowWindows1252Fallback config merging', () => {
  it('defaults to true and allows disabling through YAML config', () => {
    expect(mergeFileConfig(undefined).text?.allowWindows1252Fallback).toBe(true);
    expect(
      mergeFileConfig({ text: { allowWindows1252Fallback: false } }).text?.allowWindows1252Fallback,
    ).toBe(false);
    expect(fileConfigSchema.safeParse({ text: { allowWindows1252Fallback: false } }).success).toBe(
      true,
    );
    expect(fileConfigSchema.safeParse({ text: { allowWindows1252Fallback: 'no' } }).success).toBe(
      false,
    );
  });
});

describe('agent attachment context limits', () => {
  it('keeps the turn-memory ceiling separate from agent upload storage', () => {
    expect(baseFileConfig.fileContextSizeLimit).toBe(128 * 1024 * 1024);
    expect(
      getEndpointFileConfig({ fileConfig: baseFileConfig, endpoint: EModelEndpoint.agents })
        .totalSizeLimit,
    ).toBe(512 * 1024 * 1024);
  });

  it('validates and merges an aggregate model-context size limit in MB', () => {
    expect(fileConfigSchema.safeParse({ fileContextSizeLimit: 64 }).success).toBe(true);
    expect(mergeFileConfig({ fileContextSizeLimit: 64 }).fileContextSizeLimit).toBe(
      64 * 1024 * 1024,
    );
  });

  it('validates and merges an aggregate extracted-text character limit', () => {
    expect(fileConfigSchema.safeParse({ fileContextCharLimit: 250_000 }).success).toBe(true);
    expect(mergeFileConfig({ fileContextCharLimit: 250_000 }).fileContextCharLimit).toBe(250_000);
  });
});

describe('getDocumentFileExtension', () => {
  it.each([
    ['text/markdown', '.md'],
    [' TEXT/PLAIN; charset=UTF-8', '.txt'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
    ['application/vnd.oasis.opendocument.text', '.odt'],
    ['text/csv', '.csv'],
    ['application/csv', '.csv'],
    ['text/comma-separated-values', '.csv'],
    [' TEXT/COMMA-SEPARATED-VALUES; charset=utf-8', '.csv'],
    ['application/vnd.ms-excel', '.xls'],
    ['application/msexcel', '.xls'],
    ['application/x-msexcel', '.xls'],
    ['application/x-ms-excel', '.xls'],
    ['application/x-excel', '.xls'],
    ['application/x-dos_ms_excel', '.xls'],
    ['application/xls', '.xls'],
    ['application/x-xls', '.xls'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
    ['application/vnd.ms-excel.sheet.macroEnabled.12', '.xlsm'],
    ['application/vnd.ms-excel.sheet.macroenabled.12', '.xlsm'],
    [' application/vnd.ms-excel.sheet.macroEnabled.12; charset=binary', '.xlsm'],
    ['application/vnd.ms-excel.sheet.binary.macroenabled.12', '.xlsb'],
    ['application/vnd.ms-excel.sheet.binary.macroEnabled.12', '.xlsb'],
    ['application/vnd.oasis.opendocument.spreadsheet', '.ods'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.template', '.potx'],
    ['application/vnd.ms-outlook', '.msg'],
    ['application/unknown', undefined],
    [undefined, undefined],
  ])('resolves %s', (mimeType, expected) => {
    expect(getDocumentFileExtension(mimeType)).toBe(expected);
  });
});

describe('server-effective Responses routing', () => {
  const enabled = { default: true, on: true, off: false };
  const disabled = { default: false, on: false, off: false };
  it('does not assume model defaults before policy arrives or against an older server', () => {
    expect(
      resolveEffectiveUseResponsesApi({ endpoint: EModelEndpoint.azureOpenAI, model: 'gpt-6-sol' }),
    ).toBeUndefined();
  });
  it('routes a native point release by its family until the server publishes its own policy', () => {
    const optIn = { default: false, on: true, off: false };
    const familyOnly = { 'gpt-6-sol': enabled, '*': disabled };
    const route = (endpoint: EModelEndpoint, model: string, routing: ResponsesApiRouting) =>
      resolveEffectiveUseResponsesApi({ endpoint, model, routing });
    expect(prefersResponsesApiByModel('gpt-6.1-sol')).toBe(true);
    expect(route(EModelEndpoint.openAI, 'gpt-6.1-sol', familyOnly)).toBe(true);
    // Snapshots and Azure deployments keep their existing wildcard-only inheritance.
    expect(route(EModelEndpoint.openAI, 'gpt-6.1-sol-2026-10-01', familyOnly)).toBe(false);
    expect(route(EModelEndpoint.azureOpenAI, 'gpt-6.1-sol', familyOnly)).toBe(false);
    expect(
      route(EModelEndpoint.azureOpenAI, 'gpt-6.1-sol-2026-10-01', {
        ...familyOnly,
        'gpt-6-sol-*': enabled,
      }),
    ).toBe(true);
    expect(
      resolveEffectiveUseResponsesApi({
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-6.1-sol',
        routing: { ...familyOnly, 'gpt-6.1-sol': optIn },
      }),
    ).toBe(false);
  });
  it.each([EModelEndpoint.openAI, EModelEndpoint.azureOpenAI])(
    'uses a Terra release snapshot wildcard only when the family policy is absent on %s',
    (endpoint) => {
      const model = 'gpt-6.1-terra-2026-10-26';
      const route = (routing: ResponsesApiRouting) =>
        resolveEffectiveUseResponsesApi({ endpoint, model, routing });
      expect(route({ 'gpt-6.1-terra-*': enabled, '*': disabled })).toBe(true);
      expect(route({ 'gpt-6.1-terra': enabled, '*': disabled })).toBe(false);
      expect(route({ 'gpt-6-terra-*': disabled, 'gpt-6.1-terra-*': enabled })).toBe(false);
      expect(route({ [model]: disabled, 'gpt-6.1-terra-*': enabled })).toBe(false);
      expect(route({ '*': disabled })).toBe(false);
    },
  );
  it('preserves the existing Sol family wildcard precedence', () => {
    expect(
      resolveEffectiveUseResponsesApi({
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-6.1-sol-2026-10-01',
        routing: { 'gpt-6-sol-*': disabled, 'gpt-6.1-sol-*': enabled },
      }),
    ).toBe(false);
  });
  it('uses native snapshot policy but does not invent an Azure deployment', () => {
    const routing = { 'gpt-6-sol': enabled, 'gpt-6-sol-*': enabled, '*': disabled };
    expect(
      resolveEffectiveUseResponsesApi({
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-6-sol-2026-09-22',
        routing,
      }),
    ).toBe(true);
    expect(
      resolveEffectiveUseResponsesApi({
        endpoint: EModelEndpoint.azureOpenAI,
        model: 'gpt-6-sol-2026-09-22',
        routing: { 'gpt-6-sol': enabled, '*': disabled },
      }),
    ).toBe(false);
  });
  it('leaves custom provider selections alone rather than inferring native support', () => {
    expect(
      resolveEffectiveUseResponsesApi({
        endpoint: EModelEndpoint.custom,
        model: 'gpt-6-sol',
        routing: { 'gpt-6-sol': enabled },
      }),
    ).toBeUndefined();
  });
});

it('inherits environment-based Azure snapshot policy only when the server advertises a family wildcard', () => {
  const routing = { 'gpt-6-sol-*': { default: true, on: true, off: false } };
  expect(
    resolveEffectiveUseResponsesApi({
      endpoint: EModelEndpoint.azureOpenAI,
      model: 'gpt-6-sol-2026-09-22',
      routing,
    }),
  ).toBe(true);
});
it('selects web-search routing without changing stored route selection', () => {
  const routing = {
    'gpt-6-sol': {
      default: false,
      on: true,
      off: false,
      withWebSearch: { default: true, on: true, off: true },
    },
  };
  expect(
    resolveEffectiveUseResponsesApi({
      endpoint: EModelEndpoint.azureOpenAI,
      model: 'gpt-6-sol',
      value: false,
      webSearch: true,
      routing,
    }),
  ).toBe(true);
  expect(
    resolveEffectiveUseResponsesApi({
      endpoint: EModelEndpoint.azureOpenAI,
      model: 'gpt-6-sol',
      value: false,
      routing,
    }),
  ).toBe(false);
});

describe('mergeFileConfig memoization', () => {
  it('returns the same instance for the same dynamic object and for undefined', () => {
    const dynamic = fileConfigSchema.parse({ serverFileSizeLimit: 5 });
    expect(mergeFileConfig(dynamic)).toBe(mergeFileConfig(dynamic));
    expect(mergeFileConfig(undefined)).toBe(mergeFileConfig(undefined));
    expect(mergeFileConfig(fileConfigSchema.parse({ serverFileSizeLimit: 5 }))).not.toBe(
      mergeFileConfig(dynamic),
    );
  });

  it('clears the cache when the regex compiler is swapped', () => {
    const dynamic = fileConfigSchema.parse({ serverFileSizeLimit: 5 });
    const before = mergeFileConfig(dynamic);
    const beforeStatic = mergeFileConfig(undefined);
    setFileConfigRegexCompiler((pattern) => new RegExp(pattern));
    expect(mergeFileConfig(dynamic)).not.toBe(before);
    expect(mergeFileConfig(undefined)).not.toBe(beforeStatic);
  });
});

describe('retained file cleanup', () => {
  it('enables cleanup when the setting is omitted', () => {
    expect(mergeFileConfig(undefined).retainedFileCleanup).toBe(true);
    expect(mergeFileConfig({}).retainedFileCleanup).toBe(true);
  });

  it('respects an explicit setting', () => {
    expect(mergeFileConfig({ retainedFileCleanup: true }).retainedFileCleanup).toBe(true);
    expect(mergeFileConfig({ retainedFileCleanup: false }).retainedFileCleanup).toBe(false);
  });
});

describe('vector erasure rollout and concurrency settings', () => {
  it('leaves ownership trust disabled until an operator sets the post-upgrade cutoff', () => {
    expect(mergeFileConfig(undefined).vectorOwnershipTrackingStart).toBeUndefined();
    expect(mergeFileConfig(undefined).vectorDeletionConcurrency).toBe(4);
    const config = fileConfigSchema.parse({
      vectorOwnershipTrackingStart: '2026-10-26T21:00:00.000Z',
      vectorDeletionConcurrency: 2,
    });
    expect(mergeFileConfig(config)).toEqual(expect.objectContaining(config));
  });
  it.each(['not-a-date', '', '2026-10-26'])(
    'rejects a non-UTC rollout cutoff: %j',
    (vectorOwnershipTrackingStart) => {
      expect(fileConfigSchema.safeParse({ vectorOwnershipTrackingStart }).success).toBe(false);
    },
  );
  it.each([0, -1, 1.5, 17])(
    'rejects unsafe namespace concurrency: %s',
    (vectorDeletionConcurrency) => {
      expect(fileConfigSchema.safeParse({ vectorDeletionConcurrency }).success).toBe(false);
    },
  );
});

describe('time until an unanswered search upload counts as finished', () => {
  it('defaults to a day and accepts an override', () => {
    expect(mergeFileConfig(undefined).vectorUploadSettleHours).toBe(24);
    const config = fileConfigSchema.parse({ vectorUploadSettleHours: 0.5 });
    expect(mergeFileConfig(config).vectorUploadSettleHours).toBe(0.5);
  });
  it.each([0, -1, '24'])('rejects %p', (vectorUploadSettleHours) => {
    expect(fileConfigSchema.safeParse({ vectorUploadSettleHours }).success).toBe(false);
  });
});

describe('file deletion retry limit', () => {
  it('defaults to five automatic retries and accepts an override', () => {
    expect(mergeFileConfig(undefined).deletionRetryLimit).toBe(5);
    const config = fileConfigSchema.parse({ deletionRetryLimit: 3 });
    expect(mergeFileConfig(config).deletionRetryLimit).toBe(3);
  });

  it.each([0, -1, 1.5, '5'])('rejects invalid retry limit %s', (deletionRetryLimit) => {
    expect(fileConfigSchema.safeParse({ deletionRetryLimit }).success).toBe(false);
  });
});
