jest.mock('../connect', () => jest.fn().mockResolvedValue(true));
jest.mock('~/db/models', () => ({}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  createInsightsIndexes: jest.fn().mockResolvedValue(),
  findMissingInsightsIndexes: jest.fn().mockResolvedValue([]),
  backfillInsightsAttribution: jest.fn().mockResolvedValue({ processed: 0, updated: 0 }),
}));

describe('Insights migration script', () => {
  const argv = process.argv;

  beforeEach(() => {
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.argv = argv;
    delete process.env.npm_config_dry_run;
    jest.restoreAllMocks();
  });

  async function run(args) {
    const schemas = require('@librechat/data-schemas');
    const exited = new Promise((resolve) => {
      jest.spyOn(process, 'exit').mockImplementation(resolve);
    });
    process.argv = ['node', 'migrate-insights.js', ...args];
    require('../migrate-insights');
    return { code: await exited, schemas };
  }

  it('previews without writing when npm takes the dry-run flag itself', async () => {
    process.env.npm_config_dry_run = 'true';

    const { code, schemas } = await run([]);

    expect(code).toBe(0);
    expect(schemas.createInsightsIndexes).not.toHaveBeenCalled();
    expect(schemas.backfillInsightsAttribution).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ apply: false }),
    );
  });

  it('builds the indexes and applies the backfill without the flag', async () => {
    const { code, schemas } = await run([]);

    expect(code).toBe(0);
    expect(schemas.createInsightsIndexes).toHaveBeenCalled();
    expect(schemas.backfillInsightsAttribution).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ apply: true }),
    );
  });
});
