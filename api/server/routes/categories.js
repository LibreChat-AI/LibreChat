const express = require('express');
const { sendSafeError } = require('@librechat/api');
const router = express.Router();
const { requireJwtAuth } = require('~/server/middleware');
const { getCategories } = require('~/models');

router.get('/', requireJwtAuth, async (req, res) => {
  try {
    const categories = await getCategories();
    res.status(200).send(categories);
  } catch (error) {
    sendSafeError(res, error, 'Failed to retrieve categories', {
      log: '[/categories] Error retrieving categories',
    });
  }
});

module.exports = router;
