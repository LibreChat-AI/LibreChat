import mongoose from 'mongoose';
import { overtaken, topologies } from './test-helpers';

describe('overtaken', () => {
  let stop: () => Promise<unknown>;
  beforeAll(async () => {
    const server = await topologies.standalone();
    stop = server.stop;
    await mongoose.connect(server.uri);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await stop();
  });

  it('returns only after its event, even when the work fails while the event runs', async () => {
    const rows = mongoose.connection.db!.collection('overtaken');
    await rows.insertOne({ name: 'row' });
    let finished = false;
    const event = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await rows.deleteMany({});
      finished = true;
    };
    // The read starts the event; the refusal beside it ends the work before the event is done.
    const work = () => Promise.all([rows.findOne({}), Promise.reject(new Error('refused'))]);

    const { ran, outcome } = await overtaken(mongoose, 1, Infinity, event, work, { reads: true });

    expect(ran).toBe(true);
    expect(outcome).toEqual({ error: 'refused' });
    expect(finished).toBe(true);
    expect(await rows.countDocuments({})).toBe(0);
  });
});
