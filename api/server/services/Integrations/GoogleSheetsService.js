const { google } = require('googleapis');
const { logger } = require('@librechat/data-schemas');
const {
  createIntegration,
  getIntegrationById,
  getIntegrationsByUserIdAndType,
  updateIntegrationById,
  deleteIntegrationById,
} = require('~/models');
const { sheetsOAuthService } = require('./GoogleOAuthService');
const { getGoogleSheetsAnalysisPrompt } = require('~/app/clients/prompts');
const { extractChatText } = require('./utils/llmHelpers');
const { createIntegrationLLMClient } = require('./IntegrationModel');
const {
  checkIntegrationExpiry,
  needsAccessTokenRefresh,
  resolveIntegrationExpiry,
} = require('./utils/tokenExpiry');

/**
 * Google Sheets Service (OAuth-based)
 * Handles Google Sheets operations using OAuth tokens
 */
class GoogleSheetsService {
  /**
   * Get user's email from OAuth tokens
   * @param {Object} tokens - OAuth tokens
   * @returns {Promise<string>} User email
   */
  async getUserEmail(tokens) {
    try {
      const oauth2Client = sheetsOAuthService.getAuthenticatedClient(tokens);
      const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });

      const { data } = await oauth2.userinfo.get();
      return data.email;
    } catch (error) {
      logger.error('[GoogleSheetsService] Error getting user email', {
        error: error.message,
      });
      throw new Error('Failed to get user email');
    }
  }

  /**
   * Create a new Google Sheets integration
   * @param {Object} params - Integration parameters
   * @param {string} params.userId - User ID
   * @param {Object} params.tokens - OAuth tokens
   * @param {string} params.userEmail - User's email
   * @returns {Promise<Object>} Created integration
   */
  async createIntegration({ userId, tokens, userEmail }) {
    try {
      logger.info('[GoogleSheetsService] Creating Google Sheets integration', {
        userId,
        userEmail,
      });

      const now = Date.now();
      // Get token expiration time from environment (in minutes, default 1440 = 24 hours)
      const tokenExpiryMinutes = parseInt(
        process.env.GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES || '1440',
        10,
      );
      const tokenExpiryMs = tokenExpiryMinutes * 60 * 1000;

      const encryptedTokens = {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expiry_date: tokens.expiry_date,
        token_type: tokens.token_type,
        scope: tokens.scope,
      };

      const integration = await createIntegration({
        user: userId,
        type: 'google-sheets',
        name: `Google Sheets - ${userEmail}`,
        config: {
          userEmail,
          tokens: encryptedTokens,
          authorizedAt: now,
          expiresAt: now + tokenExpiryMs, // App-level token expiration (configurable via GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES)
        },
        status: 'active',
        metadata: {
          lastSyncedAt: new Date(),
          connectedAt: new Date(),
        },
      });

      logger.info('[GoogleSheetsService] Successfully created integration', {
        integrationId: integration._id,
        expiresAt: new Date(integration.config.expiresAt),
      });

      return integration;
    } catch (error) {
      logger.error('[GoogleSheetsService] Error creating integration', {
        error: error.message,
        stack: error.stack,
      });
      throw new Error(`Failed to create Google Sheets integration: ${error.message}`);
    }
  }

  /**
   * List all Google Sheets integrations for a user
   * @param {string} userId - User ID
   * @returns {Promise<Array>} Array of integrations
   */
  async listIntegrations(userId) {
    try {
      const integrations = await getIntegrationsByUserIdAndType(userId, 'google-sheets');

      return integrations;
    } catch (error) {
      logger.error('[GoogleSheetsService] Error listing integrations', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Check if the integration's connection is over: the app-level window has passed, or the
   * access token has expired with no refresh token
   * @param {Object} integration - Integration document
   * @returns {Object} { isExpired: boolean, expiresAt: number|undefined, reason: string }
   */
  checkTokenExpiry(integration) {
    return checkIntegrationExpiry(integration);
  }

  /**
   * Like {@link checkTokenExpiry}, but first refreshes an expired access token that can be
   * refreshed, so a live connection is not reported as expired
   * @param {Object} integration - Integration document
   * @returns {Promise<Object>} { isExpired: boolean, expiresAt: number|undefined, reason: string }
   */
  async resolveTokenExpiry(integration) {
    return resolveIntegrationExpiry(integration, (current) => this.refreshTokensIfNeeded(current));
  }

  /**
   * Refresh the access token if it has expired or is about to
   * @param {Object} integration - Integration document with OAuth `config.tokens`
   * @returns {Promise<Object>} Current tokens
   */
  async refreshTokensIfNeeded(integration) {
    const tokens = integration.config.tokens;
    if (!needsAccessTokenRefresh(integration)) {
      return tokens;
    }

    logger.info('[GoogleSheetsService] Token expired, refreshing...');

    const newTokens = await sheetsOAuthService.refreshAccessToken(tokens.refresh_token);
    const refreshedTokens = {
      ...tokens,
      access_token: newTokens.access_token,
      expiry_date: newTokens.expiry_date,
    };

    // Update tokens using data-schemas method
    await updateIntegrationById(integration._id, {
      config: {
        ...integration.config,
        tokens: refreshedTokens,
      },
    });

    return refreshedTokens;
  }

  /**
   * Get integration status
   * Handles both OAuth-based and legacy MindsDB integrations
   * @param {string} integrationId - Integration ID
   * @returns {Promise<Object>} Integration status
   */
  async getIntegrationStatus(integrationId) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      const tokens = integration.config.tokens;
      const isOAuth = !!tokens;

      let isExpired = false;
      let canRefresh = false;
      let expiryCheck = { isExpired: false, expiresAt: null };

      if (isOAuth) {
        // App-level window, or an access token that can no longer be refreshed
        expiryCheck = await this.resolveTokenExpiry(integration);
        isExpired = expiryCheck.isExpired;
        canRefresh = !!tokens.refresh_token;

        if (isExpired) {
          logger.warn('[GoogleSheetsService] Integration token expired', {
            integrationId,
            reason: expiryCheck.reason,
            expiredAt: new Date(expiryCheck.expiresAt),
          });
        }
      }

      return {
        integration,
        isExpired,
        canRefresh,
        isOAuth,
        expiryCheck,
      };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error getting integration status', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Disconnect (delete) a Google Sheets integration
   * Handles both OAuth-based and legacy MindsDB integrations
   * @param {string} integrationId - Integration ID
   * @returns {Promise<void>}
   */
  async disconnectIntegration(integrationId) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      logger.info('[GoogleSheetsService] Disconnecting integration', {
        integrationId,
        type: integration.config.tokens ? 'OAuth' : 'Legacy',
      });

      await deleteIntegrationById(integrationId);

      logger.info('[GoogleSheetsService] Successfully disconnected integration', {
        integrationId,
      });
    } catch (error) {
      logger.error('[GoogleSheetsService] Error disconnecting integration', {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * Update integration with selected spreadsheet and worksheet
   * @param {string} integrationId - Integration ID
   * @param {Object} selection - Selected spreadsheet and worksheet
   * @param {string} selection.spreadsheetId - Spreadsheet ID
   * @param {string} selection.spreadsheetName - Spreadsheet name
   * @param {string} selection.worksheetName - Worksheet name
   * @returns {Promise<Object>} Updated integration
   */
  async updateIntegrationSelection(integrationId, selection) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // Update configuration using data-schemas method
      const updatedIntegration = await updateIntegrationById(integrationId, {
        config: {
          ...integration.config,
          selectedSpreadsheet: {
            id: selection.spreadsheetId,
            name: selection.spreadsheetName,
            worksheet: selection.worksheetName,
          },
        },
        metadata: {
          ...integration.metadata,
          lastSyncedAt: new Date(),
        },
      });

      logger.info('[GoogleSheetsService] Updated integration selection', {
        integrationId,
        spreadsheetId: selection.spreadsheetId,
        worksheet: selection.worksheetName,
      });

      return updatedIntegration;
    } catch (error) {
      logger.error('[GoogleSheetsService] Error updating integration selection', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get authenticated Sheets API client
   * @param {string} integrationId - Integration ID
   * @returns {Promise<Object>} Sheets API client and integration
   */
  async getSheetsClient(integrationId) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // Check if this integration has OAuth tokens
      if (!integration.config.tokens) {
        throw new Error(
          'This integration does not have OAuth tokens. Please reconnect using OAuth.',
        );
      }

      const tokens = await this.refreshTokensIfNeeded(integration);

      const auth = sheetsOAuthService.getAuthenticatedClient(tokens);
      const sheets = google.sheets({ version: 'v4', auth });
      const drive = google.drive({ version: 'v3', auth });

      return { sheets, drive, integration };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error getting Sheets client', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * List user's spreadsheets from Google Drive
   * @param {string} integrationId - Integration ID
   * @param {number} maxResults - Maximum number of results
   * @returns {Promise<Array>} List of spreadsheets
   */
  async listSpreadsheets(integrationId, maxResults = 20) {
    try {
      const { drive } = await this.getSheetsClient(integrationId);

      const response = await drive.files.list({
        q: "mimeType='application/vnd.google-apps.spreadsheet'",
        pageSize: maxResults,
        fields: 'files(id, name, createdTime, modifiedTime, webViewLink)',
        orderBy: 'modifiedTime desc',
      });

      return response.data.files || [];
    } catch (error) {
      logger.error('[GoogleSheetsService] Error listing spreadsheets', {
        error: error.message,
      });
      throw new Error(`Failed to list spreadsheets: ${error.message}`);
    }
  }

  /**
    /**
     * Get spreadsheet data
     * @param {string} integrationId - Integration ID
     * @param {string} spreadsheetId - Spreadsheet ID
     * @param {string} range - Range to read (e.g., 'Sheet1!A1:Z1000')
     * @returns {Promise<Object>} Spreadsheet data
     */
  async getSpreadsheetData(integrationId, spreadsheetId, range = null) {
    try {
      // Set default range using environment variables if not provided
      if (!range) {
        const maxRows = parseInt(process.env.SHEETS_MAX_ROWS || '500', 10);
        const maxColumns = process.env.SHEETS_MAX_COLUMNS || 'Z';
        range = `A1:${maxColumns}${maxRows}`;
      }

      const { sheets } = await this.getSheetsClient(integrationId);

      const response = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range,
      });

      const rows = response.data.values || [];

      // Convert to array of objects if there are headers
      if (rows.length > 0) {
        const headers = rows[0];
        const data = rows.slice(1).map((row) => {
          const obj = {};
          headers.forEach((header, index) => {
            obj[header] = row[index] || '';
          });
          return obj;
        });

        return {
          headers,
          data,
          rawRows: rows,
          rowCount: rows.length - 1,
        };
      }

      return {
        headers: [],
        data: [],
        rawRows: [],
        rowCount: 0,
      };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error getting spreadsheet data', {
        error: error.message,
      });
      throw new Error(`Failed to get spreadsheet data: ${error.message}`);
    }
  }

  /**
   * Get spreadsheet metadata
   * @param {string} integrationId - Integration ID
   * @param {string} spreadsheetId - Spreadsheet ID
   * @returns {Promise<Object>} Spreadsheet metadata
   */
  async getSpreadsheetMetadata(integrationId, spreadsheetId) {
    try {
      const { sheets } = await this.getSheetsClient(integrationId);

      const response = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'properties,sheets(properties)',
      });

      return {
        title: response.data.properties.title,
        locale: response.data.properties.locale,
        timeZone: response.data.properties.timeZone,
        sheets: response.data.sheets.map((sheet) => ({
          title: sheet.properties.title,
          sheetId: sheet.properties.sheetId,
          index: sheet.properties.index,
          rowCount: sheet.properties.gridProperties?.rowCount,
          columnCount: sheet.properties.gridProperties?.columnCount,
        })),
      };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error getting spreadsheet metadata', {
        error: error.message,
      });
      throw new Error(`Failed to get spreadsheet metadata: ${error.message}`);
    }
  }

  /**
   * Query spreadsheet using natural language
   * @param {string} integrationId - Integration ID
   * @param {string} naturalQuery - Natural language query
   * @param {Object} req - Express request object (for getting LLM config)
   * @returns {Promise<Object>} Query results with LLM-processed response
   */
  async querySpreadsheetWithLLM(integrationId, naturalQuery, req, progressCallback = null) {
    /** Whole-query budget; user-selected models can be much slower than a small default */
    const timeoutMs = 120000;
    let timeoutHandle;

    // Progress tracking helper for SSE updates
    let parseLabel = 'Processing your sheets query';
    let connectLabel = 'Converting to sheets search syntax';
    /** Raw values behind each step's text, kept for every later event (for localized labels) */
    const stepParams = {};
    const emitProgress = (stepId, status, details = null, rawData = null, params = null) => {
      // Update persistent labels if details are provided
      if (stepId === 'parse' && details) parseLabel = details;
      if (stepId === 'connect' && details) connectLabel = details;
      if (params) stepParams[stepId] = params;
      if (progressCallback && typeof progressCallback === 'function') {
        const stepOrder = ['parse', 'connect', 'fetch', 'analyze', 'generate'];
        const currentStepIndex = stepOrder.indexOf(stepId);
        const stepStatus = (id) => {
          if (id === stepId) {
            return status;
          }
          return stepOrder.indexOf(id) < currentStepIndex ? 'complete' : 'pending';
        };

        const allSteps = [
          {
            id: 'parse',
            label: parseLabel,
            status: stepStatus('parse'),
          },
          {
            id: 'connect',
            label: connectLabel,
            status: stepStatus('connect'),
          },
          {
            id: 'fetch',
            label: details || 'Retrieving spreadsheet data',
            status: stepStatus('fetch'),
          },
          {
            id: 'analyze',
            label: 'Analyzing data with AI',
            status: stepStatus('analyze'),
          },
          {
            id: 'generate',
            label: 'Generating insights and response',
            status: stepId === 'generate' ? status : 'pending',
          },
        ].map((s) => ({
          ...s,
          ...(stepParams[s.id] && { params: stepParams[s.id] }),
          timestamp: Date.now(),
        }));

        // Filter out future pending steps to show "step-by-step" progression
        const steps = allSteps.filter((s) => s.status !== 'pending' || s.id === stepId);

        // Include rawData in progress update for real-time frontend preview
        progressCallback({ steps, rawData });
      }
    };

    try {
      // Create timeout promise
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('Sheets query operation timed out after 120 seconds'));
        }, timeoutMs);
      });

      // Emit initial parsing step
      const parseMessage = `The user is asking for "${naturalQuery}". I will now retrieve the spreadsheet data to analyze and answer the request.`;
      emitProgress('parse', 'processing', parseMessage, null, { query: naturalQuery });

      // Analysis runs on the model the user selected for this conversation
      let gptClient = null;
      let modelInitInfo = {
        model: null,
        endpoint: null,
        initialized: false,
        error: null,
        runtimeError: null,
        working: false,
      };

      try {
        gptClient = await createIntegrationLLMClient(req);
        modelInitInfo.model = gptClient.model;
        modelInitInfo.endpoint = gptClient.endpoint;
        modelInitInfo.initialized = true;
        modelInitInfo.clientType = gptClient.provider;
      } catch (initError) {
        logger.warn('[GoogleSheetsService] Analysis model unavailable, using heuristics', {
          error: initError.message,
        });
        modelInitInfo.error = {
          message: initError.message,
          stack: initError.stack,
          name: initError.name,
        };
        gptClient = null;
      }

      if (!gptClient && !modelInitInfo.error) {
        modelInitInfo.error = {
          message: 'Client not initialized (no client returned by provider configuration).',
          name: 'ClientUnavailable',
        };
      }

      let integration;
      try {
        integration = await Promise.race([getIntegrationById(integrationId), timeoutPromise]);
      } catch (getError) {
        logger.error('[GoogleSheetsService] Failed to get integration', {
          integrationId,
          error: getError.message,
        });
        throw new Error(`Failed to access spreadsheet integration: ${getError.message}`);
      }

      if (!integration) {
        throw new Error('Integration not found');
      }

      // Connect to Google Sheets
      emitProgress('connect', 'processing');

      const selectedSpreadsheet = integration.config.selectedSpreadsheet;
      if (!selectedSpreadsheet) {
        throw new Error('No Google sheet connected. Please connect a Google sheet first.');
      }
      const spreadsheetId = selectedSpreadsheet.id;
      const worksheetName = selectedSpreadsheet.worksheet;

      // Update connect step with spreadsheet name
      const connectDetails = `Connected to Google Sheet: ${selectedSpreadsheet.name}`;
      emitProgress('connect', 'complete', connectDetails, null, {
        sheetName: selectedSpreadsheet.name,
      });

      // Fetch data from spreadsheet
      emitProgress('fetch', 'processing');

      // Fetch spreadsheet data with error handling
      let spreadsheetData;
      try {
        const maxRows = parseInt(process.env.SHEETS_MAX_ROWS || '500', 10);
        const maxColumns = process.env.SHEETS_MAX_COLUMNS || 'Z';
        const range = `${worksheetName}!A1:${maxColumns}${maxRows}`;
        spreadsheetData = await Promise.race([
          this.getSpreadsheetData(integrationId, spreadsheetId, range),
          timeoutPromise,
        ]);
      } catch (fetchError) {
        logger.error('[GoogleSheetsService] Failed to fetch spreadsheet data', {
          integrationId,
          error: fetchError.message,
        });
        throw new Error(`Failed to fetch spreadsheet data: ${fetchError.message}`);
      }

      // Update fetch step with row count
      const rowCount = spreadsheetData?.rawRows?.length || 0;
      const fetchDetails =
        rowCount > 0
          ? `Retrieving spreadsheet data (${rowCount} rows)`
          : 'Retrieving spreadsheet data';
      const rawData = {
        rows: spreadsheetData.data,
        headers: spreadsheetData.headers,
      };
      emitProgress('fetch', rowCount > 0 ? 'complete' : 'processing', fetchDetails, rawData, {
        rowCount,
      });

      if (!spreadsheetData || !spreadsheetData.rawRows || spreadsheetData.rawRows.length === 0) {
        return {
          answer:
            'The spreadsheet appears to be empty or could not be read. Please ensure your sheet has data and try again.',
          context: {
            spreadsheetId,
            worksheetName,
            rowsUsed: 0,
          },
        };
      }

      // Use LLM to intelligently filter data based on the query
      emitProgress('analyze', 'processing', 'Analyzing query and applying filters with AI');

      let filteredData;
      try {
        filteredData = await Promise.race([
          this.applyLLMBasedFilters(
            naturalQuery,
            spreadsheetData.rawRows,
            spreadsheetData.headers,
            gptClient,
          ),
          timeoutPromise,
        ]);
      } catch {
        // Fallback: return all data without filtering
        filteredData = {
          headers: spreadsheetData.headers,
          rows: spreadsheetData.rawRows.slice(1),
          totalRows: spreadsheetData.rawRows.length - 1,
          filteredRows: spreadsheetData.rawRows.length - 1,
          appliedFilters: [],
        };
      }

      // Update analyze step with schema information
      const schemaInfo = {
        totalColumns: spreadsheetData.headers.length,
        columnNames: spreadsheetData.headers,
        totalRows: filteredData.totalRows,
        retrievedColumns: filteredData.headers,
        retrievedRows: filteredData.filteredRows,
        appliedFilters: filteredData.appliedFilters,
      };

      emitProgress('analyze', 'processing', 'Analyzing data with AI', {
        rows: filteredData.rows.slice(0, 10),
        headers: filteredData.headers,
        schema: schemaInfo,
      });

      // Analyze data with LLM
      // Process data with GPT client for sheets analysis
      let answer;
      try {
        answer = await Promise.race([
          this.processDataWithLLM(
            naturalQuery,
            [filteredData.headers, ...filteredData.rows],
            {
              name: selectedSpreadsheet.name,
              worksheet: worksheetName,
              schema: schemaInfo,
            },
            gptClient,
          ),
          timeoutPromise,
        ]);
        if (answer?.modelWorking || answer?.success) {
          modelInitInfo.working = true;
        }
        if (answer?.modelRunError) {
          modelInitInfo.runtimeError = answer.modelRunError;
        }
      } catch (processError) {
        modelInitInfo.runtimeError = {
          message: processError.message,
          stack: processError.stack,
          name: processError.name,
        };
        // Fallback: return structured data info
        answer = {
          answer: `Retrieved ${filteredData.filteredRows} rows with columns: ${filteredData.headers.join(', ')}. Applied filters: ${filteredData.appliedFilters.length > 0 ? filteredData.appliedFilters.join('; ') : 'None'}`,
          thinking: '',
          reason: processError.message,
          success: false,
        };
      }

      // Generate comprehensive response
      emitProgress('generate', 'processing');

      // Mark all steps as complete
      emitProgress('generate', 'complete');

      // Ensure answer has correct structure
      const finalResponse =
        typeof answer === 'string'
          ? { answer, thinking: '', reason: '', success: true }
          : { ...answer, thinking: answer.thinking || '' };

      return {
        ...finalResponse,
        context: {
          spreadsheetId,
          worksheetName,
          rowsUsed: filteredData.filteredRows,
          totalRows: filteredData.totalRows,
          appliedFilters: filteredData.appliedFilters,
          schema: schemaInfo,
        },
      };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error querying spreadsheet with LLM', {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    } finally {
      // Clear timeout
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Apply LLM-based intelligent filtering to spreadsheet data
   * Uses LLM to understand query and apply appropriate filters
   * @param {string} query - User's natural language query
   * @param {Array} rawData - Raw spreadsheet data (2D array with headers)
   * @param {Array} headers - Column headers
   * @param {Object} gptClient - GPT client for analysis
   * @returns {Promise<Object>} Filtered data with applied filters
   */
  async applyLLMBasedFilters(query, rawData, headers, gptClient) {
    try {
      const dataRows = rawData.slice(1);
      const normalizedHeaders = headers.map((h) => String(h || ''));

      const normalizeText = (value) =>
        String(value || '')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');

      const resolveHeaderMatch = (candidate) => {
        if (!candidate) return null;
        const candidateText = String(candidate).trim();
        if (!candidateText) return null;

        // 1. Exact case-sensitive match
        const exactMatch = normalizedHeaders.find((h) => h === candidateText);
        if (exactMatch) return exactMatch;

        // 2. Case-insensitive match
        const caseInsensitiveMatch = normalizedHeaders.find(
          (h) => h.toLowerCase() === candidateText.toLowerCase(),
        );
        if (caseInsensitiveMatch) return caseInsensitiveMatch;

        // 3. Normalize both by removing spaces, special chars, and case
        const normalizedCandidate = normalizeText(candidateText);
        const normalizedMatch = normalizedHeaders.find(
          (h) => normalizeText(h) === normalizedCandidate,
        );
        if (normalizedMatch) return normalizedMatch;

        // 4. Partial match - check if normalized candidate is contained in or contains normalized header
        const partialMatch = normalizedHeaders.find((h) => {
          const normalizedHeader = normalizeText(h);
          // Both directions: candidate in header OR header in candidate
          return (
            (normalizedHeader.includes(normalizedCandidate) && normalizedCandidate.length > 2) ||
            (normalizedCandidate.includes(normalizedHeader) && normalizedHeader.length > 2)
          );
        });
        if (partialMatch) return partialMatch;

        return null;
      };

      const parseNumericValue = (value) => {
        if (value === null || value === undefined) return NaN;
        const str = String(value).trim();
        if (!str) return NaN;
        const normalized = str
          .replace(/\(([^)]+)\)/, '-$1')
          .replace(/[^0-9.-]/g, '')
          .replace(/(\..*)\./g, '$1');
        const parsed = parseFloat(normalized);
        return Number.isNaN(parsed) ? NaN : parsed;
      };

      if (!gptClient || typeof gptClient.chatCompletion !== 'function') {
        return {
          headers,
          rows: dataRows,
          totalRows: dataRows.length,
          filteredRows: dataRows.length,
          appliedFilters: [],
        };
      }

      // Create a data preview for the LLM
      const dataPreview = dataRows.slice(0, 5).map((row) => {
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = row[idx] || '';
        });
        return obj;
      });

      // Ask LLM to analyze the query and determine what to filter
      const filterPrompt = `You are a data filtering assistant. Analyze this user query and determine:
1. Which columns to include (if the query specifies certain columns)
2. How many rows to return or which rows to filter
3. WHERE conditions (field = value, field > value, etc.)

User Query: "${query}"

Available Columns (use EXACT names with exact spacing and capitalization):
${JSON.stringify(headers)}

Sample Data (first 5 rows):
${JSON.stringify(dataPreview, null, 2)}

Total rows available: ${dataRows.length}

Respond in this JSON format ONLY (no other text):
{
  "columnsToInclude": ["column1", "column2"],
  "rowLimit": null,
  "lastRows": null,
  "rowRange": null,
  "whereConditions": [
    {"column": "columnName", "operator": "=", "value": "value", "dataType": "string|number|date"}
  ],
  "description": "brief description of filters applied"
}

CRITICAL COLUMN MATCHING RULES:
- ALWAYS use the EXACT column names from the "Available Columns" list
- DO NOT modify, abbreviate, or change the column names
- Column names may have spaces (e.g., "Total Amount", "Customer Name")
- Column names may have mixed case (e.g., "ProductID", "Product ID", "product id")
- When user says "total amount", match to "Total Amount" (exact match from list)
- When user says "price" or "Product Name", match to the exact column name in the list
- The backend will intelligently match variations, but YOU must use exact column names from the list

Guidelines:
- columnsToInclude: array of EXACT column names from available columns, or null for all columns
- rowLimit: number of rows to return (for "first N", "top N"), or null
- lastRows: number of rows from the end (for "last N", "bottom N", "end N"), or null
- rowRange: {start: 1, end: 10} for specific range like "rows X to Y", or null
- whereConditions: array of conditions, empty if none. Operators: =, !=, >, <, >=, <=, contains, startswith, endswith
- dataType: infer from values - use "number" for numeric, "date" for dates, "string" for text
- For "Total Amount greater than 500": column="Total Amount", operator=">", value="500", dataType="number"
- For "price > 500": find matching column (e.g., "Price" or "Product Price"), use exact match, operator=">", value="500", dataType="number"
- For "product name contains laptop": column="Product Name" (or exact match), operator="contains", value="laptop", dataType="string"
- ALWAYS use the exact column name as shown in "Available Columns"
- If query asks for "first N" or "top N" use rowLimit
- If query asks for "last N" or "bottom N" use lastRows
- If query asks for "rows X to Y" use rowRange
- Keywords for last: last, bottom, end, tail
- Keywords for first: first, top, head, beginning
- When extracting columns from user query with spaces, match them to available columns intelligently
- E.g., user says "total amount" → match to "Total Amount" if it exists in the columns list`;

      const response = await gptClient.chatCompletion({
        payload: [
          {
            role: 'system',
            content: 'You are a JSON-only response assistant. Always respond with valid JSON only.',
          },
          { role: 'user', content: filterPrompt },
        ],
      });

      const responseText = extractChatText(response);

      // Parse the JSON response
      let filterInstructions;
      try {
        // Extract JSON from response (in case there's extra text)
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          filterInstructions = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error('No JSON found in response');
        }
      } catch {
        return {
          headers,
          rows: dataRows,
          totalRows: dataRows.length,
          filteredRows: dataRows.length,
          appliedFilters: [],
        };
      }

      // Apply filters based on LLM instructions
      let filteredRows = dataRows;
      let appliedFilters = [];

      // Apply WHERE conditions first (most restrictive)
      if (
        filterInstructions.whereConditions &&
        Array.isArray(filterInstructions.whereConditions) &&
        filterInstructions.whereConditions.length > 0
      ) {
        for (const condition of filterInstructions.whereConditions) {
          const { column, operator, value, dataType } = condition;
          const resolvedColumn = resolveHeaderMatch(column);
          const columnIndex = resolvedColumn ? headers.indexOf(resolvedColumn) : -1;

          if (columnIndex === -1) continue; // Skip if column not found

          filteredRows = filteredRows.filter((row) => {
            const cellValue = row[columnIndex];

            if (cellValue === null || cellValue === undefined || cellValue === '') {
              return false;
            }

            // Convert to appropriate type for comparison
            let compareValue = cellValue;
            let compareTarget = value;

            if (dataType === 'number') {
              compareValue = parseNumericValue(cellValue);
              compareTarget = parseNumericValue(value);
              if (Number.isNaN(compareValue) || Number.isNaN(compareTarget)) {
                return false;
              }
            } else if (dataType === 'date') {
              compareValue = new Date(cellValue).getTime();
              compareTarget = new Date(value).getTime();
            } else {
              compareValue = String(cellValue).toLowerCase();
              compareTarget = String(value).toLowerCase();
            }

            // Apply operator
            switch (operator.toLowerCase()) {
              case '=':
              case '==':
              case 'equals':
                return compareValue === compareTarget;
              case '!=':
              case '<>':
              case 'notequals':
                return compareValue !== compareTarget;
              case '>':
              case 'gt':
                return compareValue > compareTarget;
              case '<':
              case 'lt':
                return compareValue < compareTarget;
              case '>=':
              case 'gte':
                return compareValue >= compareTarget;
              case '<=':
              case 'lte':
                return compareValue <= compareTarget;
              case 'contains':
                return String(compareValue).includes(String(compareTarget));
              case 'startswith':
                return String(compareValue).startsWith(String(compareTarget));
              case 'endswith':
                return String(compareValue).endsWith(String(compareTarget));
              default:
                return true;
            }
          });

          appliedFilters.push(`${resolvedColumn || column} ${operator} ${value}`);
        }
      }

      // Apply row range after WHERE (if specified)
      if (filterInstructions.rowRange) {
        const start = Math.max(0, filterInstructions.rowRange.start - 1);
        const end = Math.min(filteredRows.length, filterInstructions.rowRange.end);
        filteredRows = filteredRows.slice(start, end);
        appliedFilters.push(
          `Rows ${filterInstructions.rowRange.start}-${filterInstructions.rowRange.end}`,
        );
      }
      // Apply last rows (get from end of filtered data)
      else if (filterInstructions.lastRows && filterInstructions.lastRows > 0) {
        const startIdx = Math.max(0, filteredRows.length - filterInstructions.lastRows);
        filteredRows = filteredRows.slice(startIdx);
        appliedFilters.push(`Last ${filterInstructions.lastRows} rows`);
      }
      // Apply row limit (first N rows)
      else if (filterInstructions.rowLimit && filterInstructions.rowLimit > 0) {
        filteredRows = filteredRows.slice(0, filterInstructions.rowLimit);
        appliedFilters.push(`First ${filterInstructions.rowLimit} rows`);
      }

      // Apply column filtering
      let selectedHeaders = headers;
      if (
        filterInstructions.columnsToInclude &&
        Array.isArray(filterInstructions.columnsToInclude) &&
        filterInstructions.columnsToInclude.length > 0
      ) {
        const resolvedColumns = filterInstructions.columnsToInclude
          .map((col) => resolveHeaderMatch(col))
          .filter(Boolean);

        const validColumns =
          resolvedColumns.length > 0
            ? resolvedColumns
            : filterInstructions.columnsToInclude.filter((col) => headers.includes(col));

        if (validColumns.length > 0) {
          selectedHeaders = validColumns;
          appliedFilters.push(`Columns: ${selectedHeaders.join(', ')}`);
        }
      }

      // Infer columns from query text if none specified
      if (selectedHeaders === headers) {
        const normalizedQuery = normalizeText(query);
        const wordTokens = query.match(/\b[\w\s]+\b/g) || [];
        const queryWords = wordTokens
          .map((w) => w.trim())
          .filter((w) => w.length > 1)
          .map((w) => normalizeText(w))
          .filter((w) => w.length > 0);

        const inferredColumns = headers.filter((h) => {
          const normalizedHeader = normalizeText(h);
          if (normalizedHeader.length === 0) return false;

          // Exact normalized match
          if (normalizedQuery.includes(normalizedHeader)) return true;

          // Check if any multi-word phrase in query matches header
          for (const word of queryWords) {
            if (normalizedHeader.includes(word) && word.length > 2) return true;
          }

          return false;
        });

        if (inferredColumns.length > 0) {
          selectedHeaders = inferredColumns;
          appliedFilters.push(`Columns: ${selectedHeaders.join(', ')}`);
        }
      }

      // Map headers to column indices
      const columnIndices = selectedHeaders
        .map((header) => headers.indexOf(header))
        .filter((idx) => idx !== -1);

      // Filter columns from each row
      const columnFilteredRows = filteredRows.map((row) => {
        return columnIndices.map((idx) => row[idx] || '');
      });

      return {
        headers: selectedHeaders,
        rows: columnFilteredRows,
        totalRows: dataRows.length,
        filteredRows: columnFilteredRows.length,
        appliedFilters,
        filterInstructions,
      };
    } catch (error) {
      logger.error('[GoogleSheetsService] Error applying LLM filters', {
        error: error.message,
        stack: error.stack,
      });

      // Return all data if filtering fails
      return {
        headers,
        rows: rawData.slice(1),
        totalRows: rawData.length - 1,
        filteredRows: rawData.length - 1,
        appliedFilters: [],
      };
    }
  }

  /**
   * Extract and analyze query parameters for specific rows, columns, and filters
   * @param {string} query - User's natural language query
   * @param {Array} headers - Column headers from spreadsheet
   * @returns {Object} Parsed query parameters
   */
  parseQueryParameters(query, headers = []) {
    const lowerQuery = query.toLowerCase();
    const params = {
      rowCount: null,
      rowType: 'specific', // 'first', 'last', 'specific', 'range', 'all'
      columnFilter: [],
      startRow: 1,
      endRow: null,
      filterConditions: [],
      hasSpecificRequest: false,
    };

    // Parse row count
    const rowPatterns = [
      { pattern: /first\s+(\d+)\s+rows?/i, type: 'first' },
      { pattern: /last\s+(\d+)\s+rows?/i, type: 'last' },
      { pattern: /top\s+(\d+)\s+rows?/i, type: 'first' },
      { pattern: /row\s+(\d+)\s+to\s+(\d+)/i, type: 'range' },
      { pattern: /rows?\s+(\d+)\s*-\s*(\d+)/i, type: 'range' },
      { pattern: /(\d+)(?:st|nd|rd|th)?\s+rows?/i, type: 'specific' },
      { pattern: /show\s+(?:me\s+)?(\d+)/i, type: 'specific' },
      { pattern: /give\s+(?:me\s+)?(\d+)/i, type: 'specific' },
    ];

    for (const { pattern, type } of rowPatterns) {
      const match = query.match(pattern);
      if (match) {
        if (type === 'range' && match[2]) {
          params.startRow = Math.max(1, parseInt(match[1], 10));
          params.endRow = parseInt(match[2], 10);
          params.rowType = 'range';
          params.rowCount = params.endRow - params.startRow + 1;
          params.hasSpecificRequest = true;
          break;
        } else if (match[1]) {
          const num = parseInt(match[1], 10);
          if (num > 0 && num <= 1000) {
            params.rowCount = num;
            params.rowType = type;
            params.hasSpecificRequest = true;
            break;
          }
        }
      }
    }

    // Parse column filter (which columns user wants)
    const columnKeywords = ['column', 'field', 'attribute', 'property'];
    for (const keyword of columnKeywords) {
      const columnPattern = new RegExp(
        `(?:${keyword}s?|select|from)\\s+([\\w\\s,]+?)(?:from|where|and|in|if|with|$)`,
        'i',
      );
      const match = query.match(columnPattern);
      if (match) {
        const columnStr = match[1].trim();
        // Parse comma-separated or "and" separated columns
        const columns = columnStr
          .split(/,|and/)
          .map((col) => col.trim())
          .filter((col) => col.length > 0);

        // Try to match against headers
        const matchedColumns = [];
        for (const col of columns) {
          const headerMatch = headers.find(
            (h) =>
              h.toLowerCase().includes(col.toLowerCase()) ||
              col.toLowerCase().includes(h.toLowerCase()),
          );
          if (headerMatch) {
            matchedColumns.push(headerMatch);
          }
        }

        if (matchedColumns.length > 0) {
          params.columnFilter = matchedColumns;
          params.hasSpecificRequest = true;
        }
      }
    }

    // Check if user wants all data
    if (
      lowerQuery.includes('all') &&
      (lowerQuery.includes('data') || lowerQuery.includes('rows'))
    ) {
      params.rowType = 'all';
      params.hasSpecificRequest = true;
    }

    return params;
  }

  /**
   * Filter spreadsheet data based on parsed query parameters
   * @param {Array} data - Full spreadsheet data (2D array with headers in first row)
   * @param {Object} queryParams - Parsed query parameters from parseQueryParameters
   * @returns {Object} Filtered data with metadata
   */
  filterDataByQuery(data, queryParams) {
    const headers = data[0] || [];
    const rows = data.slice(1);

    let filteredRows = rows;
    let appliedFilters = [];

    // Apply row filtering
    if (queryParams.rowType === 'first' && queryParams.rowCount) {
      filteredRows = rows.slice(0, queryParams.rowCount);
      appliedFilters.push(`First ${queryParams.rowCount} rows`);
    } else if (queryParams.rowType === 'last' && queryParams.rowCount) {
      filteredRows = rows.slice(Math.max(0, rows.length - queryParams.rowCount));
      appliedFilters.push(`Last ${queryParams.rowCount} rows`);
    } else if (queryParams.rowType === 'range') {
      const startIdx = Math.max(0, queryParams.startRow - 1);
      const endIdx = Math.min(rows.length, queryParams.endRow);
      filteredRows = rows.slice(startIdx, endIdx);
      appliedFilters.push(`Rows ${queryParams.startRow}-${queryParams.endRow}`);
    } else if (queryParams.rowType === 'specific' && queryParams.rowCount) {
      filteredRows = rows.slice(0, queryParams.rowCount);
      appliedFilters.push(`${queryParams.rowCount} rows`);
    }
    // 'all' means no row filtering

    // Apply column filtering
    let selectedHeaders = headers;
    if (queryParams.columnFilter && queryParams.columnFilter.length > 0) {
      selectedHeaders = queryParams.columnFilter;
      appliedFilters.push(`Columns: ${selectedHeaders.join(', ')}`);
    }

    // Map headers to column indices
    const columnIndices = selectedHeaders
      .map((header) => headers.indexOf(header))
      .filter((idx) => idx !== -1);

    // Filter columns from each row
    const columnFilteredRows = filteredRows.map((row) => {
      return columnIndices.map((idx) => row[idx] || '');
    });

    return {
      headers: selectedHeaders,
      rows: columnFilteredRows,
      totalRows: rows.length,
      filteredRows: filteredRows.length,
      appliedFilters,
      queryParams,
    };
  }

  /**
   * Extract number of rows from natural language query (keyword-based, no LLM)
   * @param {string} query - User's natural language query
   * @returns {number|null} Number of rows to return, or null if not specified
   */
  parseRowsFromQuery(query) {
    // Match patterns like "1st row", "first row", "first 5 rows", "give me 3 rows"
    const patterns = [
      /(\d+)(?:st|nd|rd|th)?\s+rows?/i, // "5 rows", "3rd row"
      /first\s+(\d+)\s+rows?/i, // "first 5 rows"
      /last\s+(\d+)\s+rows?/i, // "last 10 rows"
      /top\s+(\d+)\s+rows?/i, // "top 5 rows"
      /(\d+)\s+rows?/i, // "5 rows"
      /show\s+(\d+)/i, // "show 5"
    ];

    // Try to find a number
    for (const pattern of patterns) {
      const match = query.match(pattern);
      if (match && match[1]) {
        const num = parseInt(match[1], 10);
        if (num > 0 && num <= 1000) {
          return num;
        }
      }
    }

    // Check for ordinal patterns like "1st row", "2nd row", etc.
    const ordinalMatch = query.match(/^(\d+)(?:st|nd|rd|th)?\s+row\b/i);
    if (ordinalMatch && ordinalMatch[1]) {
      return parseInt(ordinalMatch[1], 10);
    }

    return null;
  }

  /**
   * Process spreadsheet data with GPT for intelligent analysis
   * @param {string} query - User's natural language query
   * @param {Array} data - Spreadsheet data (2D array)
   * @param {Object} spreadsheetInfo - Spreadsheet metadata
   * @param {Object} gptClient - GPT client for analysis
   * @returns {Promise<Object>} { answer: string, thinking: string, model: string, reason: string, success: boolean }
   */
  async processDataWithLLM(query, data, spreadsheetInfo, gptClient) {
    const result = {
      answer: '',
      thinking: '',
      reason: '',
      success: false,
    };

    try {
      const headers = data[0] || [];
      const rows = data.slice(1);

      // Create schema summary for thinking section
      const schemaSummary = {
        spreadsheet: spreadsheetInfo.name,
        worksheet: spreadsheetInfo.worksheet,
        columns: headers,
        columnCount: headers.length,
        totalRows: rows.length,
        schema: spreadsheetInfo.schema || null,
      };

      // First, try keyword parsing to get requested row count
      let requestedRows = this.parseRowsFromQuery(query);

      const dataPreview = rows.slice(0, 10).map((row) => {
        const obj = {};
        headers.forEach((header, index) => {
          obj[header] = row[index] || '';
        });
        return obj;
      });

      const systemPrompt = getGoogleSheetsAnalysisPrompt(
        spreadsheetInfo,
        headers,
        JSON.stringify(dataPreview, null, 2),
        rows.length,
      );

      // If GPT client available, use it for intelligent analysis
      if (gptClient && typeof gptClient.chatCompletion === 'function') {
        try {
          const response = await gptClient.chatCompletion({
            payload: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: query },
            ],
          });

          const text = extractChatText(response);
          result.answer = typeof text === 'string' ? text : JSON.stringify(text);
          result.thinking = JSON.stringify(schemaSummary, null, 2);
          result.success = true;
          result.reason = 'LLM analysis complete';
          result.modelWorking = true; // Mark model as working

          return result;
        } catch (gptError) {
          result.modelRunError = {
            message: gptError.message,
            stack: gptError.stack,
            name: gptError.name,
          };
          // Fall through to keyword-based approach
        }
      }
      if (!gptClient) {
        result.modelRunError = {
          message: 'GPT client not available (client not initialized).',
          name: 'ClientUnavailable',
        };
      }

      // Fallback: keyword-based row extraction
      if (!requestedRows) {
        if (query.toLowerCase().includes('all') || query.toLowerCase().includes('data')) {
          requestedRows = rows.length;
        } else {
          requestedRows = Math.min(rows.length, 10);
        }
      }

      requestedRows = Math.min(requestedRows, rows.length);
      const selectedRows = rows.slice(0, requestedRows);

      logger.info('[GoogleSheetsService] Using keyword-based fallback', {
        query,
        requestedRows,
        selectedRows: selectedRows.length,
      });

      // Create markdown table
      const headerRow = '| ' + headers.join(' | ') + ' |';
      const separatorRow = '| ' + headers.map(() => '---').join(' | ') + ' |';
      const dataRows = selectedRows
        .map((row) => {
          const cells = headers.map((header, colIdx) => {
            const value = row[colIdx];
            return value !== null && value !== undefined ? String(value) : '';
          });
          return '| ' + cells.join(' | ') + ' |';
        })
        .join('\n');

      let tableText = `**${spreadsheetInfo.name} - ${spreadsheetInfo.worksheet}** (showing ${selectedRows.length} of ${rows.length} rows)\n\n${headerRow}\n${separatorRow}\n${dataRows}`;

      if (selectedRows.length < rows.length) {
        tableText += `\n\n_... and ${rows.length - selectedRows.length} more rows available_`;
      }

      result.answer = tableText;
      result.thinking = JSON.stringify(schemaSummary, null, 2);
      result.success = true;
      result.reason = `Fallback: Extracted ${selectedRows.length} rows (model unavailable)`;

      return result;
    } catch (error) {
      logger.error('[GoogleSheetsService] Error processing data', {
        error: error.message,
        stack: error.stack,
      });

      // Final fallback: return all rows as table
      const headers = data[0] || [];
      const rows = data.slice(1);
      const rowsToShow = Math.min(rows.length, 100);
      const headerRow = '| ' + headers.join(' | ') + ' |';
      const separatorRow = '| ' + headers.map(() => '---').join(' | ') + ' |';
      const dataRows = rows
        .slice(0, rowsToShow)
        .map((row) => {
          const cells = headers.map((header, colIdx) => {
            const value = row[colIdx];
            return value !== null && value !== undefined ? String(value) : '';
          });
          return '| ' + cells.join(' | ') + ' |';
        })
        .join('\n');

      let tableText = `**${spreadsheetInfo.name} - ${spreadsheetInfo.worksheet}** (${rows.length} rows)\n\n${headerRow}\n${separatorRow}\n${dataRows}`;
      if (rows.length > rowsToShow) {
        tableText += `\n\n_... and ${rows.length - rowsToShow} more rows_`;
      }

      const schemaSummary = {
        spreadsheet: spreadsheetInfo.name,
        worksheet: spreadsheetInfo.worksheet,
        columns: headers,
        columnCount: headers.length,
        totalRows: rows.length,
      };

      result.answer = tableText;
      result.thinking = JSON.stringify(schemaSummary, null, 2);
      result.success = false;
      result.reason = `Fallback mode: ${error.message}`;
      return result;
    }
  }
}

module.exports = new GoogleSheetsService();
