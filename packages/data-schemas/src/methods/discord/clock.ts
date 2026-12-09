export async function readServerTime(db: typeof import('mongoose')): Promise<Date> {
  // $currentDate works on DocumentDB and FerretDB without update pipelines, $$NOW, or admin privileges.
  const clocks = db.connection.collection<{ _id: string; now: Date }>('discordClocks');
  const query = { _id: 'clock' };
  const update = { $currentDate: { now: true as const } };
  let clock: { _id: string; now: Date } | null;
  try {
    clock = await clocks.findOneAndUpdate(query, update, {
      upsert: true,
      returnDocument: 'after',
    });
  } catch (error) {
    if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
    clock = await clocks.findOneAndUpdate(query, update, { returnDocument: 'after' });
  }
  if (!clock) throw new Error('Discord database clock unavailable');
  return clock.now;
}
