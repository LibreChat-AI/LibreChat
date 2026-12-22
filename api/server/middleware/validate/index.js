const validateConvoAccess = require('./convoAccess');
module.exports = {
  validateConvoAccess,
  validateChatConvoAccess: validateConvoAccess.validateChatConvoAccess,
};
