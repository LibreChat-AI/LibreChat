const { google } = require('googleapis');
const { logger } = require('@librechat/data-schemas');
const {
  createIntegration,
  getIntegrationById,
  getIntegrationsByUserIdAndType,
  updateIntegrationById,
  deleteIntegrationById,
} = require('~/models');
const { gmailOAuthService } = require('./GoogleOAuthService');
const { getGmailConversionPrompt, getGmailAnalysisPrompt } = require('~/app/clients/prompts');
const { extractChatText } = require('./utils/llmHelpers');
const { createIntegrationLLMClient } = require('./IntegrationModel');
const {
  checkIntegrationExpiry,
  needsAccessTokenRefresh,
  resolveIntegrationExpiry,
} = require('./utils/tokenExpiry');

/**
 * Gmail API Service
 * Handles Gmail API operations for querying and fetching emails
 */
class GmailService {
  /**
   * Create a new Gmail integration
   * @param {Object} params - Integration parameters
   * @param {string} params.userId - User ID
   * @param {Object} params.tokens - OAuth tokens from Google
   * @param {string} params.userEmail - User's Gmail address
   * @returns {Promise<Object>} Created integration
   */
  async createIntegration({ userId, tokens, userEmail }) {
    try {
      logger.info('[GmailService] Creating Gmail integration', {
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

      const integration = await createIntegration({
        user: userId,
        type: 'gmail',
        name: userEmail || 'Gmail Account',
        config: {
          userEmail,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          tokenType: tokens.token_type,
          expiryDate: tokens.expiry_date,
          scope: tokens.scope,
          authorizedAt: now,
          expiresAt: now + tokenExpiryMs, // App-level token expiration (configurable via GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES)
        },
        status: 'active',
        metadata: {
          lastSyncedAt: new Date(),
          connectedAt: new Date(),
        },
      });

      logger.info('[GmailService] Successfully created Gmail integration', {
        integrationId: integration._id,
        expiresAt: new Date(integration.config.expiresAt),
      });

      return integration;
    } catch (error) {
      logger.error('[GmailService] Error creating integration', {
        error: error.message,
        stack: error.stack,
      });
      throw new Error(`Failed to create Gmail integration: ${error.message}`);
    }
  }

  /**
   * Get user's Gmail address
   * @param {Object} tokens - OAuth tokens
   * @returns {Promise<string>} User's email address
   */
  async getUserEmail(tokens) {
    try {
      const auth = gmailOAuthService.getAuthenticatedClient(tokens);
      const oauth2 = google.oauth2({ version: 'v2', auth });

      const { data } = await oauth2.userinfo.get();

      return data.email;
    } catch (error) {
      logger.error('[GmailService] Error getting user email', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Refresh the access token if it has expired or is about to
   * @param {Object} integration - Integration document
   * @returns {Promise<Object>} Updated tokens
   */
  async refreshTokensIfNeeded(integration) {
    try {
      if (needsAccessTokenRefresh(integration)) {
        logger.info('[GmailService] Refreshing expired tokens', {
          integrationId: integration._id,
        });

        const newTokens = await gmailOAuthService.refreshAccessToken(
          integration.config.refreshToken,
        );

        await updateIntegrationById(integration._id, {
          config: {
            ...integration.config,
            accessToken: newTokens.access_token,
            refreshToken: newTokens.refresh_token || integration.config.refreshToken,
            expiryDate: newTokens.expiry_date,
          },
        });

        return newTokens;
      }

      return {
        access_token: integration.config.accessToken,
        refresh_token: integration.config.refreshToken,
        token_type: integration.config.tokenType,
        expiry_date: integration.config.expiryDate,
      };
    } catch (error) {
      logger.error('[GmailService] Error refreshing tokens', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * List emails from Gmail
   * @param {string} integrationId - Integration ID
   * @param {Object} options - Query options
   * @param {string} options.query - Gmail search query (e.g., "from:me", "subject:invoice")
   * @param {number} options.maxResults - Maximum number of results (default: 10)
   * @param {string} options.pageToken - Page token for pagination
   * @returns {Promise<Object>} List of emails
   */
  async listEmails(integrationId, options = {}) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      logger.info('[GmailService] Listing emails', {
        integrationId,
        query: options.query,
        maxResults: options.maxResults,
      });

      // Refresh tokens if needed
      const tokens = await this.refreshTokensIfNeeded(integration);

      // Create authenticated Gmail client
      const auth = gmailOAuthService.getAuthenticatedClient(tokens);
      const gmail = google.gmail({ version: 'v1', auth });

      // List messages
      const gmailMaxResults = parseInt(process.env.GMAIL_MAX_RESULTS || '10', 10);
      const response = await gmail.users.messages.list({
        userId: 'me',
        q: options.query || '',
        maxResults: options.maxResults || gmailMaxResults,
        pageToken: options.pageToken,
      });

      logger.info('[GmailService] Successfully listed emails', {
        count: response.data.messages?.length || 0,
        resultSizeEstimate: response.data.resultSizeEstimate,
      });

      return {
        messages: response.data.messages || [],
        nextPageToken: response.data.nextPageToken,
        resultSizeEstimate: response.data.resultSizeEstimate,
      };
    } catch (error) {
      logger.error('[GmailService] Error listing emails', {
        error: error.message,
        stack: error.stack,
      });
      throw new Error(`Failed to list emails: ${error.message}`);
    }
  }

  /**
   * Get a single email by ID
   * @param {string} integrationId - Integration ID
   * @param {string} messageId - Gmail message ID
   * @returns {Promise<Object>} Email details
   */
  async getEmail(integrationId, messageId) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      logger.info('[GmailService] Getting email', {
        integrationId,
        messageId,
      });

      // Refresh tokens if needed
      const tokens = await this.refreshTokensIfNeeded(integration);

      // Create authenticated Gmail client
      const auth = gmailOAuthService.getAuthenticatedClient(tokens);
      const gmail = google.gmail({ version: 'v1', auth });

      // Get message details
      const response = await gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'full', // Get full message including body
      });

      logger.info('[GmailService] Successfully retrieved email');

      return this.parseEmailMessage(response.data);
    } catch (error) {
      logger.error('[GmailService] Error getting email', {
        error: error.message,
      });
      throw new Error(`Failed to get email: ${error.message}`);
    }
  }

  /**
   * Parse Gmail message to extract useful information
   * @param {Object} message - Gmail message object
   * @returns {Object} Parsed email data
   */
  parseEmailMessage(message) {
    const headers = message.payload.headers;
    const getHeader = (name) =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

    let body = '';

    // Extract body from different parts
    if (message.payload.body.data) {
      body = Buffer.from(message.payload.body.data, 'base64').toString('utf-8');
    } else if (message.payload.parts) {
      // Look for text/plain or text/html parts
      for (const part of message.payload.parts) {
        if (part.mimeType === 'text/plain' && part.body.data) {
          body = Buffer.from(part.body.data, 'base64').toString('utf-8');
          break;
        }
      }

      // Fallback to HTML if no plain text found
      if (!body) {
        for (const part of message.payload.parts) {
          if (part.mimeType === 'text/html' && part.body.data) {
            body = Buffer.from(part.body.data, 'base64').toString('utf-8');
            break;
          }
        }
      }
    }

    return {
      id: message.id,
      threadId: message.threadId,
      subject: getHeader('Subject'),
      from: getHeader('From'),
      to: getHeader('To'),
      cc: getHeader('Cc'),
      date: getHeader('Date'),
      snippet: message.snippet,
      body: body,
      labelIds: message.labelIds || [],
    };
  }

  /**
   * Search emails using natural language query
   * @param {string} integrationId - Integration ID
   * @param {string} naturalQuery - Natural language search query
   * @param {Object} req - Express request object (for getting LLM config)
   * @returns {Promise<Object>} Search results with LLM-processed response
   */
  async searchEmailsWithLLM(integrationId, naturalQuery, req, progressCallback = null) {
    /** Whole-query budget; user-selected models can be much slower than a small default */
    const timeoutMs = 120000;
    let timeoutHandle;

    // Progress tracking helper for SSE updates
    let parseLabel = 'Processing your Gmail query';
    let convertLabel = 'Converting to Gmail search syntax';
    /** Raw values behind each step's text, kept for every later event (for localized labels) */
    const stepParams = {};
    const emitProgress = (stepId, status, details = null, rawData = null, params = null) => {
      // Update persistent labels if details are provided
      if (stepId === 'parse' && details) parseLabel = details;
      if (stepId === 'convert' && details) convertLabel = details;
      if (params) stepParams[stepId] = params;
      if (progressCallback && typeof progressCallback === 'function') {
        const stepOrder = ['parse', 'convert', 'fetch', 'analyze', 'generate'];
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
            id: 'convert',
            label: convertLabel,
            status: stepStatus('convert'),
          },
          {
            id: 'fetch',
            label: details || 'Fetching emails from Gmail',
            status: stepStatus('fetch'),
          },
          {
            id: 'analyze',
            label: 'Analyzing email content with AI',
            status: stepStatus('analyze'),
          },
          {
            id: 'generate',
            label: 'Generating comprehensive response',
            status: stepId === 'generate' ? status : 'pending',
          },
        ].map((s) => ({
          ...s,
          ...(stepParams[s.id] && { params: stepParams[s.id] }),
          timestamp: Date.now(),
        }));

        // Filter out future pending steps to show progressive completion
        const steps = allSteps.filter((s) => s.status !== 'pending' || s.id === stepId);

        // Include rawData in progress update for real-time frontend preview
        progressCallback({ steps, rawData });
      }
    };

    try {
      // Create timeout promise
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('Gmail query operation timed out after 120 seconds'));
        }, timeoutMs);
      });

      // Emit initial parsing step
      const parseMessage = `The user is asking for "${naturalQuery}". I will now formulate a search query to gather relevant emails from Gmail.`;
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
        logger.warn('[GmailService] Analysis model unavailable, using keyword search', {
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

      // Convert natural language query to Gmail search syntax
      emitProgress('convert', 'processing');

      // First, convert natural language query to Gmail search syntax using LLM
      let gmailQuery;
      try {
        gmailQuery = await Promise.race([
          this.convertToGmailQuery(naturalQuery, gptClient),
          timeoutPromise,
        ]);
      } catch (queryError) {
        logger.warn('[GmailService] Failed to convert query, using fallback', {
          integrationId,
          error: queryError.message,
        });
        gmailQuery = naturalQuery; // Fallback to natural language query
      }

      logger.info('[GmailService] Converted to Gmail query', {
        naturalQuery,
        gmailQuery,
      });

      // Update conversion step with the generated Gmail query
      const convertDetails = `Generated Gmail search query: ${gmailQuery}`;
      emitProgress('convert', 'complete', convertDetails, null, { search: gmailQuery });

      // Fetch emails from Gmail
      emitProgress('fetch', 'processing');

      // Extract number from natural query if user specifies (e.g., "give me first 20 emails")
      const numberMatch = naturalQuery.match(/(\d+)\s*(email|message)/i);
      const userSpecifiedLimit = numberMatch ? parseInt(numberMatch[1], 10) : null;
      const envMaxResults = parseInt(process.env.GMAIL_MAX_RESULTS || '10', 10);
      const gmailMaxResults =
        userSpecifiedLimit && userSpecifiedLimit > 0 && userSpecifiedLimit <= 100
          ? userSpecifiedLimit
          : envMaxResults;

      // Search emails with error handling
      let emailList;
      try {
        emailList = await Promise.race([
          this.listEmails(integrationId, {
            query: gmailQuery,
            maxResults: gmailMaxResults,
          }),
          timeoutPromise,
        ]);
      } catch (searchError) {
        logger.error('[GmailService] Email search failed', {
          integrationId,
          error: searchError.message,
        });
        throw new Error(`Failed to search emails: ${searchError.message}`);
      }

      // Check if any emails were found
      if (!emailList.messages || emailList.messages.length === 0) {
        return {
          query: naturalQuery,
          gmailQuery,
          emailCount: 0,
          totalResults: 0,
          emails: [],
          answer: `No emails found matching your query: "${naturalQuery}". Your Gmail search was: ${gmailQuery}`,
        };
      }

      // Fetch full details for each email with error handling
      let emailDetails = [];
      try {
        emailDetails = await Promise.race([
          Promise.all(
            (emailList.messages || []).slice(0, gmailMaxResults).map((msg) =>
              this.getEmail(integrationId, msg.id).catch((err) => {
                logger.warn('[GmailService] Failed to fetch email details, skipping', {
                  messageId: msg.id,
                  error: err.message,
                });
                return null;
              }),
            ),
          ),
          timeoutPromise,
        ]);
        emailDetails = emailDetails.filter(Boolean); // Remove null entries
      } catch (fetchError) {
        logger.warn('[GmailService] Partial email fetch failed, continuing with available data', {
          integrationId,
          error: fetchError.message,
        });
        // Continue with whatever emails we have
      }

      // Update fetch step with email count
      const fetchDetails =
        emailDetails.length > 0
          ? `Fetching emails from Gmail (${emailDetails.length} found)`
          : 'Fetching emails from Gmail';
      const rawData = {
        emails: emailDetails,
        emailCount: emailDetails.length,
        totalResults: emailList.resultSizeEstimate,
      };
      emitProgress(
        'fetch',
        emailDetails.length > 0 ? 'complete' : 'processing',
        fetchDetails,
        rawData,
        { count: emailDetails.length },
      );

      // If no email details were fetched, return early
      if (emailDetails.length === 0) {
        return {
          query: naturalQuery,
          gmailQuery,
          emailCount: 0,
          totalResults: emailList.resultSizeEstimate,
          emails: [],
          answer: `Found ${emailList.resultSizeEstimate} matching emails but couldn't retrieve their details. Please try again.`,
        };
      }

      // Analyze email content with LLM
      emitProgress('analyze', 'processing');

      // Process results with LLM to answer user's question with error handling
      let llmResponse;
      try {
        llmResponse = await Promise.race([
          this.processEmailsWithLLM(naturalQuery, emailDetails, gptClient, gptClient?.model),
          timeoutPromise,
        ]);
        if (llmResponse?.modelWorking) {
          modelInitInfo.working = true;
        }
        if (llmResponse?.modelRunError) {
          modelInitInfo.runtimeError = llmResponse.modelRunError;
        }
      } catch (processError) {
        modelInitInfo.runtimeError = {
          message: processError.message,
          stack: processError.stack,
          name: processError.name,
        };
        // Fallback: return structured email data with better formatting
        const emailItems = emailDetails
          .map((e, i) => {
            return `${i + 1}. **${e.subject}**\n   📧 From: ${e.from}\n   🕒 ${e.date}`;
          })
          .join('\n\n');
        llmResponse = {
          answer: `✉️ **Found ${emailDetails.length} email${emailDetails.length !== 1 ? 's' : ''}:**\n\n${emailItems}`,
          thinking: '',
          reason: processError.message,
          success: false,
        };
      }

      // Generate comprehensive response
      emitProgress('generate', 'processing');

      // Mark all steps as complete
      emitProgress('generate', 'complete');

      // Ensure llmResponse has the correct structure
      const finalResponse =
        typeof llmResponse === 'string'
          ? { answer: llmResponse, thinking: '', reason: '', success: true }
          : { ...llmResponse, thinking: llmResponse.thinking || '' };

      return {
        query: naturalQuery,
        gmailQuery,
        emailCount: emailDetails.length,
        totalResults: emailList.resultSizeEstimate,
        emails: emailDetails,
        ...finalResponse,
      };
    } catch (error) {
      logger.error('[GmailService] Error searching emails with LLM', {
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
   * Convert natural language query to Gmail search syntax using LLM or keyword matching
   * @param {string} naturalQuery - Natural language query
   * @param {Object} client - Initialized LibreChat client (optional)
   * @returns {Promise<string>} Gmail search query
   */
  async convertToGmailQuery(naturalQuery, client) {
    try {
      if (client && typeof client.chatCompletion === 'function') {
        try {
          const prompt = getGmailConversionPrompt(naturalQuery);
          const systemMsg =
            'You are a helpful assistant that converts natural language to Gmail search queries.';
          const combinedPrompt = `${systemMsg}\n\n${prompt}`;

          const response = await client.chatCompletion({
            payload: [{ role: 'user', content: combinedPrompt }],
          });
          const text = extractChatText(response);
          const gmailQuery = (text || naturalQuery).trim();
          return gmailQuery;
        } catch {
          // Fall back to keyword-based conversion below
        }
      }

      // Fallback to keyword-based conversion for all other cases
      return this.keywordBasedGmailQuery(naturalQuery);
    } catch (error) {
      logger.error('[GmailService] Error converting to Gmail query', {
        error: error.message,
        stack: error.stack,
      });
      // Final fallback to natural query
      return naturalQuery;
    }
  }

  /**
   * Convert natural language to Gmail search syntax using keyword matching
   * Handles queries like: "daily report", "from john", "unread", etc.
   * @param {string} naturalQuery - Natural language query
   * @returns {string} Gmail search query
   */
  keywordBasedGmailQuery(naturalQuery) {
    let gmailQuery = '';

    // Extract keywords and build Gmail search syntax
    const rules = [
      // From/Sender rules
      { pattern: /from\s+([a-z0-9._@-]+)/i, transform: (m) => `from:${m[1]}` },
      { pattern: /from\s+(.+?)(?:\s+and|\s+or|\s+$)/i, transform: (m) => `from:${m[1].trim()}` },

      // Subject rules
      {
        pattern: /subject:\s*(.+?)(?:\s+and|\s+or|\s+$)/i,
        transform: (m) => `subject:${m[1].trim()}`,
      },
      {
        pattern: /with\s+subject\s+(.+?)(?:\s+and|\s+or|\s+$)/i,
        transform: (m) => `subject:${m[1].trim()}`,
      },

      // Status rules
      { pattern: /unread/i, transform: () => 'is:unread' },
      { pattern: /read/i, transform: () => 'is:read' },
      { pattern: /starred/i, transform: () => 'is:starred' },
      { pattern: /important/i, transform: () => 'label:important' },

      // Keyword in body
      { pattern: /contains?\s+(.+?)(?:\s+and|\s+or|\s+$)/i, transform: (m) => m[1].trim() },

      // Date rules
      { pattern: /from\s+(\d{1,2}\/\d{1,2}\/\d{4})/i, transform: (m) => `after:${m[1]}` },
      { pattern: /before\s+(\d{1,2}\/\d{1,2}\/\d{4})/i, transform: (m) => `before:${m[1]}` },
      { pattern: /today/i, transform: () => `after:${new Date().toISOString().split('T')[0]}` },
      {
        pattern: /yesterday/i,
        transform: () => {
          const yesterday = new Date();
          yesterday.setDate(yesterday.getDate() - 1);
          return `after:${yesterday.toISOString().split('T')[0]}`;
        },
      },

      // Common report keywords
      {
        pattern: /daily\s+report/i,
        transform: () => 'subject:daily report OR subject:"daily summary"',
      },
      {
        pattern: /weekly\s+report/i,
        transform: () => 'subject:weekly report OR subject:"weekly summary"',
      },
      {
        pattern: /monthly\s+report/i,
        transform: () => 'subject:monthly report OR subject:"monthly summary"',
      },
      { pattern: /invoice/i, transform: () => 'subject:invoice OR subject:bill' },
      { pattern: /receipt/i, transform: () => 'subject:receipt OR subject:confirmation' },
    ];

    // Apply rules in order
    for (const rule of rules) {
      const match = naturalQuery.match(rule.pattern);
      if (match) {
        const result = rule.transform(match);
        if (result) {
          gmailQuery = gmailQuery ? `${gmailQuery} ${result}` : result;
        }
      }
    }

    // If no rules matched, use parts of the natural query as keywords
    if (!gmailQuery) {
      const keywords = naturalQuery
        .split(/\s+/)
        .filter(
          (w) =>
            w.length > 3 &&
            ![
              'from',
              'give',
              'show',
              'send',
              'find',
              'search',
              'emails',
              'messages',
              'please',
            ].includes(w.toLowerCase()),
        )
        .slice(0, 3);

      if (keywords.length > 0) {
        gmailQuery = keywords.join(' ');
      } else {
        gmailQuery = naturalQuery; // Fallback to original
      }
    }

    logger.info('[GmailService] Converted natural query to Gmail syntax', {
      naturalQuery,
      gmailQuery,
    });

    return gmailQuery;
  }

  /**
   * Convert Gmail label IDs to human-readable folder names
   * @param {Array} labelIds - Array of Gmail label IDs
   * @returns {Array} Human-readable label names
   */
  convertLabelIdsToNames(labelIds = []) {
    const labelMap = {
      INBOX: 'Inbox',
      SENT: 'Sent',
      DRAFT: 'Drafts',
      SPAM: 'Spam',
      TRASH: 'Trash',
      STARRED: 'Starred',
      IMPORTANT: 'Important',
      UNREAD: 'Unread',
    };

    return labelIds
      .map((id) => labelMap[id] || id)
      .filter((label, index, self) => self.indexOf(label) === index); // Remove duplicates
  }

  /**
   * Process emails with LLM to answer user's question
   * @param {string} question - User's question
   * @param {Array} emails - Email details
   * @param {Object} client - Initialized LibreChat client
   * @param {string} _modelName - The actual model name being used
   * @returns {Promise<Object>} { answer: string, thinking: string, model: string, reason: string, success: boolean }
   */
  async processEmailsWithLLM(question, emails, client, _modelName) {
    const result = {
      answer: '',
      thinking: '',
      reason: '',
      success: false,
    };

    try {
      const emailSummaries = emails
        .map((email, index) => {
          const bodyPreview = email.body.substring(0, 500);
          const labels = this.convertLabelIdsToNames(email.labelIds);
          const folderInfo = labels.length > 0 ? `📁 **Folder:** ${labels.join(', ')}\n` : '';
          const lines = [
            `**Email ${index + 1}:**`,
            folderInfo,
            `📧 **From:** ${email.from}`,
            `📮 **To:** ${email.to}`,
            `📋 **Subject:** ${email.subject}`,
            `🕒 **Date:** ${email.date}`,
            email.snippet ? `📝 **Preview:** ${email.snippet}` : '',
            `**Full Content Preview:**\n${bodyPreview}${email.body.length > 500 ? '\n...' : ''}`,
          ].filter(Boolean);
          return lines.join('\n');
        })
        .join('\n\n---\n\n');

      const prompt = getGmailAnalysisPrompt(question, emailSummaries);

      if (client && typeof client.chatCompletion === 'function') {
        try {
          const response = await client.chatCompletion({
            payload: [
              {
                role: 'system',
                content:
                  'You are a helpful assistant that analyzes emails and answers questions about them. Format your response clearly with key information highlighted.',
              },
              { role: 'user', content: prompt },
            ],
          });

          const text = extractChatText(response);
          result.answer = typeof text === 'string' ? text : JSON.stringify(text);
          result.success = true;

          return result;
        } catch (gptError) {
          result.modelRunError = {
            message: gptError.message,
            stack: gptError.stack,
            name: gptError.name,
          };
          // Fall through to fallback
        }
      }
      if (!client) {
        result.modelRunError = {
          message: 'client not available (client not initialized).',
          name: 'ClientUnavailable',
        };
      }

      // Fallback: Return enhanced formatted summary of emails
      const emailSummary = emails
        .map((email, i) => {
          const snippet = email.snippet || email.body.substring(0, 150);
          const lines = [
            `📧 **Email ${i + 1}: ${email.subject}**`,
            `From: ${email.from}`,
            `Date: ${email.date}`,
            `Preview: ${snippet}${snippet.length === 150 && email.body.length > 150 ? '...' : ''}`,
          ];
          return lines.join('\n');
        })
        .join('\n\n');

      result.answer = `✉️ **Found ${emails.length} email${emails.length !== 1 ? 's' : ''}:**\n\n${emailSummary}`;
      result.success = true;
      return result;
    } catch (error) {
      logger.error('[GmailService] Error processing emails with LLM', {
        error: error.message,
        stack: error.stack,
      });

      result.answer =
        'I found the emails but encountered an error processing them. Please try again.';
      return result;
    }
  }

  /**
   * Check if the integration's connection is over: the app-level window has passed, or the
   * access token has expired with no refresh token
   * @param {Object} integration - Integration document
   * @returns {Object} { isExpired: boolean, reason: string, expiresAt: number|undefined }
   */
  checkTokenExpiry(integration) {
    return checkIntegrationExpiry(integration);
  }

  /**
   * Like {@link checkTokenExpiry}, but first refreshes an expired access token that can be
   * refreshed, so a live connection is not reported as expired
   * @param {Object} integration - Integration document
   * @returns {Promise<Object>} { isExpired: boolean, reason: string, expiresAt: number|undefined }
   */
  async resolveTokenExpiry(integration) {
    return resolveIntegrationExpiry(integration, (current) => this.refreshTokensIfNeeded(current));
  }

  /**
   * Get integration status with expiry validation
   * @param {string} integrationId - Integration ID
   * @returns {Promise<Object>} Integration status
   */
  async getIntegrationStatus(integrationId) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // App-level window, or an access token that can no longer be refreshed
      const expiryCheck = await this.resolveTokenExpiry(integration);

      if (expiryCheck.isExpired) {
        logger.warn('[GmailService] Integration token expired', {
          integrationId,
          reason: expiryCheck.reason,
          expiredAt: new Date(expiryCheck.expiresAt),
        });
      }

      return {
        integration,
        isExpired: expiryCheck.isExpired,
        canRefresh: !!integration.config.refreshToken,
        expiryCheck,
      };
    } catch (error) {
      logger.error('[GmailService] Error getting integration status', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Disconnect Gmail integration
   * @param {string} integrationId - Integration ID
   * @returns {Promise<void>}
   */
  async disconnectIntegration(integrationId) {
    try {
      logger.info('[GmailService] Disconnecting Gmail integration', {
        integrationId,
      });

      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      await deleteIntegrationById(integrationId);

      logger.info('[GmailService] Successfully disconnected Gmail integration');
    } catch (error) {
      logger.error('[GmailService] Error disconnecting integration', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * List all Gmail integrations for a user
   * @param {string} userId - User ID
   * @returns {Promise<Array>} List of integrations
   */
  async listIntegrations(userId) {
    try {
      const integrations = await getIntegrationsByUserIdAndType(userId, 'gmail');

      return integrations;
    } catch (error) {
      logger.error('[GmailService] Error listing integrations', {
        error: error.message,
      });
      throw error;
    }
  }
}

// Export singleton instance
module.exports = new GmailService();
