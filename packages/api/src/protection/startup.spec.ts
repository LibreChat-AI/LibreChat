import { logger } from '@librechat/data-schemas';
import { filtersConfigSchema } from 'librechat-data-provider';
import { checkFilterActions } from './startup';

const check = (filters: object) => checkFilterActions(filtersConfigSchema.parse(filters));

describe('checkFilterActions', () => {
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  const info = jest.spyOn(logger, 'info').mockImplementation(() => logger);

  beforeEach(() => jest.clearAllMocks());
  afterAll(() => jest.restoreAllMocks());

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
