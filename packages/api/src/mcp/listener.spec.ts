import { ChangeListener } from './listener';

const settle = (ms = 40) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function openStream() {
  let end: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (end = resolve));
  return { closed, end };
}

describe('ChangeListener', () => {
  it('opens one stream, however often it is started', async () => {
    const open = jest.fn(async () => openStream());
    const onMissed = jest.fn();
    const listener = new ChangeListener(open, onMissed, 1);
    listener.start();
    listener.start();
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
    expect(onMissed).not.toHaveBeenCalled();
  });

  it('opens a lost stream again and says that changes may have been missed', async () => {
    const streams = [openStream(), openStream()];
    const [first, second] = streams;
    const open = jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const onMissed = jest.fn();
    const listener = new ChangeListener(open, onMissed, 1);
    listener.start();
    streams[0].end();
    await settle();
    expect(open).toHaveBeenCalledTimes(2);
    expect(onMissed).toHaveBeenCalledTimes(1);
  });

  it('gives up on a server that refuses, and then tries once each time it is started', async () => {
    const open = jest.fn().mockRejectedValue(new Error('refused'));
    const listener = new ChangeListener(open, jest.fn(), 1);
    listener.start();
    await settle(120);
    expect(open).toHaveBeenCalledTimes(6);
    listener.start();
    await settle();
    expect(open).toHaveBeenCalledTimes(7);
  });

  it('opens nothing more once it is stopped', async () => {
    const stream = openStream();
    const open = jest.fn(async () => stream);
    const listener = new ChangeListener(open, jest.fn(), 1);
    listener.start();
    await settle();
    listener.stop();
    stream.end();
    await settle();
    listener.start();
    await settle();
    expect(open).toHaveBeenCalledTimes(1);
  });
});
