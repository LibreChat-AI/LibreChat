const { resizeAvatar, getProxyUrlForUrl } = require('@librechat/api');

module.exports = {
  resizeAvatar: (params) => resizeAvatar({ ...params, resolveProxy: getProxyUrlForUrl }),
};
