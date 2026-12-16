const {
  initiateGoogleSheetsAuth,
  handleGoogleSheetsOAuthCallback,
  listGoogleSheetsIntegrations,
  getGoogleSheetsStatus,
  disconnectGoogleSheets,
  listSpreadsheets,
  getSpreadsheetData,
  getSpreadsheetMetadata,
  updateSpreadsheetSelection,
  queryGoogleSheets,
  queryGoogleSheetsSSE,
} = require('~/server/controllers/integrations/GoogleSheetsController');
const { createIntegrationRouter } = require('./router');

/**
 * Google Sheets Integration Routes
 * Uses the standard integration router factory for common routes
 * Adds Sheets-specific routes via customRoutes
 */
const router = createIntegrationRouter(
  {
    // Standard OAuth routes
    initiateAuth: initiateGoogleSheetsAuth,
    handleOAuthCallback: handleGoogleSheetsOAuthCallback,

    // Standard integration management routes
    listIntegrations: listGoogleSheetsIntegrations,
    getStatus: getGoogleSheetsStatus,
    disconnect: disconnectGoogleSheets,

    // Standard query route
    query: queryGoogleSheets,
  },
  {
    // Sheets-specific routes
    customRoutes: (router, requireJwtAuth, configMiddleware, queryMiddleware) => {
      // SSE endpoint for real-time progress
      router.get('/query-sse/:id', ...queryMiddleware, queryGoogleSheetsSSE);

      // Spreadsheet selection endpoint
      router.put('/:id/selection', requireJwtAuth, updateSpreadsheetSelection);

      // Spreadsheet data endpoints (unique to Sheets)
      router.get('/spreadsheets/:id', requireJwtAuth, listSpreadsheets);
      router.get('/data/:id/:spreadsheetId', requireJwtAuth, getSpreadsheetData);
      router.get('/metadata/:id/:spreadsheetId', requireJwtAuth, getSpreadsheetMetadata);
    },
  },
);

module.exports = router;
