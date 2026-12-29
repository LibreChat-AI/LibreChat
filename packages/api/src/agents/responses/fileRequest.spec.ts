import { createKeylessText, createTestText } from '~/protection/private/keys.helper';
import { readBackgroundFileRequest, sealBackgroundFileRequest } from './fileRequest';
import { sealFiles } from '../remote/fileCipher';

const identity = {
  userId: 'owner',
  tenantId: 'tenant',
  conversationId: 'conversation',
  agentId: 'agent',
  responseId: 'response',
};
const input = [
  {
    role: 'user' as const,
    content: [
      {
        type: 'input_file' as const,
        filename: 'inline.txt',
        file_data: 'data:text/plain;base64,aGVsbG8=',
      },
    ],
  },
];
/** Values as servers store them. Each has to open for as long as one may be stored. */
const stored = {
  v1: 'v1:AwMDAwMDAwMDAwMD:bPcvlFsgHbvpHfHgzZ6Ovw==:2qfyigYBYMZHz0OWNXrrih6+FaNedtQmmGLYaAh/rg0Egqm50Rb4KmpQoyhJyApkI3ZPZWrp8ITmw6XNuF8YswXH3ODQlBmPEmIjoEqowCVHPFiLkXE/u2f0EFSJeI525tN0ti8AUxvS1ih9bbhK+FeKE6aZfTaUeg==',
  v2: 'v2:BAQEBAQEBAQEBAQE:slX1ITfZc8GcBHU7FemMPg==:NYZRipKLgXY5bfD//MmPfVjHA26f2064sJbJt4kXhUa0IHTrl85t8rCjRFZgjuObElvL+lrsS5IrM6iY1KSfzJzaSSiV7hAQTnsRWlsI8A6aa6Kfypf+XL70J1WzmqusTWpKXOYXnSZs9cw6h8sGNiahgagjnb34LA==',
};
const record = (sealedFileInput: string, change = {}) => ({
  ...identity,
  ...change,
  requestJSON: JSON.stringify({ model: 'agent', input: { sealedFileInput } }),
});
const getOwnerText = () => createTestText('responses');

it.each(['v1', 'v2'] as const)('opens a stored %s request at its place only', async (version) => {
  const value = stored[version];
  await expect(readBackgroundFileRequest(record(value), getOwnerText)).resolves.toMatchObject({
    input,
  });
  for (const change of [{ conversationId: 'other' }, { agentId: 'other' }, { responseId: 'other' }])
    await expect(readBackgroundFileRequest(record(value, change), getOwnerText)).rejects.toThrow();
});

it('opens a v2 request with the key of its owner only', async () => {
  const other = () => createTestText('responses', { own: Buffer.alloc(32, 0x11) });
  const factory = jest.fn(getOwnerText);
  await readBackgroundFileRequest(record(stored.v2), factory);
  expect(factory).toHaveBeenCalledWith('owner');
  for (const text of [other, () => createKeylessText(), () => createTestText('schedules')])
    await expect(readBackgroundFileRequest(record(stored.v2), text)).rejects.toThrow('unavailable');
});

it('stores a new request as v2, and one without files as it is', async () => {
  const payload = { model: 'agent', input };
  const original = JSON.stringify(payload);
  const seal = await sealFiles('owner', getOwnerText);
  const json = sealBackgroundFileRequest(payload, original, identity, seal);
  expect(JSON.parse(json).input.sealedFileInput).toMatch(/^v2:/);
  const stored = { ...identity, requestJSON: json };
  await expect(readBackgroundFileRequest(stored, getOwnerText)).resolves.toEqual(payload);
  expect(sealBackgroundFileRequest(payload, original, identity, undefined)).toBe(original);
});
