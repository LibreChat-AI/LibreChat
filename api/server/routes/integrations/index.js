const express = require('express');
const { listUserIntegrations } = require('~/server/controllers/integrations');
const { requireJwtAuth } = require('~/server/middleware');

const router = express.Router();

// Import integration-specific routes
const sheetsRoutes = require('./sheets');
const gmailRoutes = require('./gmail');
const youtubeRoutes = require('./youtube');

// General integration routes
router.get('/list', requireJwtAuth, listUserIntegrations);

// Mount integration-specific routes
router.use('/sheets', sheetsRoutes);
router.use('/gmail', gmailRoutes);
router.use('/youtube', youtubeRoutes);

// Future integrations can be added here:
// router.use('/airtable', airtableRoutes);
// router.use('/notion', notionRoutes);
// router.use('/salesforce', salesforceRoutes);

module.exports = router;
