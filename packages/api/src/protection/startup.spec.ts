import { logger } from '@librechat/data-schemas';
import { filtersConfigSchema } from 'librechat-data-provider';
import { checkFilterActions, checkMessageFilterNames } from './startup';

const check = (filters: object) => checkFilterActions(filtersConfigSchema.parse(filters));

describe('checkFilterActions', () => {
  let warn: jest.SpyInstance;
  let info: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  it('warns once for each source where redact can only block', () => {
    check({
      files: { pii: { action: 'redact' } },
      toolArguments: { pii: { action: 'redact', fields: ['output'] } },
      prompts: { pii: { action: 'block' } },
      memories: { pii: { action: 'audit' } },
      skills: { pii: {} },
    });
    expect(
      warn.mock.calls.map(([message]) => /`filters\.\w+\.pii`/.exec(String(message))?.[0]),
    ).toEqual(['`filters.files.pii`', '`filters.toolArguments.pii`']);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([[undefined], [['text', 'quote']]])(
    'says what redact covers in messages with the fields %j',
    (fields) => {
      check({ messages: { pii: { action: 'redact', fields } } });
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('warns for messages when the text is not among the fields', () => {
    check({ messages: { pii: { action: 'redact', fields: ['quote'] } } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without the field `text`'));
    expect(info).not.toHaveBeenCalled();
  });

  it('says nothing without a pattern, a filter or a configuration', () => {
    check({ files: { pii: { action: 'redact', starterPatterns: [] } } });
    check({ messages: { unattributedAssistantContent: 'inspect' } });
    checkFilterActions(undefined);
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe('checkMessageFilterNames', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  it('names unknown patterns and the valid ones', () => {
    checkMessageFilterNames({ pii: { starterPatterns: ['sk_prefix', 'emial_address'] } });
    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0];
    expect(message).toContain('find nothing: "emial_address". Valid names: sk_prefix,');
    expect(message).toContain('email_address');
  });

  it.each([
    [undefined],
    [{}],
    [{ pii: {} }],
    [{ pii: { starterPatterns: [] } }],
    [{ pii: { starterPatterns: ['sk_prefix', 'email_address'] } }],
  ])('says nothing about %j', (filter) => {
    checkMessageFilterNames(filter);
    expect(warn).not.toHaveBeenCalled();
  });
});
