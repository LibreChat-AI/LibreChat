const multer = require('multer');
const express = require('express');
const {
  formLimits,
  inspectContent,
  createPlaybackHandler,
  extractStoredMessageContent,
  contentFilterBlockResponse,
  restoreTenantContextFromReq,
  rejectNonStringUploadFields,
} = require('@librechat/api');
const { hasActivePiiFields } = require('librechat-data-provider');
const { getVoices, streamAudio, textToSpeech } = require('~/server/services/Files/Audio');
const { distributedLock } = require('~/cache');

const router = express.Router();
const upload = multer({ limits: formLimits() });

router.post(
  '/manual',
  upload.none(),
  rejectNonStringUploadFields,
  restoreTenantContextFromReq,
  (req, res, next) => {
    const filters = req.config?.filters;
    if (!hasActivePiiFields(filters?.messages?.pii, ['text'])) {
      next();
      return;
    }

    const finding = inspectContent(extractStoredMessageContent({ text: req.body?.input }), {
      filters,
    });
    if (finding == null) {
      next();
      return;
    }

    res.status(400).json(contentFilterBlockResponse(finding));
  },
  async (req, res) => {
    await textToSpeech(req, res);
  },
);

router.post('/', createPlaybackHandler(distributedLock, streamAudio));

router.get('/voices', async (req, res) => {
  await getVoices(req, res);
});

module.exports = router;
