import { buildWebSearchContext, buildWebSearchDynamicContext, setWebSearchContext } from './web';

describe('web search context', () => {
  it('keeps static context free of volatile date replacements', () => {
    const context = buildWebSearchContext();

    expect(context).toContain('web_search');
    expect(context).not.toContain('NOW');
    expect(context).not.toContain('{{iso_datetime}}');
  });

  it('guides the model to answer directly when a search is not warranted', () => {
    const context = buildWebSearchContext();

    expect(context).toContain('respond directly without searching');
    expect(context).toContain('current, real-time, or otherwise beyond your own knowledge');
  });

  it('builds dynamic context from the supplied conversation anchor', () => {
    const context = buildWebSearchDynamicContext('2024-01-02T03:04:05.000Z');
    const secondContext = buildWebSearchDynamicContext('2024-01-02T03:04:05.000Z');

    expect(context).toBe(
      '# `web_search` Runtime Context\nConversation Date & Time: 2024-01-02T03:04:05.000Z',
    );
    expect(secondContext).toBe(context);
  });
});

describe('setWebSearchContext', () => {
  const config = { endpoints: { agents: { promptCache: { stableContext: true } } } };
  const build = (times: { turnStartedAt: number; conversationCreatedAt?: string }) => {
    const [fixed, dated]: Record<string, string>[] = [{}, {}];
    setWebSearchContext({ config, body: { timezone: 'UTC' }, ...times }, fixed, dated);
    return { fixed: fixed.web_search, dated: dated.web_search };
  };
  const morning = Date.parse('2024-01-02T03:04:05.000Z');
  const minutesLater = morning + 5 * 60_000;

  it('dates a conversation by its start with a stable context', () => {
    const { fixed, dated } = build({
      turnStartedAt: minutesLater,
      conversationCreatedAt: new Date(morning).toISOString(),
    });
    expect(fixed).toBe(buildWebSearchContext());
    expect(dated).toBe(buildWebSearchDynamicContext(morning));
  });

  it('gives a run without a conversation the day, the same on every request of that day', () => {
    const context = build({ turnStartedAt: morning });
    expect(context.fixed).toContain('2024-01-02');
    expect(context.dated).toBeUndefined();
    expect(build({ turnStartedAt: minutesLater })).toEqual(context);
  });
});
