const express = require('express');
const {
  createFileUsageLimiter,
  createFileLimiters,
  configMiddleware,
  strictConfigMiddleware,
  requireJwtAuth,
  uaParser,
} = require('~/server/middleware');
const {
  agentUpload,
  agentFormLimit,
  isFileMetadataPath,
  restoreTenantContextFromReq,
  rejectNonStringUploadFields,
  createSpeechOpenIDTokenRefresh,
  wrapFileUploadMiddleware,
} = require('@librechat/api');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { avatar: agentAvatarRouter } = require('~/server/routes/agents/v1');
const { createMulterInstance } = require('./multer');

const files = require('./files');
const images = require('./images');
const avatar = require('./avatar');
const speech = require('./speech');

const initialize = async () => {
  const router = express.Router();
  router.use(requireJwtAuth);
  router.use(configMiddleware);
  router.use(uaParser);

  const upload = await createMulterInstance();
  router.post(
    '/speech/stt',
    wrapFileUploadMiddleware(upload.single('audio')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
    createSpeechOpenIDTokenRefresh({ createOpenIDSessionTokenProvider, target: 'stt' }),
  );
  router.use(
    '/speech/tts',
    createSpeechOpenIDTokenRefresh({ createOpenIDSessionTokenProvider, target: 'tts' }),
  );

  /* Important: speech route must be added before the upload limiters */
  router.use('/speech', speech);

  const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();
  const fileUsageLimiter = createFileUsageLimiter();

  router.use((req, res, next) => {
    if (req.method !== 'POST' || req.path.startsWith('/speech')) {
      return next();
    }
    if (isFileMetadataPath(req.path)) {
      return fileUsageLimiter(req, res, next);
    }
    return fileUploadIpLimiter(req, res, (err) => {
      if (err) {
        return next(err);
      }
      return fileUploadUserLimiter(req, res, next);
    });
  });

  router.post(
    '/',
    wrapFileUploadMiddleware(upload.single('file')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
  );
  router.post(
    '/images',
    wrapFileUploadMiddleware(upload.single('file')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
  );
  router.post(
    '/images/avatar',
    wrapFileUploadMiddleware(upload.single('file')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
  );
  const forms = await createMulterInstance({ fieldSize: agentFormLimit });
  router.post(
    '/images/agents/:agent_id/avatar',
    agentUpload(upload.single('file')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
  );
  router.post(
    ['/images/agents/save', '/images/agents/:id/save'],
    agentUpload(forms.single('file')),
    rejectNonStringUploadFields,
    restoreTenantContextFromReq,
  );

  router.delete('/', strictConfigMiddleware);
  router.delete('/trash/:fileId', strictConfigMiddleware);
  router.use('/', files);
  router.use('/images', images);
  router.use('/images/avatar', avatar);
  router.use('/images/agents', agentAvatarRouter);
  return router;
};

module.exports = { initialize };
