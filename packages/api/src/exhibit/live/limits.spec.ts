import { Places } from './limits';

const open = () => new AbortController().signal;

describe('Places', () => {
  it('gives a place to whoever has waited longest, and passes over those who need another', async () => {
    const places = new Places();
    const order: string[] = [];
    const take = async (name: string, place: string) => {
      const leave = await places.take([[place, 1]], open());
      order.push(name);
      return leave;
    };
    const leave = await take('first', 'a');
    const [second, third] = [take('second', 'a'), take('third', 'a')];
    await take('other', 'b');
    leave();
    (await second)();
    await third;
    expect(order).toEqual(['first', 'other', 'second', 'third']);
  });

  it('takes all of its places or none', async () => {
    const places = new Places();
    const leave = await places.take([['a', 1]], open());
    const both = places.take(
      [
        ['b', 1],
        ['a', 1],
      ],
      open(),
    );
    (await places.take([['b', 1]], open()))();
    leave();
    (await both)();
    await expect(places.take([['b', 1]], open())).resolves.toBeInstanceOf(Function);
  });

  it('gives a place back once, however often it is told to', async () => {
    const places = new Places();
    const leave = await places.take([['a', 1]], open());
    leave();
    await places.take([['a', 1]], open());
    leave();
    const waiting = places.take([['a', 1]], AbortSignal.timeout(20));
    await expect(waiting).rejects.toThrow();
  });

  it('forgets who has stopped waiting', async () => {
    const places = new Places();
    const leave = await places.take([['a', 1]], open());
    const gone = new AbortController();
    const waiting = places.take([['a', 1]], gone.signal);
    gone.abort(new Error('gone'));
    await expect(waiting).rejects.toThrow('gone');
    leave();
    await places.take([['a', 1]], open());
    await expect(places.take([['b', 1]], gone.signal)).rejects.toThrow('gone');
  });
});
