import { configSchema } from '../src/config';

const parse = (value: string) =>
  configSchema.safeParse({
    version: '1.3.0',
    interface: { marketplace: { categories: { list: [{ value }] } } },
  });

describe('interface.marketplace.categories', () => {
  it('keeps the value as typed, without the spaces around it', () => {
    const result = parse('  R&D / QA ');
    expect(result.data?.interface?.marketplace?.categories?.list).toEqual([{ value: 'R&D / QA' }]);
  });

  it.each(['   ', 'All', 'promoted', 'review', '..', 'x'.repeat(65)])('refuses %j', (value) => {
    expect(parse(value).success).toBe(false);
  });
});
