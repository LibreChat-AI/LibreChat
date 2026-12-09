const express = require('express');
const { createMarketplaceRouter } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const db = require('~/models');

const router = express.Router();

router.use(requireJwtAuth);
router.use(configMiddleware);
router.use(
  createMarketplaceRouter({
    hasCapability,
    getRoleByName: db.getRoleByName,
    getUserPrincipals: db.getUserPrincipals,
    browseListings: db.browseListings,
    getListingDetail: db.getListingDetail,
    getListingAuthors: db.getListingAuthors,
    getPromotedListings: db.getPromotedListings,
  }),
);

module.exports = router;
