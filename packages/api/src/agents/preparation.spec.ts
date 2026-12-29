import { logger } from '@librechat/data-schemas';
import { createToolPreparation } from './preparation';

const VALUE = 'made-up-value-4711';

function failure(): Error {
  return new Error(`Refused ${VALUE}`, { cause: new Error(`Sent ${VALUE}`) });
}

describe('createToolPreparation', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each<[string, (batch: ReturnType<typeof createToolPreparation>) => Promise<unknown>]>([
    ['one tool', (batch) => batch.prepare(['bash_tool'], () => Promise.reject(failure()))],
    [
      'an action',
      (batch) =>
        batch.actionTools(
          ['bash_tool'],
          () => ({}),
          () => Promise.reject(failure()),
        ),
    ],
    [
      'loaded tools',
      (batch) => batch.regular(() => Promise.reject(failure()), { tools: ['bash_tool'] }),
    ],
  ])('tells neither the model nor the log what the error of %s says', async (_name, prepare) => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const batch = createToolPreparation();

    await prepare(batch);

    expect([...batch.unavailable]).toEqual([
      ['bash_tool', 'The tool could not be prepared. This tool was not run.'],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(VALUE);
  });
});
