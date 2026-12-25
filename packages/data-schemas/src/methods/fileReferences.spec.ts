import { referencedFileIds } from './fileReferences';

describe('referencedFileIds', () => {
  it('reads uploads, attachments and every content part shape', () => {
    expect(
      referencedFileIds({
        files: [{ file_id: 'upload' }, null, {}],
        attachments: [{ file_id: 'attachment' }],
        content: [
          { file: { file_id: 'provider' } },
          { image_file: { file_id: 'image' } },
          { file_id: 'bare' },
          { files: [{ file_id: 'steered' }, null] },
          {},
        ],
      }),
    ).toEqual(['upload', 'attachment', 'provider', 'image', 'bare', 'steered']);
  });

  it('reads nothing from a message without references or with text content', () => {
    expect(referencedFileIds({})).toEqual([]);
    expect(referencedFileIds({ content: 'plain text' })).toEqual([]);
    expect(referencedFileIds({ files: [{ file_id: 7 as unknown as string }] })).toEqual([]);
  });
});
