import { createPublicKey, createDecipheriv, createPrivateKey, diffieHellman } from 'node:crypto';
import {
  sealCommandSecrets,
  commandSecretsBinding,
  deriveCommandSecretsKey,
  exportCommandSecretsKey,
  importCommandSecretsKey,
} from '@librechat/code/secrets';

/** What is random in a form is fixed here, so that the whole text can be compared. */
jest.mock('node:crypto', () => ({
  ...jest.requireActual('node:crypto'),
  generateKeyPairSync: () => mockPair(2),
  randomBytes: (size: number) => Buffer.alloc(size, 3),
}));

/** A made-up key, the same in every run. */
function mockPair(fill: number) {
  const prefix = Buffer.from('302e020100300506032b656e04220420', 'hex');
  const key = Buffer.concat([prefix, Buffer.alloc(32, fill)]);
  const privateKey = createPrivateKey({ key, format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

const worker = mockPair(1);
const request = {
  workspaceId: 'shop',
  worktree: 'lane-1',
  cwd: 'packages/app',
  detached: true,
  command: 'curl https://api.example.com',
  environmentAction: { name: 'Test', fingerprint: 'f1' },
};
const content = {
  requestId: 'request-0123456789',
  expiresAt: 1800000000000,
  secrets: [
    {
      name: 'SHOP_TOKEN',
      value: 'made-up-value-1',
      hosts: ['api.example.com', 'eu.example.com'],
    },
    { name: 'OTHER', value: 'made-up "2"', hosts: ['other.example.com'] },
  ],
};

/**
 * Made and opened by the worker of code-interpreter 75b2517e45 with the values above. Workers that
 * are in use depend on it: where it no longer fits, the form needs a new version, not a new text.
 */
const PUBLIC_KEY = 'pOCSkrZRwni5dyxWn1-puxPZBrRqtoyd-dwrRAn4ogk';
const SEALED = {
  version: 1,
  senderKey: 'zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk',
  nonce: 'AwMDAwMDAwMDAwMD',
  data:
    'XaZHj_D0KyVcSuFymrJNA-Ky73FaeLEF7erSgCNokeDwECbSFJ4kMHlY_J130DpX7brMvqQ_zYLYiY7h4fG6SpNevyxu' +
    'wo2nVMQVWxmm52KZv3d_RUCo0-oU9TEw8BeCZhOaoZZPrVSAgZnVNyLR59APd6FnddlcFJrVwgIatwsUbtYJRK9JyKHn' +
    'uQOtTgO-84QsN0jpvZzZh3-RblgHS3XBtTzHzoCAmKbhi41dJFSJtxW2jXlHNNa_B12DeDw7k_SOb31t--TbTP8qc6x0' +
    'mtSEHzFR4nXW2SQKsOCKJl99H6sa9AoTNcZMVg0bR98Mtwf5J-PcmyNg19wu',
};

describe('what LibreChat and a worker agree on', () => {
  it('seals exactly what the worker opens', () => {
    jest.mocked<() => unknown>(generateKeyPairSync).mockReturnValue(pair(2));
    jest
      .mocked<(size: number) => unknown>(randomBytes)
      .mockImplementation((n) => Buffer.alloc(n, 3));
    const publicKey = exportCommandSecretsKey(worker.publicKey).toString('base64url');
    expect(publicKey).toBe(PUBLIC_KEY);
    expect(sealCommandSecrets(request, { publicKey, workerId: 'worker-1', ...content })).toEqual(
      SEALED,
    );
  });

  it('derives the key and the binding with which the worker opened it', () => {
    const key = deriveCommandSecretsKey(
      diffieHellman({
        privateKey: worker.privateKey,
        publicKey: importCommandSecretsKey(SEALED.senderKey),
      }),
      Buffer.from(SEALED.senderKey, 'base64url'),
      exportCommandSecretsKey(worker.publicKey),
    );
    const data = Buffer.from(SEALED.data, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(SEALED.nonce, 'base64url'));
    cipher.setAAD(commandSecretsBinding('worker-1', request));
    cipher.setAuthTag(data.subarray(-16));
    const text = Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString();
    expect(JSON.parse(text)).toEqual(content);
  });
});
