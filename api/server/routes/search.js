const express = require('express');
const { MeiliSearch } = require('meilisearch');
const { isEnabled, createSearchAvailability } = require('@librechat/api');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');

const router = express.Router();

router.use(requireJwtAuth);

router.get(
  '/enable',
  createSearchAvailability(async () => {
    if (!isEnabled(process.env.SEARCH)) {
      return false;
    }

    try {
      const client = new MeiliSearch({
        host: process.env.MEILI_HOST,
        apiKey: process.env.MEILI_MASTER_KEY,
      });

      const { status } = await client.health();
      return status === 'available';
    } catch {
      return false;
    }
  }),
);

module.exports = router;
