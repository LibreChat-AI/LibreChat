import { responseReviewDecisionSchema } from './responseReview';

it('takes no tool access with a decision sent from Slack, Discord or the review page', () => {
  const yes = { tool_call_id: 'call_1', decision: 'approve' };
  const read = (decision: object) =>
    responseReviewDecisionSchema.safeParse({ actionId: 'action_1', decisions: [decision] }).success;
  expect(read(yes)).toBe(true);
  expect(read({ ...yes, access: 'keep' })).toBe(false);
});
