import { Answers } from './notice';

test('still knows the oldest event when no more can be remembered', async () => {
  const answers = new Answers();
  const work = jest.fn(async () => true);
  for (let event = 0; event < 5000; event++) await answers.once(`event-${event}`, work);
  await answers.once('event-0', work);
  expect(work).toHaveBeenCalledTimes(5000);
});
