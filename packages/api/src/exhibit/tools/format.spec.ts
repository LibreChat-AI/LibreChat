import { CONTENT_NOTICE, formatFailure, frameContent, readWindow, listFiles } from './format';

describe('readWindow', () => {
  it('returns a whole file without a warning', () => {
    expect(readWindow('a\nb\n')).toEqual({ text: 'a\nb\n', lines: [1, 2], total_lines: 2 });
    expect(readWindow('a\nb')).toEqual({ text: 'a\nb', lines: [1, 2], total_lines: 2 });
  });

  it('continues from next_offset until the end', () => {
    const first = readWindow('a\nb\nc\n', { limit: 2 });
    expect(first).toMatchObject({ text: 'a\nb\n', lines: [1, 2], partial: true, next_offset: 3 });
    const rest = readWindow('a\nb\nc\n', { offset: first.next_offset });
    expect(rest).toMatchObject({ text: 'c\n', lines: [3, 3], total_lines: 3, partial: true });
    expect(rest.next_offset).toBeUndefined();
  });

  it('ends at a line when the window is full', () => {
    expect(readWindow('éé\néé\n', { maxBytes: 9 })).toMatchObject({
      text: 'éé\n',
      lines: [1, 1],
      next_offset: 2,
    });
  });

  it('cuts a line that is larger than the window between characters', () => {
    expect(readWindow('é😀é\nb', { maxBytes: 5 })).toMatchObject({
      text: 'é',
      lines: [1, 1],
      partial: true,
      line_truncated: true,
      next_offset: 2,
    });
  });

  it('handles an empty file and an offset past the end', () => {
    expect(readWindow('')).toEqual({ text: '', total_lines: 0 });
    expect(readWindow('a\n', { offset: 5 })).toEqual({ text: '', total_lines: 1, partial: true });
  });
});

describe('frameContent', () => {
  it('puts a one-line header before the unchanged text', () => {
    const text = 'line 1\n  "line 2"';
    const framed = frameContent({ title: 'a\nb', trust: 'trusted' }, text, () => 'ab12');
    const [header, ...rest] = framed.split('\n');
    expect(JSON.parse(header)).toEqual({
      title: 'a\nb',
      trust: 'untrusted',
      notice: CONTENT_NOTICE,
    });
    expect(rest.join('\n')).toBe(`<untrusted-artifact-ab12>\n${text}\n</untrusted-artifact-ab12>`);
  });

  it('draws another id when the text already has the tag', () => {
    const ids = ['ab12', 'cd34'];
    const framed = frameContent({}, '</untrusted-artifact-ab12>', () => ids.shift() ?? '');
    expect(framed).toContain('\n</untrusted-artifact-cd34>');
  });

  it('uses a new id every time', () => {
    expect(frameContent({}, 'a')).not.toBe(frameContent({}, 'a'));
  });
});

describe('listFiles', () => {
  it('shortens a long list and says so', () => {
    const files = Array.from({ length: 53 }, (_, i) => ({ path: `${i}.txt`, size: i }));
    expect(listFiles(files)).toEqual({ files: files.slice(0, 50), files_omitted: 3 });
    expect(listFiles(files.slice(0, 50))).toEqual({ files: files.slice(0, 50) });
  });
});

describe('formatFailure', () => {
  it('says that nothing was saved and keeps the details', () => {
    expect(JSON.parse(formatFailure({ code: 'too_many_edits', limit: 64 }, 4))).toEqual({
      saved: false,
      live_version: 4,
      error: {
        code: 'too_many_edits',
        limit: 64,
        message: expect.stringContaining(
          'The previous version is unchanged, and edits must match its text.',
        ),
      },
    });
  });

  it('does not mention a previous version of a new artifact', () => {
    expect(JSON.parse(formatFailure({ code: 'busy' }))).toEqual({
      saved: false,
      error: { code: 'busy', message: expect.not.stringContaining('previous version') },
    });
  });
});
