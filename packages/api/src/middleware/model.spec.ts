import { ErrorTypes } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import { createValidateModel } from './model';

/** Runs the check for a model an endpoint does not list, whose address librechat.yaml lacks. */
async function validate(baseURL: string) {
  const logViolation = jest.fn().mockResolvedValue(undefined);
  const next = jest.fn();
  const sent: string[] = [];
  const res = {
    headersSent: false,
    setHeader: jest.fn(),
    writeHead: jest.fn(),
    write: (chunk: string) => sent.push(chunk),
    end: (chunk?: string) => chunk && sent.push(chunk),
    status: () => res,
    json: (body: unknown) => sent.push(JSON.stringify(body)),
    send: (body: unknown) => sent.push(JSON.stringify(body)),
  };
  const req = {
    body: { endpoint: 'Gateway', model: 'llama3' },
    config: { config: {}, endpoints: { custom: [{ name: 'Gateway', apiKey: 'k', baseURL }] } },
  } as unknown as ServerRequest;
  await createValidateModel({
    getEndpointsConfig: async () => ({}),
    getModelsConfig: async () => ({ Gateway: [] }),
    logViolation,
  })(req, res as never, next);
  return { sent: sent.join(''), logViolation, next };
}

describe('createValidateModel', () => {
  it('answers that a refused endpoint is not available, and holds nothing against the user', async () => {
    const { sent, logViolation, next } = await validate('http://10.1.1.1:11434/v1');
    expect(sent).toContain(ErrorTypes.ENDPOINT_ADDRESS_BLOCKED);
    expect(sent).not.toContain('10.1.1.1');
    expect(logViolation).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('still reports a model that a reachable endpoint does not serve', async () => {
    const { sent, logViolation } = await validate('https://8.8.8.8/v1');
    expect(sent).toContain('Illegal model request');
    expect(logViolation).toHaveBeenCalledTimes(1);
  });
});
