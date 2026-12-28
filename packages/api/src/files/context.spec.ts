import type { TFile } from 'librechat-data-provider';
import { extractFileContext, getAttachmentTitleText } from './context';

const file = (filename?: string): TFile => ({ filename }) as TFile;

describe('getAttachmentTitleText', () => {
  it('returns an empty string when there are no files', () => {
    expect(getAttachmentTitleText()).toBe('');
    expect(getAttachmentTitleText(null)).toBe('');
    expect(getAttachmentTitleText([])).toBe('');
  });

  it('lists a single filename', () => {
    expect(getAttachmentTitleText([file('report.pdf')])).toBe('Attached file(s): report.pdf');
  });

  it('lists every filename', () => {
    expect(getAttachmentTitleText([file('a.pdf'), file('b.csv')])).toBe(
      'Attached file(s): a.pdf, b.csv',
    );
  });

  it('skips files that carry no filename', () => {
    expect(getAttachmentTitleText([file(), file('kept.txt')])).toBe('Attached file(s): kept.txt');
  });

  it('returns an empty string when no file has a filename', () => {
    expect(getAttachmentTitleText([file(), file()])).toBe('');
  });
});

describe('extractFileContext', () => {
  it('names the files whose text it holds', async () => {
    const attachments = [
      { file_id: 'read', filename: 'a.txt', text: 'Tangerine', llmDeliveryPath: 'text' },
      { file_id: 'empty', filename: 'b.txt', text: '', llmDeliveryPath: 'text' },
      { file_id: 'tool', filename: 'c.txt', text: 'Not for the model', llmDeliveryPath: 'none' },
    ];
    const sent: (string | undefined)[] = [];
    const context = await extractFileContext({
      attachments,
      onSentFile: ({ file_id }) => sent.push(file_id),
      tokenCountFn: (text) => text.length,
    });
    expect(context).toContain('Tangerine');
    expect(sent).toEqual(['read']);
  });
});
