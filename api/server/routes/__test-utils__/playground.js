const { requestHistoryOptions, sendHistoryReadError } = jest.requireActual(
  '../../../../packages/api/src/messages/history',
);

const unavailable = (_req, res) => res.sendStatus(404);

module.exports = {
  requestHistoryOptions,
  createLegacyPiiSelector: jest.requireActual('../../../../packages/api/src/protection/legacy')
    .createLegacyPiiSelector,
  historyOwnership: jest.requireActual('../../../../packages/api/src/middleware/messageValidation')
    .historyOwnership,
  requirePlayground: unavailable,
  handleMessageEdit: jest.requireActual('../../../../packages/api/src/messages/edit')
    .handleMessageEdit,
  handleMessageSave: jest.requireActual('../../../../packages/api/src/messages/save')
    .handleMessageSave,
  /** No plugin asks to see a message. */
  admitSubmission: async () => ({ ok: true }),
  playgroundHandler: () => unavailable,
  sendHistoryReadError,
  createPlaygroundAuthor: () => unavailable,
};
