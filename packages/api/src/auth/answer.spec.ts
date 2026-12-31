import { answerAfterMinimum, answerMailRequest } from './answer';

const later = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(resolve, ms, value));
const time = async <T>(work: Promise<T>) => {
  const start = performance.now();
  const result = await work;
  return { result, ms: performance.now() - start };
};

describe('answerAfterMinimum', () => {
  it('answers after the minimum time, and no later when the work took longer', async () => {
    const [quick, slow] = await Promise.all([
      time(answerAfterMinimum(async () => 'quick')),
      time(answerAfterMinimum(() => later(1300, 'slow'))),
    ]);
    expect([quick.result, slow.result]).toEqual(['quick', 'slow']);
    expect(quick.ms).toBeGreaterThan(990);
    expect(quick.ms).toBeLessThan(1250);
    expect(slow.ms).toBeLessThan(1600);
  });

  it('does not wait with an answer that refuses', async () => {
    const { ms } = await time(
      answerAfterMinimum(
        async () => 403,
        (status) => status === 403,
      ),
    );
    expect(ms).toBeLessThan(500);
  });
});

describe('answerMailRequest', () => {
  it('gives the same answer after the same time, whatever the work does', async () => {
    const onError = jest.fn();
    const failure = new Error('smtp down');
    const answers = await Promise.all(
      [async () => undefined, () => later(3000, undefined), () => Promise.reject(failure)].map(
        (work) => time(answerMailRequest('sent', work, onError)),
      ),
    );
    for (const { result, ms } of answers) {
      expect(result).toBe('sent');
      expect(ms).toBeGreaterThan(990);
      expect(ms).toBeLessThan(1250);
    }
    expect(onError.mock.calls).toEqual([[failure]]);
  });
});
