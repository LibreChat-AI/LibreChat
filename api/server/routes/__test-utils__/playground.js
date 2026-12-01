const { requestHistoryOptions, sendHistoryReadError, assertOrdinaryMessageEdit } =
  jest.requireActual('../../../../packages/api/src/messages/history');

const unavailable = (_req, res) => res.sendStatus(404);

module.exports = {
  requestHistoryOptions,
  historyOwnership: jest.requireActual('../../../../packages/api/src/middleware/messageValidation')
    .historyOwnership,
  requirePlayground: unavailable,
  handleMessageEdit: jest.requireActual('../../../../packages/api/src/messages/edit')
    .handleMessageEdit,
  playgroundHandler: () => unavailable,
  sendHistoryReadError,
  assertOrdinaryMessageEdit,
};
