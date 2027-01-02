import {
  unwrapData,
  parseOutput,
  flattenObject,
  extractMetrics,
  parseErrorMessage,
} from '../output';

describe('parseOutput', () => {
  it('finds an error at the top', () => {
    const result = parseOutput('{"error":"something failed"}');
    expect(result.error).toBe(true);
    expect(result.errorMessage).toBe('something failed');
  });

  it('finds an error in the status', () => {
    const result = parseOutput('{"result":{"status":"error","message":"bad request"}}');
    expect(result.error).toBe(true);
    expect(result.errorMessage).toBe('bad request');
  });

  it('takes `error: false` for no error', () => {
    expect(parseOutput('{"error":false,"data":[{"id":1}]}').error).toBe(false);
  });

  it('reads rows and what the query cost from `data`', () => {
    const result = parseOutput(
      '{"result":{"data":[{"id":1,"name":"test"}],"rows":1,"statistics":{"elapsed":0.001,"rows_read":1,"bytes_read":10}}}',
    );
    expect(result.error).toBe(false);
    expect(result.rows).toEqual([{ id: 1, name: 'test' }]);
    expect(result.metrics).toEqual({ elapsed: 0.001, rowsRead: 1, bytesRead: 10, totalRows: 1 });
  });

  it('reads costs and leaves out a malformed entry', () => {
    const cost = {
      date: '2026-01-01',
      totalCHC: 10.5,
      entityName: 'Orders',
      entityType: 'service',
      entityId: 'abc',
      metrics: { computeCHC: 5 },
    };
    const result = parseOutput(
      JSON.stringify({ result: { grandTotalCHC: 99, costs: [cost, { date: '2026-01-02' }] } }),
    );
    expect(result.costs).toEqual([cost]);
  });

  it('reads one flat record as a row', () => {
    const result = parseOutput('{"result":{"status":"success","id":"abc","name":"test"}}');
    expect(result.rows).toEqual([{ id: 'abc', name: 'test' }]);
  });

  it('reads a nested record as dotted fields', () => {
    const result = parseOutput('{"result":{"status":"success","id":"abc","tier":{"memory":8}}}');
    expect(result.rows).toBeUndefined();
    expect(result.keyValue).toEqual({ id: 'abc', 'tier.memory': 8 });
  });

  it('reads a list of plain values as rows of one column', () => {
    expect(parseOutput('["default","system"]').rows).toEqual([
      { value: 'default' },
      { value: 'system' },
    ]);
  });

  it('reads empty data as no rows, not as one empty record', () => {
    const result = parseOutput('{"result":{"data":[],"rows":0,"statistics":{"elapsed":0.001}}}');
    expect(result.error).toBe(false);
    expect(result.rows).toEqual([]);
    expect(result.metrics?.totalRows).toBe(0);
  });

  it('puts tuples under their columns and counts them', () => {
    const result = parseOutput(
      '{"result":{"columns":["name","age"],"rows":[["alice",30],["bob",25]]}}',
    );
    expect(result.rows).toEqual([
      { name: 'alice', age: 30 },
      { name: 'bob', age: 25 },
    ]);
    expect(result.metrics?.totalRows).toBe(2);
    expect(parseOutput('{"result":{"columns":["name"],"rows":[]}}').rows).toEqual([]);
  });

  it('keeps the output as formatted text', () => {
    expect(parseOutput('{"result":{"status":"success","id":"abc"}}').raw).toContain('"id": "abc"');
  });

  it('keeps rows that are not all records as text instead of failing on them', () => {
    const result = parseOutput('[{"id":1},null]');
    expect(result.rows).toBeUndefined();
    expect(result.error).toBe(false);
  });

  it.each([
    ['{"error":"boom","query":"SELECT 1"}', undefined, { error: true, errorMessage: 'boom' }],
    ['{"error":"boom","query_id":"q"}', undefined, { error: true, errorMessage: 'boom' }],
    ['{"error":"boom","data":[]}', undefined, { error: true, errorMessage: 'boom' }],
    ['{"error":"boom","rows":0}', undefined, { error: true, errorMessage: 'boom' }],
    [
      '{"result":{"status":"error","message":"x","query_id":"q"}}',
      undefined,
      { error: true, errorMessage: 'x' },
    ],
    ['{"status":"error","message":"x","query":"q"}', undefined, { error: true, errorMessage: 'x' }],
    ['{"data":[{"id":1}],"error":"partial"}', undefined, { error: true, errorMessage: 'partial' }],
    ['{"error":"x","status":"ok"}', undefined, { error: true, errorMessage: 'x' }],
    [
      '{"id":1,"error":"timeout","status":"error","message":"retrying"}',
      undefined,
      { error: true, errorMessage: 'timeout' },
    ],
    [
      '{"error":{"code":60,"message":"Table missing"}}',
      undefined,
      { error: true, errorMessage: '60: Table missing' },
    ],
    [
      '{"result":{"error":{"code":60,"message":"Table missing"}}}',
      undefined,
      { error: true, errorMessage: '60: Table missing' },
    ],
    [
      '{"error":["bad column","bad type"]}',
      undefined,
      { error: true, errorMessage: 'bad column\nbad type' },
    ],
    ['{"error":{}}', undefined, { error: true, errorMessage: undefined }],
    ['{"status":"error","message":""}', undefined, { error: true, errorMessage: undefined }],
    ['{"error":null,"data":[{"id":1}]}', undefined, { error: false }],
    ['{"error":[],"data":[{"id":1}]}', undefined, { error: false }],
    ['[{"error":"timeout","status":"error","message":"retrying"}]', undefined, { error: false }],
    ['{"error":5}', undefined, { error: false, rows: [{ error: 5 }] }],
    ['{"result":{"error":5}}', undefined, { error: false, rows: [{ error: 5 }] }],
    ['{"id":1,"error":{"code":1,"message":"x"}}', undefined, { error: false }],
    [
      '[{"name":"a","n":1},{"name":"b","n":2}]',
      { failed: true },
      { error: true, errorMessage: undefined },
    ],
    [
      '{"result":{"id":"s1","name":"prod","state":"running"}}',
      { failed: true },
      { error: true, errorMessage: undefined },
    ],
    [
      '{"name":"prod","title":"Main","type":"service"}',
      { failed: true },
      { error: true, errorMessage: undefined },
    ],
    [
      '{"code":497,"detail":"Denied"}',
      { failed: true },
      { error: true, errorMessage: '497: Denied' },
    ],
    ['{"error":5}', { failed: true }, { error: true, errorMessage: '5' }],
    ['Connection refused', { failed: true }, { error: true, errorMessage: 'Connection refused' }],
  ])('classifies error shapes and failed outputs: %s', (input, options, expected) => {
    expect(parseOutput(input, options)).toMatchObject(expected);
  });

  it('keeps 64-bit integer digits and avoids zero-column rows for empty objects', () => {
    const big = parseOutput('[{"id":18446744073709551615,"signed":-9223372036854775808}]');
    expect(big.rows).toEqual([{ id: '18446744073709551615', signed: '-9223372036854775808' }]);
    expect(parseOutput('[{}]').rows).toBeUndefined();
  });

  describe('text that is not JSON', () => {
    it('is unknown, not a success', () => {
      const result = parseOutput('not json but has error in it');
      expect(result.error).toBe(false);
      expect(result.unknown).toBe(true);
    });

    it('is a service that is idle when it says so', () => {
      const result = parseOutput('Service is currently idle, waking up...');
      expect(result.error).toBe(false);
      expect(result.unknown).toBeUndefined();
      expect(result.idleMessage).toBe('Service is currently idle, waking up...');
    });

    it('is an error when it begins with "failed to", with what failed', () => {
      const result = parseOutput('failed to fetch services: timeout');
      expect(result.error).toBe(true);
      expect(result.unknown).toBeUndefined();
      expect(result.failedAction).toBe('fetch services');
      expect(parseOutput('Failed to connect').failedAction).toBe('');
    });
  });

  describe('text blocks of an MCP result', () => {
    const block = (text: string, extra = {}) => ({ type: 'text', text, ...extra });

    it('are read for what they hold', () => {
      const inner = JSON.stringify([{ name: 'alice', age: 30 }]);
      expect(parseOutput(JSON.stringify([block(inner)])).rows).toEqual([
        { name: 'alice', age: 30 },
      ]);
    });

    it('are joined first', () => {
      const result = parseOutput(
        JSON.stringify([
          block('{"result":{"columns":["name"],'),
          block('"rows":[["alice"],["bob"]]}}'),
        ]),
      );
      expect(result.rows).toEqual([{ name: 'alice' }, { name: 'bob' }]);
    });

    it('may carry annotations and metadata', () => {
      const inner = JSON.stringify([{ name: 'alice' }]);
      const extra = { _meta: { trace: 'abc' }, annotations: { audience: ['user'] } };
      expect(parseOutput(JSON.stringify([block(inner, extra)])).rows).toEqual([{ name: 'alice' }]);
    });

    it('are told from rows with columns of the same names', () => {
      const texts = [
        { id: 1, text: 'hello' },
        { id: 2, text: 'world' },
      ];
      expect(parseOutput(JSON.stringify(texts)).rows).toEqual(texts);
      const typed = [block('first', { id: 1 }), block('second', { id: 2 })];
      expect(parseOutput(JSON.stringify(typed)).rows).toEqual(typed);
    });

    it.each([
      [
        'empty content with structuredContent',
        { isError: false, content: [], structuredContent: { data: [{ id: 1 }] } },
        { error: false, rows: [{ id: 1 }] },
      ],
      [
        'blank text block with structuredContent',
        { isError: false, content: [block('')], structuredContent: { data: [{ id: 1 }] } },
        { error: false, rows: [{ id: 1 }] },
      ],
      [
        'whitespace text block with structuredContent',
        { isError: false, content: [block('   \n ')], structuredContent: { data: [{ id: 1 }] } },
        { error: false, rows: [{ id: 1 }] },
      ],
      [
        'isError true with structured error',
        {
          isError: true,
          content: [],
          structuredContent: { error: { code: 60, message: 'Table missing' } },
        },
        { error: true, errorMessage: '60: Table missing' },
      ],
      [
        'text and structuredContent both present (text wins)',
        {
          isError: false,
          content: [block('[{"id":2}]')],
          structuredContent: { data: [{ id: 1 }] },
        },
        { error: false, rows: [{ id: 2 }] },
      ],
      [
        'neither text nor structuredContent',
        { isError: false, content: [] },
        { error: false, unknown: true, raw: '' },
      ],
    ])('handles MCP result envelopes: %s', (_label, payload, expected) => {
      expect(parseOutput(JSON.stringify(payload))).toMatchObject(expected);
    });
  });
});

describe('the errors LibreChat writes itself', () => {
  it.each([
    ['Error: [run_select_query] tool call failed: Unknown table', 'Unknown table'],
    ['Error processing tool: connection refused', 'Error processing tool: connection refused'],
    ['Error: "query" is required\n Please fix your mistakes.', 'Error: "query" is required'],
    [
      'Error: [get_service] tool call failed: {"status":404,"error":"No such service"}',
      '404: No such service',
    ],
  ])('are errors here too: %s', (text, errorMessage) => {
    expect(parseOutput(text)).toEqual({ error: true, errorMessage, raw: text });
    const blocks = JSON.stringify([{ type: 'text', text }]);
    expect(parseOutput(blocks)).toMatchObject({ error: true, errorMessage });
  });

  it('still say that a service is idle', () => {
    const text = 'Error: [run_select_query] tool call failed: Service is currently idle, waking up';
    expect(parseOutput(text).idleMessage).toContain('currently idle');
  });
});

describe('parseErrorMessage', () => {
  it('takes the message out of a JSON body, with its status', () => {
    expect(
      parseErrorMessage('HTTP 400: {"error":"BAD_REQUEST: fromDate is required","status":400}'),
    ).toBe('400: BAD_REQUEST: fromDate is required');
  });

  it('keeps a message without a readable body', () => {
    expect(parseErrorMessage('plain error')).toBe('plain error');
    expect(parseErrorMessage('HTTP 500: {invalid json}')).toBe('HTTP 500: {invalid json}');
  });
});

describe('unwrapData', () => {
  it('prefers `data`, also when it is empty', () => {
    expect(unwrapData({ data: [{ id: 1 }], meta: [{ name: 'id' }] })).toEqual([{ id: 1 }]);
    expect(unwrapData({ data: [], rows: 0 })).toEqual([]);
  });

  it('takes the only list when little else is beside it', () => {
    expect(unwrapData({ status: 'success', items: [{ id: 1 }] })).toEqual([{ id: 1 }]);
  });

  it('keeps a record that has a list among its fields', () => {
    const record = { id: 'abc', name: 'test', region: 'us', endpoints: [{ host: 'x' }] };
    expect(unwrapData(record)).toBe(record);
  });
});

describe('flattenObject', () => {
  it('joins nested names with a dot and keeps lists', () => {
    expect(flattenObject({ a: { b: 1, c: 2 }, tags: [1, 2] })).toEqual({
      'a.b': 1,
      'a.c': 2,
      tags: [1, 2],
    });
  });

  it('leaves out what the card shows elsewhere', () => {
    expect(flattenObject({ statistics: { elapsed: 1 }, rows: 5, name: 'test' })).toEqual({
      name: 'test',
    });
  });
});

describe('extractMetrics', () => {
  it('reads the statistics and the number of rows', () => {
    expect(
      extractMetrics({
        statistics: { elapsed: 0.5, rows_read: 100, bytes_read: 1000 },
        rows: 50,
      }),
    ).toEqual({ elapsed: 0.5, rowsRead: 100, bytesRead: 1000, totalRows: 50 });
  });

  it('finds none without either, and takes no list of rows for their number', () => {
    expect(extractMetrics({ name: 'test' })).toBeUndefined();
    expect(extractMetrics({ rows: [[1]] })).toBeUndefined();
  });
});
