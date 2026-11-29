const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware');
const {
  clipWizardLimiter,
  clipWizardSampleLimiter,
  clipWizardPreviewLimiter,
  clipWizardStyleLimiter,
  clipWizardTtsTextLimiter,
  clipWizardLlmLimiter,
} = require('~/server/middleware/limiters/clipWizardLimiters');
const { clipWizard } = require('~/server/services/Clip');

const router = express.Router();

router.use(requireJwtAuth);
router.use(configMiddleware);
router.use('/wizard', clipWizardLimiter);

/** Runs a wizard handler and sends its status and body; behavior lives in `@librechat/api`. */
const handle = (name, run) => async (req, res) => {
  try {
    const reply = await run(req);
    res.status(reply.status).json(reply.body);
  } catch (error) {
    logger.error(`[clip] wizard ${name} failed`, error);
    res.status(500).json({ error: { code: 'server_error' } });
  }
};

router.get('/wizard/config', handle('config', (req) => clipWizard.config(req)));
router.post('/wizard/storyboard/validate', handle('validate', (req) => clipWizard.validate(req)));
router.post('/wizard/voice-sample', clipWizardSampleLimiter, handle('voice-sample', (req) => clipWizard.voiceSample(req)));
router.post('/wizard/tts-text', clipWizardTtsTextLimiter, handle('tts-text', (req) => clipWizard.textPreview(req)));
router.post('/wizard/style-sample', clipWizardStyleLimiter, handle('style-sample', (req) => clipWizard.styleSample(req)));
router.post('/wizard/preview', clipWizardPreviewLimiter, handle('preview', (req) => clipWizard.preview(req)));
router.post('/wizard/draft', clipWizardLlmLimiter, handle('draft', (req) => clipWizard.draft(req)));
router.post('/wizard/chat', clipWizardLlmLimiter, handle('chat', (req) => clipWizard.chat(req)));
router.post('/wizard/edit', clipWizardLlmLimiter, handle('edit', (req) => clipWizard.edit(req)));
router.post('/wizard/scene-prompt', clipWizardLlmLimiter, handle('scene-prompt', (req) => clipWizard.scenePrompt(req)));
router.post('/wizard/scene-svg', clipWizardLlmLimiter, handle('scene-svg', (req) => clipWizard.sceneSvg(req)));
router.post('/wizard/scene-upload', clipWizardStyleLimiter, handle('scene-upload', (req) => clipWizard.sceneUpload(req)));
router.post('/wizard/voice-upload', clipWizardStyleLimiter, handle('voice-upload', (req) => clipWizard.voiceUpload(req)));
router.get('/wizard/projects', handle('projects-list', (req) => clipWizard.projects.list(req)));
router.post('/wizard/projects', handle('projects-create', (req) => clipWizard.projects.create(req)));
router.post('/wizard/projects/series', clipWizardLlmLimiter, handle('projects-series', (req) => clipWizard.projects.series(req)));
router.get('/wizard/projects/:id', handle('projects-read', (req) => clipWizard.projects.read(req)));
router.put('/wizard/projects/:id', handle('projects-save', (req) => clipWizard.projects.save(req)));
router.post('/wizard/projects/:id/parts/:n/draft', clipWizardLlmLimiter, handle('projects-draft', (req) => clipWizard.projects.draft(req)));
router.delete('/wizard/projects/:id', handle('projects-delete', (req) => clipWizard.projects.remove(req)));
router.post('/wizard/estimate', handle('estimate', (req) => clipWizard.estimate(req)));
router.post('/wizard/render', handle('render', (req) => clipWizard.render(req)));

module.exports = router;
