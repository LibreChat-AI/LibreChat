import { readHeaderParameters, toParameterHeaders } from './parameters';

const mark = (header: unknown, type = 'string') => ({ type, 'x-mcp-header': header });
const schema = (properties: object, extra = {}) => ({ type: 'object', properties, ...extra });

describe('readHeaderParameters', () => {
  it('finds none in an ordinary schema, however unusual', () => {
    expect(readHeaderParameters(undefined)).toEqual([]);
    expect(readHeaderParameters(true)).toEqual([]);
    expect(
      readHeaderParameters({
        ...schema({ any: true, list: { prefixItems: [{ type: 'string' }], items: false } }),
        $defs: { node: { anyOf: [{ $ref: '#/$defs/node' }, { type: 'null' }] } },
      }),
    ).toEqual([]);
  });

  it('finds the marked arguments at any depth', () => {
    const read = readHeaderParameters(
      schema({ tenant: mark('Tenant'), place: schema({ region: mark('Region') }) }),
    );
    expect(read).toHaveLength(2);
    expect(read).toEqual(
      expect.arrayContaining([
        { header: 'Mcp-Param-Tenant', path: ['tenant'] },
        { header: 'Mcp-Param-Region', path: ['place', 'region'] },
      ]),
    );
  });

  it('refuses schemas that cannot be scanned within the depth or work limit', () => {
    let deep = schema({ leaf: mark('Leaf') });
    for (let i = 0; i < 65; i++) deep = schema({ layer: deep });
    expect(readHeaderParameters(deep)).toBeNull();
    expect(
      readHeaderParameters(
        schema(
          Object.fromEntries(
            Array.from({ length: 10_001 }, (_, i) => [`field${i}`, { type: 'string' }]),
          ),
        ),
      ),
    ).toBeNull();
  });

  it('does not take an argument or a value for a mark', () => {
    expect(readHeaderParameters(schema({ 'x-mcp-header': { type: 'string' } }))).toEqual([]);
    expect(
      readHeaderParameters(schema({ a: { type: 'object', default: { 'x-mcp-header': 'A' } } })),
    ).toEqual([]);
  });

  it.each([
    ['an empty name', schema({ a: mark('') })],
    ['a name that is no text', schema({ a: mark(1) })],
    ['a line break in the name', schema({ a: mark('A\r\nCookie') })],
    ['a colon in the name', schema({ a: mark('A:') })],
    ['a number', schema({ a: mark('A', 'number') })],
    ['an object', schema({ a: mark('A', 'object') })],
    ['the same name twice', schema({ a: mark('Name'), b: mark('name') })],
    ['the arguments as a whole', { ...schema({}), 'x-mcp-header': 'A' }],
    ['a value in a list', schema({ a: { type: 'array', items: schema({ b: mark('B') }) } })],
    ['one of several forms', schema({ a: { anyOf: [mark('A'), { type: 'null' }] } })],
    ['a shared definition', schema({}, { $defs: { a: schema({ b: mark('B') }) } })],
  ])('refuses a mark on %s', (_name, input) => {
    expect(readHeaderParameters(input)).toBeNull();
  });
});

describe('toParameterHeaders', () => {
  const read = (value: unknown) =>
    toParameterHeaders([{ header: 'Mcp-Param-A', path: ['a'] }], { a: value })['Mcp-Param-A'];

  it.each([
    ['text', 'eu-west', 'eu-west'],
    ['a number', 42, '42'],
    ['a switch', false, 'false'],
    ['umlauts', 'Köln', '=?base64?S8O2bG4=?='],
    ['a line break', 'a\r\nCookie: b', '=?base64?YQ0KQ29va2llOiBi?='],
    ['spaces at the edge', ' a', '=?base64?IGE=?='],
    ['empty text', '', '=?base64??='],
    ['text that looks encoded', '=?base64?YQ==?=', '=?base64?PT9iYXNlNjQ/WVE9PT89?='],
  ])('writes %s', (_name, value, header) => {
    expect(read(value)).toBe(header);
  });

  it.each([[undefined], [null], [1.5], [{}], [[1]]])('leaves out %p', (value) => {
    expect(read(value)).toBeUndefined();
  });

  it('reads nested arguments, and none that an object only inherits', () => {
    const parameters = [
      { header: 'Mcp-Param-Region', path: ['place', 'region'] },
      { header: 'Mcp-Param-Name', path: ['constructor', 'name'] },
    ];
    expect(toParameterHeaders(parameters, { place: { region: 'eu' } })).toEqual({
      'Mcp-Param-Region': 'eu',
    });
    expect(toParameterHeaders(parameters, undefined)).toEqual({});
  });
});
