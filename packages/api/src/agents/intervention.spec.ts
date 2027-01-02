import { ContentTypes } from 'librechat-data-provider';
import { blockedSummary } from './intervention';

it('keeps the stored start of the turn context with the summary of a blocked answer', () => {
  const contextAnchor = [{ key: 'project', value: 'Quote prices in EUR.' }];
  const summary = { type: ContentTypes.SUMMARY, content: [] };
  const content = [summary, { type: ContentTypes.TEXT, text: 'Blocked' }];
  expect(blockedSummary({ messageId: 'a1', content, contextAnchor })).toEqual({
    messageId: 'a1',
    isCreatedByUser: false,
    text: '',
    content: [summary],
    contextAnchor,
  });
});
