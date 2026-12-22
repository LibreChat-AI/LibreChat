import { savedResponseFiles, mergeResponseFiles } from './files';

const file = (file_id: string, sha256: string) => ({
  file_id,
  user: 'owner',
  object: 'file' as const,
  embedded: false,
  usage: 1,
  filename: `${file_id}.txt`,
  filepath: `/uploads/${file_id}.txt`,
  type: 'text/plain',
  bytes: 1,
  metadata: { codeOutput: { messageId: 'resp_1', sha256 } },
});

it('keeps the files that were saved, without their extracted text', async () => {
  const link = { filename: 'big.bin', filepath: '/download', conversationId: 'c', expiresAt: 1 };
  expect(
    await savedResponseFiles([
      Promise.resolve({ ...file('chart', 'v1'), text: 'the whole file' }),
      Promise.reject(new Error('storage is down')),
      Promise.resolve(null),
      Promise.resolve({ ...link, messageId: 'resp_1', toolCallId: 'call' }),
    ]),
  ).toEqual([file('chart', 'v1')]);
});

it('takes the later version of a file that was written again after a pause', () => {
  const earlier = [file('kept', 'v1'), file('again', 'v1')];
  expect(mergeResponseFiles(earlier, [file('again', 'v2'), file('new', 'v1')])).toEqual([
    file('kept', 'v1'),
    file('again', 'v2'),
    file('new', 'v1'),
  ]);
});
