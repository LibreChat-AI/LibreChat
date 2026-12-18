import {
  MCPAppBudgetError,
  MCPAppOperationBudget,
  assertMCPAppResultFits,
  getMCPAppOperationLimits,
  guardMCPAppSSEEvents,
} from './budget';

const limits = { maxBytes: 4 * 1024 * 1024, timeoutMs: 30_000, maxActive: 16 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('MCP App operation limits', () => {
  it('uses the injected validated limits or defaults without consulting process state', () => {
    expect(getMCPAppOperationLimits()).toEqual(limits);
    expect(getMCPAppOperationLimits({ ...limits, maxBytes: 64 })).toEqual({
      ...limits,
      maxBytes: 64,
    });
  });

  it('rejects App JSON larger than the configured serialized UTF-8 limit', () => {
    const small = { ...limits, maxBytes: 12 };
    expect(() => assertMCPAppResultFits({ text: '😀' }, small)).toThrow(MCPAppBudgetError);
    expect(() => assertMCPAppResultFits({ text: '😀' }, small)).toThrow('too large');
    expect(() => assertMCPAppResultFits({ text: 'a' }, small)).not.toThrow();
  });

  it('admits at most one live operation with zero pending waiters, releasing on settlement', async () => {
    const limited = { ...limits, maxActive: 1 };
    const budget = new MCPAppOperationBudget();
    const pending = deferred<string>();
    const first = budget.run(new AbortController().signal, () => pending.promise, limited);
    await expect(
      budget.run(new AbortController().signal, async () => 'second', limited),
    ).rejects.toMatchObject({ status: 503, code: 'mcp_app_capacity' });
    pending.resolve('first');
    await expect(first).resolves.toBe('first');
    await expect(
      budget.run(new AbortController().signal, async () => 'third', limited),
    ).resolves.toBe('third');
  });

  it('holds an aborted work slot until the underlying operation actually settles', async () => {
    const limited = { ...limits, maxActive: 1 };
    const budget = new MCPAppOperationBudget();
    const abort = new AbortController();
    const pending = deferred<string>();
    const first = budget.run(abort.signal, () => pending.promise, limited);
    abort.abort(new Error('client left'));
    await expect(first).rejects.toThrow('client left');
    await expect(
      budget.run(new AbortController().signal, async () => 'not yet', limited),
    ).rejects.toMatchObject({ status: 503 });
    pending.reject(new Error('late failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(
      budget.run(new AbortController().signal, async () => 'ready', limited),
    ).resolves.toBe('ready');
  });

  describe("one user's share", () => {
    const signal = () => new AbortController().signal;
    const busy = { status: 503, code: 'mcp_app_capacity' };

    it('leaves room for other users, and other tenants, by default', async () => {
      const limited = { ...limits, maxActive: 3 };
      const budget = new MCPAppOperationBudget();
      const pending = deferred<string>();
      const run = (owner: { id: string; tenantId?: string }) =>
        budget.run(signal(), () => pending.promise, limited, owner);

      const held = [run({ id: 'a', tenantId: 't1' }), run({ id: 'a', tenantId: 't1' })];
      await expect(run({ id: 'a', tenantId: 't1' })).rejects.toMatchObject(busy);
      held.push(run({ id: 'a', tenantId: 't2' }));
      await expect(run({ id: 'b' })).rejects.toMatchObject(busy);

      pending.resolve('done');
      await expect(Promise.all(held)).resolves.toEqual(['done', 'done', 'done']);
    });

    it('uses the configured share, and never admits more than the total', async () => {
      const budget = new MCPAppOperationBudget();
      const pending = deferred<string>();
      const run = (maxActive: number, maxActivePerUser: number) =>
        budget.run(
          signal(),
          () => pending.promise,
          { ...limits, maxActive, maxActivePerUser },
          { id: 'a' },
        );

      const held = [run(16, 1)];
      await expect(run(16, 1)).rejects.toMatchObject(busy);
      held.push(run(2, 5));
      await expect(run(2, 5)).rejects.toMatchObject(busy);

      pending.resolve('done');
      await Promise.all(held);
    });

    it('is returned when the work settles, not when the caller leaves', async () => {
      const limited = { ...limits, maxActivePerUser: 1 };
      const budget = new MCPAppOperationBudget();
      const owner = { id: 'a' };
      const abort = new AbortController();
      const pending = deferred<string>();
      const first = budget.run(abort.signal, () => pending.promise, limited, owner);
      abort.abort(new Error('client left'));
      await expect(first).rejects.toThrow('client left');
      await expect(
        budget.run(signal(), async () => 'not yet', limited, owner),
      ).rejects.toMatchObject(busy);

      pending.reject(new Error('late failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(budget.run(signal(), async () => 'ready', limited, owner)).resolves.toBe(
        'ready',
      );
    });
  });

  it('aborts by absolute deadline even if the upstream promise ignores cancellation', async () => {
    const limited = { ...limits, timeoutMs: 20 };
    const budget = new MCPAppOperationBudget();
    const pending = deferred<string>();
    let signal: AbortSignal | undefined;
    await expect(
      budget.run(
        new AbortController().signal,
        (operationSignal) => {
          signal = operationSignal;
          return pending.promise;
        },
        limited,
      ),
    ).rejects.toMatchObject({ status: 504, code: 'mcp_app_timeout' });
    expect(signal?.aborted).toBe(true);
    pending.resolve('late');
  });
});

describe('MCP App SSE event guard', () => {
  const encoder = new TextEncoder();
  const toResponse = (chunks: string[]) => {
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
        else controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  it('allows multiple events in a long-lived stream, resetting between CRLF-delimited events', async () => {
    const data = 'data: hello\r\n\r\ndata: world\r\n\r\n';
    const response = guardMCPAppSSEEvents(
      toResponse(['data: hello\r', '\n\r', '\ndata: world\r\n\r\n']),
      14,
    );
    await expect(response.text()).resolves.toBe(data);
  });

  it('blocks a chunked event before the SDK can parse its data', async () => {
    const response = guardMCPAppSSEEvents(toResponse(['data: ', 'x'.repeat(20), '\n\n']), 16);
    await expect(response.text()).rejects.toThrow('MCP App event is too large');
  });

  it('does not modify non-event-stream HTTP responses', async () => {
    const response = new Response('ok', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(guardMCPAppSSEEvents(response, 1)).toBe(response);
  });
});
