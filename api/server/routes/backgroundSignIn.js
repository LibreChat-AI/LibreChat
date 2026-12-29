const express = require('express');
const { requireJwtAuth, requireSameOrigin } = require('~/server/middleware');
const { loginLimiter } = require('~/server/middleware/limiters');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');

const router = express.Router();

router.use(requireJwtAuth);
router.get('/', backgroundSignIn.status);
router.post('/', requireSameOrigin, loginLimiter, backgroundSignIn.start);
router.delete('/', requireSameOrigin, backgroundSignIn.remove);

module.exports = router;
