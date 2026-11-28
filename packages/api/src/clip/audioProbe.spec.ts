import { audioSeconds, sniffAudio } from './audioProbe';
import { m4a, mp3, opus, wav, webm } from './audio.fixture';

describe('audio probe', () => {
  it('reads each supported type and its length from the bytes', () => {
    const cases: Array<[Buffer, string, number]> = [
      [mp3(100), 'audio/mpeg', (100 * 1152) / 44100],
      [wav(3), 'audio/wav', 3],
      [opus(4), 'audio/ogg', 4],
      [webm(5, 0), 'audio/webm', 5],
      [m4a(6), 'audio/mp4', 6],
    ];
    for (const [buffer, mime, seconds] of cases) {
      const kind = sniffAudio(buffer);
      expect(kind?.mime).toBe(mime);
      expect(audioSeconds(buffer, kind!)).toBeCloseTo(seconds, 2);
    }
  });

  it('reads the length of a recording that declares none from its last block', () => {
    const buffer = webm(null, 2500);
    const kind = sniffAudio(buffer)!;
    expect(audioSeconds(buffer, kind)).toBeCloseTo(2.52, 2);
  });

  it('skips an ID3 tag before mp3 frames', () => {
    const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20]), Buffer.alloc(20)]);
    const buffer = Buffer.concat([tag, mp3(10)]);
    expect(sniffAudio(buffer)?.ext).toBe('mp3');
    expect(audioSeconds(buffer, sniffAudio(buffer)!)).toBeCloseTo((10 * 1152) / 44100, 2);
  });

  it('refuses what is not audio, whatever it claims to be', () => {
    expect(sniffAudio(Buffer.from('MZ' + 'x'.repeat(40)))).toBeNull();
    expect(sniffAudio(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffAudio(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(20)]))).toBeNull();
    /** Matroska that is not webm */
    const mkv = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84]), Buffer.from('matr'), Buffer.alloc(30)]);
    expect(sniffAudio(mkv)).toBeNull();
  });

  it('returns null for a truncated or empty body instead of throwing', () => {
    expect(audioSeconds(Buffer.from('RIFF\0\0\0\0WAVE'), { mime: 'audio/wav', ext: 'wav' })).toBeNull();
    expect(audioSeconds(Buffer.alloc(40), { mime: 'audio/mp4', ext: 'm4a' })).toBeNull();
    expect(audioSeconds(Buffer.alloc(40), { mime: 'audio/webm', ext: 'webm' })).toBeNull();
    expect(audioSeconds(Buffer.alloc(40), { mime: 'audio/ogg', ext: 'ogg' })).toBeNull();
  });
});
