const { google } = require('googleapis');
const { logger } = require('@librechat/data-schemas');
const { getYouTubeAnalysisPrompt } = require('~/app/clients/prompts');
const {
  createIntegration,
  getIntegrationById,
  getIntegrationsByUserIdAndType,
  updateIntegrationById,
  deleteIntegrationById,
} = require('~/models');
const { youtubeOAuthService } = require('./GoogleOAuthService');
const { extractChatText } = require('./utils/llmHelpers');
const { createIntegrationLLMClient } = require('./IntegrationModel');
const {
  readStoredTokens,
  checkIntegrationExpiry,
  needsAccessTokenRefresh,
  resolveIntegrationExpiry,
} = require('./utils/tokenExpiry');

/**
 * Utility function to strip HTML tags and decode HTML entities
 * @param {string} text - Text that may contain HTML
 * @returns {string} Clean text without HTML tags
 */
const stripHtmlTags = (text) => {
  if (!text) return '';
  // Remove HTML tags
  let clean = text.replace(/<[^>]*>/g, '');
  // Decode common HTML entities
  clean = clean
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  return clean.trim();
};

/**
 * YouTube API Service
 * Handles YouTube API operations for querying and fetching channel data
 */
class YouTubeService {
  /**
   * Create a new YouTube integration
   * @param {Object} params - Integration parameters
   * @param {string} params.userId - User ID
   * @param {Object} params.tokens - OAuth tokens from Google
   * @param {string} params.userEmail - User's Google email
   * @param {string} params.channelTitle - User's channel title
   * @param {string} params.channelId - User's YouTube channel ID
   * @returns {Promise<Object>} Created integration
   */
  async createIntegration({ userId, tokens, userEmail, channelTitle, channelId }) {
    try {
      logger.info('[YouTubeService] Creating YouTube integration', {
        userId,
        userEmail,
        channelTitle,
        channelId,
      });

      const now = Date.now();
      // Get token expiration time from environment (in minutes, default 1440 = 24 hours)
      // This is the app-level expiry policy - tokens will be refreshed after this duration
      const tokenExpiryMinutes = parseInt(
        process.env.GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES || '1440',
        10,
      );
      const tokenExpiryMs = tokenExpiryMinutes * 60 * 1000;

      const integration = await createIntegration({
        user: userId,
        type: 'youtube',
        name: channelTitle || 'YouTube Channel',
        config: {
          userEmail,
          channelTitle,
          channelId,
          // Store tokens in nested structure for consistency with Sheets
          tokens: {
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            token_type: tokens.token_type,
            expiry_date: tokens.expiry_date, // Google's token expiry
            scope: tokens.scope,
          },
          // App-level expiry based on GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES env var
          expiresAt: now + tokenExpiryMs,
          authorizedAt: now,
        },
        status: 'active',
        metadata: {
          lastSyncedAt: new Date(),
          connectedAt: new Date(),
        },
      });

      logger.info('[YouTubeService] Successfully created YouTube integration', {
        integrationId: integration._id,
        expiresAt: new Date(integration.config.expiresAt),
      });

      return integration;
    } catch (error) {
      logger.error('[YouTubeService] Error creating integration', {
        error: error.message,
        stack: error.stack,
      });
      throw new Error(`Failed to create YouTube integration: ${error.message}`);
    }
  }

  /**
   * Get user's channel information from YouTube with comprehensive analytics
   * @param {Object} tokens - OAuth tokens
   * @returns {Promise<Object>} User's channel information and analytics
   */
  async getChannelInfo(tokens) {
    try {
      const auth = youtubeOAuthService.getAuthenticatedClient(tokens);
      const youtube = google.youtube({ version: 'v3', auth });

      // Get authenticated user's channel with all available parts
      const response = await youtube.channels.list({
        part: 'snippet,statistics,brandingSettings,contentDetails,localizations,status,topicDetails',
        mine: true,
      });

      if (!response.data.items || response.data.items.length === 0) {
        throw new Error('No YouTube channel found for this account');
      }

      const channel = response.data.items[0];

      // Calculate engagement metrics
      const views = parseInt(channel.statistics.viewCount) || 0;
      const subscribers = parseInt(channel.statistics.subscriberCount) || 0;
      const videoCount = parseInt(channel.statistics.videoCount) || 0;
      const avgViewsPerVideo = videoCount > 0 ? (views / videoCount).toFixed(2) : 0;

      const channelInfo = {
        // Basic Info
        channelId: channel.id,
        channelTitle: channel.snippet.title,
        description: channel.snippet.description,
        channelUrl: `https://www.youtube.com/channel/${channel.id}`,
        customUrl: channel.snippet.customUrl
          ? `https://www.youtube.com/@${channel.snippet.customUrl}`
          : null,
        thumbnail:
          channel.snippet.thumbnails?.high?.url || channel.snippet.thumbnails?.default?.url,
        banner: channel.brandingSettings?.image?.bannerImageUrl,

        // Core Statistics
        subscribers: subscribers,
        subscriberCount: subscribers,
        videoCount: videoCount,
        viewCount: views,
        totalViews: views,

        // Channel Status
        status: {
          privacyStatus: channel.status?.privacyStatus,
          isLinked: channel.status?.isLinked,
          longUploadsStatus: channel.status?.longUploadsStatus,
          madeForKids: channel.status?.madeForKids,
        },

        // Content Details
        uploads: channel.contentDetails?.relatedPlaylists?.uploads,

        // Branding
        branding: {
          title: channel.brandingSettings?.channel?.title,
          description: channel.brandingSettings?.channel?.description,
          keywords: channel.brandingSettings?.channel?.keywords,
          showRelatedChannels: channel.brandingSettings?.channel?.showRelatedChannels,
          featuredChannelsUrls: channel.brandingSettings?.channel?.featuredChannelsUrls || [],
        },

        // Topics and Categories
        topicIds: channel.topicDetails?.topicIds || [],

        // Calculated Analytics
        analytics: {
          averageViewsPerVideo: parseFloat(avgViewsPerVideo),
          subscriberViewRatio: videoCount > 0 ? (subscribers / videoCount).toFixed(2) : 0,
          engagementMetric: views > 0 ? ((subscribers / views) * 100).toFixed(4) + '%' : '0%',
        },

        // Last Updated
        publishedAt: channel.snippet.publishedAt,
      };

      return channelInfo;
    } catch (error) {
      logger.error('[YouTubeService] Error getting channel info', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get user's email from Google OAuth
   * @param {Object} tokens - OAuth tokens
   * @returns {Promise<string>} User's email address
   */
  async getUserEmail(tokens) {
    try {
      const auth = youtubeOAuthService.getAuthenticatedClient(tokens);
      const oauth2 = google.oauth2({ version: 'v2', auth });

      const { data } = await oauth2.userinfo.get();

      return data.email;
    } catch (error) {
      logger.error('[YouTubeService] Error getting user email', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Check if the integration's connection is over: the app-level window
   * (GOOGLE_OAUTH_TOKEN_EXPIRY_MINUTES) has passed, or the access token has expired with no
   * refresh token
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
   * Refresh the access token if it has expired or is about to. The app-level window
   * (`config.expiresAt`) is left as it is.
   * @param {Object} integration - Integration document
   * @returns {Promise<Object>} Current tokens
   */
  async refreshTokensIfNeeded(integration) {
    try {
      const storedTokens = readStoredTokens(integration.config);

      if (needsAccessTokenRefresh(integration)) {
        logger.info('[YouTubeService] Refreshing expired tokens', {
          integrationId: integration._id,
          expiredAt: new Date(storedTokens.expiry_date),
        });

        const tokens = integration.config?.tokens || {};
        const refreshToken = storedTokens.refresh_token;
        const newTokens = await youtubeOAuthService.refreshAccessToken(refreshToken);

        await updateIntegrationById(integration._id, {
          config: {
            ...integration.config,
            tokens: {
              access_token: newTokens.access_token,
              refresh_token: newTokens.refresh_token || refreshToken,
              token_type: newTokens.token_type,
              expiry_date: newTokens.expiry_date,
              scope: newTokens.scope || tokens.scope,
            },
          },
        });

        logger.info('[YouTubeService] Successfully refreshed tokens', {
          integrationId: integration._id,
        });

        return newTokens;
      }

      return {
        access_token: storedTokens.access_token,
        refresh_token: storedTokens.refresh_token,
        token_type: storedTokens.token_type,
        expiry_date: storedTokens.expiry_date,
      };
    } catch (error) {
      logger.error('[YouTubeService] Error refreshing tokens', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get all integrations for a user
   * @param {string} userId - User ID
   * @returns {Promise<Array>} Array of integrations
   */
  async listIntegrations(userId) {
    try {
      const integrations = await getIntegrationsByUserIdAndType(userId, 'youtube');
      return integrations;
    } catch (error) {
      logger.error('[YouTubeService] Error listing integrations', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get integration status
   * @param {string} integrationId - Integration ID
   * @returns {Promise<Object>} Integration status
   */
  async getIntegrationStatus(integrationId) {
    try {
      const integration = await getIntegrationById(integrationId);

      if (!integration) {
        throw new Error('Integration not found');
      }

      const expiryCheck = await this.resolveTokenExpiry(integration);
      const refreshToken = readStoredTokens(integration.config).refresh_token; // Support legacy

      if (expiryCheck.isExpired) {
        logger.warn('[YouTubeService] Integration token expired', {
          integrationId,
          reason: expiryCheck.reason,
          expiredAt: new Date(expiryCheck.expiresAt),
        });
      }

      return {
        integration,
        isExpired: expiryCheck.isExpired,
        canRefresh: !!refreshToken,
        expiryCheck,
      };
    } catch (error) {
      logger.error('[YouTubeService] Error getting integration status', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Disconnect integration
   * @param {string} integrationId - Integration ID
   */
  async disconnectIntegration(integrationId) {
    try {
      logger.info('[YouTubeService] Disconnecting integration', {
        integrationId,
      });

      await deleteIntegrationById(integrationId);

      logger.info('[YouTubeService] Successfully disconnected integration');
    } catch (error) {
      logger.error('[YouTubeService] Error disconnecting integration', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get channel's videos
   * @param {string} integrationId - Integration ID
   * @param {Object} options - Query options
   * @param {number} options.maxResults - Maximum number of videos to fetch
   * @param {string} options.pageToken - Page token for pagination
   * @returns {Promise<Object>} List of videos
   */
  async listChannelVideos(integrationId, options = {}) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      logger.info('[YouTubeService] Listing channel videos', {
        integrationId,
        maxResults: options.maxResults,
      });

      // Refresh tokens if needed
      const tokens = await this.refreshTokensIfNeeded(integration);

      // Create authenticated YouTube client
      const auth = youtubeOAuthService.getAuthenticatedClient(tokens);
      const youtube = google.youtube({ version: 'v3', auth });

      // Get uploads playlist ID
      const channelsResponse = await youtube.channels.list({
        part: 'contentDetails',
        mine: true,
      });

      const uploadsPlaylistId =
        channelsResponse.data.items[0].contentDetails.relatedPlaylists.uploads;

      // Get videos from uploads playlist
      const response = await youtube.playlistItems.list({
        part: 'snippet,contentDetails',
        playlistId: uploadsPlaylistId,
        maxResults: options.maxResults || 50,
        pageToken: options.pageToken,
      });

      logger.info('[YouTubeService] Successfully listed channel videos', {
        count: response.data.items?.length || 0,
      });

      return {
        videos: response.data.items || [],
        nextPageToken: response.data.nextPageToken,
      };
    } catch (error) {
      logger.error('[YouTubeService] Error listing channel videos', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get video comments
   * @param {string} integrationId - Integration ID
   * @param {string} videoId - YouTube video ID
   * @param {Object} options - Options (maxResults, pageToken, etc.)
   * @returns {Promise<Array>} Array of comments
   */
  async getVideoComments(integrationId, videoId, options = {}) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // Refresh tokens if needed
      const tokens = await this.refreshTokensIfNeeded(integration);

      // Create authenticated YouTube client
      const auth = youtubeOAuthService.getAuthenticatedClient(tokens);
      const youtube = google.youtube({ version: 'v3', auth });

      // Get comments threads for the video
      logger.info('[YouTubeService] Fetching comments for video', {
        videoId,
        maxResults: options.maxResults || 20,
      });

      const response = await youtube.commentThreads.list({
        part: 'snippet',
        videoId: videoId,
        textFormat: 'plainText',
        maxResults: options.maxResults || 20,
        pageToken: options.pageToken,
        order: options.order || 'relevance', // 'relevance' or 'time'
      });

      logger.info('[YouTubeService] Comments response received', {
        videoId,
        commentCount: response.data.items?.length || 0,
        hasItems: !!response.data.items,
      });

      if (!response.data.items) {
        logger.warn('[YouTubeService] No comments found for video', { videoId });
        return [];
      }

      // Extract comment text and metadata
      const comments = response.data.items.map((item) => ({
        commentId: item.id,
        author: item.snippet.topLevelComment.snippet.authorDisplayName,
        authorProfileImageUrl: item.snippet.topLevelComment.snippet.authorProfileImageUrl,
        text: stripHtmlTags(item.snippet.topLevelComment.snippet.textDisplay),
        likes: item.snippet.topLevelComment.snippet.likeCount,
        publishedAt: item.snippet.topLevelComment.snippet.publishedAt,
        replies: item.snippet.replyCount,
      }));

      logger.info('[YouTubeService] Successfully extracted comments', {
        videoId,
        commentCount: comments.length,
      });

      return comments;
    } catch (error) {
      logger.error('[YouTubeService] Error getting video comments', {
        videoId,
        error: error.message,
        errorCode: error.code,
        errorStatus: error.status,
        stack: error.stack,
      });
      // Return empty array on error instead of throwing, since comments might not be available
      return [];
    }
  }

  /**
   * Analyze query to determine what data to fetch
   * @private
   * @param {string} query - User's natural language query
   * @returns {Object} Data requirements
   */
  analyzeQueryIntent(query) {
    const queryLower = query.toLowerCase();

    return {
      needsComments:
        queryLower.includes('comment') ||
        queryLower.includes('feedback') ||
        queryLower.includes('what people say'),
      needsChannelAnalytics:
        queryLower.includes('channel stat') ||
        queryLower.includes('subscriber') ||
        queryLower.includes('about my channel') ||
        queryLower.includes('channel analytic'),
      needsVideoDetails: true, // Always fetch basic video info
      needsFullDetails:
        queryLower.includes('detail') ||
        queryLower.includes('comprehensive') ||
        queryLower.includes('everything'),
      maxVideos: queryLower.includes('all video') ? 50 : 10, // Fetch more videos only if explicitly asked
      maxComments: queryLower.includes('all comment') ? 50 : 10,
    };
  }

  /**
   * Get video details with comprehensive analytics
   * @param {string} integrationId - Integration ID
   * @param {string} videoId - YouTube video ID
   * @param {Object} options - Options (includeComments, maxComments, etc.)
   * @returns {Promise<Object>} Video details with analytics
   */
  async getVideoDetails(integrationId, videoId, options = {}) {
    try {
      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // Refresh tokens if needed
      const tokens = await this.refreshTokensIfNeeded(integration);

      // Create authenticated YouTube client
      const auth = youtubeOAuthService.getAuthenticatedClient(tokens);
      const youtube = google.youtube({ version: 'v3', auth });

      // Get comprehensive video details with all available parts
      const response = await youtube.videos.list({
        part: 'snippet,statistics,contentDetails,topicDetails,liveStreamingDetails,status',
        id: videoId,
      });

      if (!response.data.items || response.data.items.length === 0) {
        throw new Error('Video not found');
      }

      const video = response.data.items[0];

      // Parse ISO 8601 duration to human-readable format
      const parseDuration = (duration) => {
        const match = duration.match(/PT(\d+H)?(\d+M)?(\d+S)?/);
        const hours = (match[1] || '').replace('H', '') || 0;
        const minutes = (match[2] || '').replace('M', '') || 0;
        const seconds = (match[3] || '').replace('S', '') || 0;
        return { hours: parseInt(hours), minutes: parseInt(minutes), seconds: parseInt(seconds) };
      };

      const duration = parseDuration(video.contentDetails.duration);
      const durationInSeconds = duration.hours * 3600 + duration.minutes * 60 + duration.seconds;

      const videoDetails = {
        // Basic Info
        videoId: video.id,
        videoUrl: `https://www.youtube.com/watch?v=${video.id}`,
        title: video.snippet.title,
        description: video.snippet.description,
        channelTitle: video.snippet.channelTitle,
        publishedAt: video.snippet.publishedAt,
        thumbnail:
          video.snippet.thumbnails.maxres?.url ||
          video.snippet.thumbnails.high?.url ||
          video.snippet.thumbnails.default.url,

        // Duration
        duration: video.contentDetails.duration,
        durationSeconds: durationInSeconds,
        durationFormatted: `${duration.hours}h ${duration.minutes}m ${duration.seconds}s`,

        // Main Statistics
        views: parseInt(video.statistics.viewCount) || 0,
        likes: parseInt(video.statistics.likeCount) || 0,
        commentCount: parseInt(video.statistics.commentCount) || 0,
        favorites: parseInt(video.statistics.favoriteCount) || 0,

        // Calculated Engagement Metrics
        engagementRate: video.statistics.viewCount
          ? (
              (((parseInt(video.statistics.likeCount) || 0) +
                (parseInt(video.statistics.commentCount) || 0)) /
                parseInt(video.statistics.viewCount)) *
              100
            ).toFixed(2) + '%'
          : '0%',
        likeEngagementRate: video.statistics.viewCount
          ? (
              ((parseInt(video.statistics.likeCount) || 0) / parseInt(video.statistics.viewCount)) *
              100
            ).toFixed(3) + '%'
          : '0%',
        commentEngagementRate: video.statistics.viewCount
          ? (
              ((parseInt(video.statistics.commentCount) || 0) /
                parseInt(video.statistics.viewCount)) *
              100
            ).toFixed(3) + '%'
          : '0%',

        // Content Details
        contentDetails: {
          definition: video.contentDetails.definition,
          dimension: video.contentDetails.dimension,
          caption: video.contentDetails.caption,
          licensedContent: video.contentDetails.licensedContent,
        },

        // Status Information
        status: {
          uploadStatus: video.status?.uploadStatus,
          privacyStatus: video.status?.privacyStatus,
          license: video.status?.license,
          embeddable: video.status?.embeddable,
          publicStatsViewable: video.status?.publicStatsViewable,
          madeForKids: video.status?.madeForKids,
        },

        // Topics and Categories
        topics: video.topicDetails?.topicIds || [],
        categories: video.topicDetails?.relevantTopicIds || [],

        // Recording Details
        recordingLocation: video.recordingDetails?.locationDescription,
        recordingDate: video.recordingDetails?.recordingDate,

        comments: [], // Will be populated if requested
      };

      // Fetch actual comments if requested
      if (options.includeComments !== false) {
        try {
          const maxComments = options.maxComments || 10;
          const comments = await this.getVideoComments(integrationId, videoId, {
            maxResults: Math.min(maxComments, 100), // YouTube API max is 100
            order: options.commentOrder || 'relevance',
          });
          videoDetails.comments = comments;
        } catch (commentError) {
          logger.warn(
            '[YouTubeService] Failed to fetch comments for video, continuing without them',
            {
              videoId,
              error: commentError.message,
            },
          );
          videoDetails.comments = [];
        }
      }

      return videoDetails;
    } catch (error) {
      logger.error('[YouTubeService] Error getting video details', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Query channel data using natural language
   * @param {string} integrationId - Integration ID
   * @param {string} naturalQuery - Natural language query
   * @param {Object} options - Query options (modelName, endpoint, etc.)
   * @param {Function} progressCallback - Callback for progress updates
   * @param {Object} req - Express request object (for getting LLM config)
   * @returns {Promise<Object>} Query results processed with LLM
   */
  async queryChannelData(
    integrationId,
    naturalQuery,
    options = {},
    progressCallback = null,
    req = null,
  ) {
    /** Whole-query budget; user-selected models can be much slower than a small default */
    const timeoutMs = 120000;
    let timeoutHandle;
    let gptClient = null;

    // Progress tracking helper for SSE updates
    let parseLabel = 'Processing your YouTube query';
    let fetchLabel = 'Fetching your channel data';
    /** Raw values behind each step's text, kept for every later event (for localized labels) */
    const stepParams = {};
    const emitProgress = (stepId, status, details = null, rawData = null, params = null) => {
      // Update persistent labels if details are provided
      if (stepId === 'parse' && details) parseLabel = details;
      if (stepId === 'fetch' && details) fetchLabel = details;
      if (params) stepParams[stepId] = params;
      if (progressCallback && typeof progressCallback === 'function') {
        const stepOrder = ['parse', 'fetch', 'analyze', 'generate'];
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
            id: 'fetch',
            label: fetchLabel,
            status: stepStatus('fetch'),
          },
          {
            id: 'analyze',
            label: 'Analyzing your channel data with AI',
            status: stepStatus('analyze'),
          },
          {
            id: 'generate',
            label: 'Generating response',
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
          reject(new Error('YouTube query operation timed out after 120 seconds'));
        }, timeoutMs);
      });

      // Emit initial parsing step
      const parseMessage = `The user is asking "${naturalQuery}". I will now fetch your YouTube channel data.`;
      emitProgress('parse', 'processing', parseMessage, null, { query: naturalQuery });

      // Analyze query to determine what data to fetch
      const queryIntent = this.analyzeQueryIntent(naturalQuery);
      logger.info('[YouTubeService] Query intent analyzed', {
        integrationId,
        queryIntent,
      });

      const integration = await getIntegrationById(integrationId);
      if (!integration) {
        throw new Error('Integration not found');
      }

      // Analysis runs on the model the user selected for this conversation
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
        logger.warn('[YouTubeService] Analysis model unavailable, using heuristics', {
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

      // Fetch channel videos with timeout
      emitProgress('fetch', 'processing');

      let videosData;
      try {
        videosData = await Promise.race([
          this.listChannelVideos(integrationId, { maxResults: 50 }),
          timeoutPromise,
        ]);
      } catch (fetchError) {
        logger.error('[YouTubeService] Failed to fetch videos', {
          integrationId,
          error: fetchError.message,
        });
        throw new Error(`Failed to fetch channel videos: ${fetchError.message}`);
      }

      // Check if any videos were found
      if (!videosData.videos || videosData.videos.length === 0) {
        return {
          query: naturalQuery,
          answer: 'No videos found in your YouTube channel. Please upload some videos first.',
          videosAnalyzed: 0,
          success: true,
        };
      }

      // Extract video information with selective data fetching based on query intent
      let videosList = [];
      try {
        const videosToFetch = videosData.videos.slice(0, queryIntent.maxVideos);
        logger.info('[YouTubeService] Fetching video details', {
          count: videosToFetch.length,
          includeComments: queryIntent.needsComments,
          maxComments: queryIntent.maxComments,
        });

        videosList = await Promise.race([
          Promise.all(
            videosToFetch.map((item) =>
              this.getVideoDetails(integrationId, item.contentDetails.videoId, {
                includeComments: queryIntent.needsComments,
                maxComments: queryIntent.maxComments,
              }).catch((err) => {
                logger.warn('[YouTubeService] Failed to fetch video details, skipping', {
                  videoId: item.contentDetails.videoId,
                  error: err.message,
                });
                return null;
              }),
            ),
          ),
          timeoutPromise,
        ]);
        videosList = videosList.filter(Boolean); // Remove null entries
      } catch (detailsError) {
        logger.warn('[YouTubeService] Partial video fetch failed, continuing with available data', {
          integrationId,
          error: detailsError.message,
        });
        // Continue with whatever videos we have
      }

      // Update fetch step with video count
      const fetchDetails =
        videosList.length > 0
          ? `Fetching videos from YouTube (${videosList.length} found)`
          : 'Fetching videos from YouTube';
      const rawData = {
        videos: videosList,
        videoCount: videosList.length,
        totalVideos: videosData.videos.length,
      };
      emitProgress(
        'fetch',
        videosList.length > 0 ? 'complete' : 'processing',
        fetchDetails,
        rawData,
        { count: videosList.length },
      );

      // If no video details were fetched, return early
      if (videosList.length === 0) {
        return {
          query: naturalQuery,
          answer: `Found ${videosData.videos.length} videos but couldn't retrieve their details. Please try again.`,
          videosAnalyzed: 0,
          success: false,
        };
      }

      // Analyze video content with LLM
      emitProgress('analyze', 'processing');

      // Fetch comprehensive channel analytics only if needed
      let channelAnalytics = {};
      if (queryIntent.needsChannelAnalytics) {
        try {
          const tokens = await this.refreshTokensIfNeeded(integration);
          channelAnalytics = await this.getChannelInfo(tokens);
          logger.info('[YouTubeService] Fetched channel analytics', {
            subscribers: channelAnalytics.subscribers,
          });
        } catch (channelError) {
          logger.warn(
            '[YouTubeService] Failed to fetch channel analytics, continuing with basic info',
            {
              error: channelError.message,
            },
          );
          channelAnalytics = {
            channelTitle: integration.config.channelTitle,
            channelId: integration.config.channelId,
          };
        }
      } else {
        // Use basic channel info from integration config
        channelAnalytics = {
          channelTitle: integration.config.channelTitle,
          channelId: integration.config.channelId,
        };
        logger.info('[YouTubeService] Skipping channel analytics fetch (not needed for query)');
      }

      // Prepare data context for LLM with comprehensive analytics
      const dataContext = {
        // Channel information
        channelTitle: integration.config.channelTitle,
        channelId: integration.config.channelId,
        channelAnalytics: channelAnalytics,

        // Video data
        videos: videosList,
        totalVideos: videosData.videos.length,

        // User query
        userQuery: naturalQuery,

        // Comprehensive analytics summary
        channelStats: {
          subscribers: channelAnalytics.subscribers || 0,
          totalViews: channelAnalytics.viewCount || 0,
          videoCount: channelAnalytics.videoCount || 0,
          averageViewsPerVideo: channelAnalytics.analytics?.averageViewsPerVideo || 0,
          engagementRate: channelAnalytics.analytics?.engagementMetric || '0%',
        },
      };

      // Process with LLM to answer user's question with error handling
      let llmResponse;
      try {
        llmResponse = await Promise.race([
          this.processChannelDataWithLLM(
            integrationId,
            dataContext,
            options,
            progressCallback,
            req,
            gptClient,
            gptClient?.model,
          ),
          timeoutPromise,
        ]);
        if (llmResponse?.modelWorking) {
          modelInitInfo.working = true;
        }
      } catch (processError) {
        // Fallback: return structured video data
        const videoTitles = videosList.map((v) => v.title).join(', ');
        llmResponse = {
          thinking: '',
          answer: `Found ${videosList.length} videos: ${videoTitles}`,
          reason: processError.message,
          success: false,
        };
      }

      // Generate comprehensive response
      emitProgress('generate', 'processing');

      // Mark all steps as complete
      emitProgress('generate', 'complete');

      if (llmResponse?.modelWorking) {
        modelInitInfo.working = true;
      }
      if (llmResponse?.modelRunError) {
        modelInitInfo.runtimeError = llmResponse.modelRunError;
      }

      // Ensure llmResponse has the correct structure
      const finalResponse =
        typeof llmResponse === 'string'
          ? { answer: llmResponse, thinking: '', reason: '', success: true }
          : { ...llmResponse, thinking: llmResponse.thinking || '' };

      return {
        query: naturalQuery,
        videoCount: videosList.length,
        totalVideos: videosData.videos.length,
        videos: videosList,
        ...finalResponse,
      };
    } catch (error) {
      logger.error('[YouTubeService] Error querying channel data', {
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
   * Query channel data with SSE progress updates
   * @param {string} integrationId - Integration ID
   * @param {string} naturalQuery - Natural language query
   * @param {Object} options - Query options
   * @param {Function} progressCallback - Callback for progress updates
   * @returns {Promise<Object>} Query results
   */
  async queryChannelDataSSE(
    integrationId,
    naturalQuery,
    options = {},
    progressCallback = null,
    req = null,
  ) {
    return this.queryChannelData(integrationId, naturalQuery, options, progressCallback, req);
  }

  /**
   * Process channel data with LLM to answer user's question
   * @private
   * @param {string} integrationId - Integration ID
   * @param {Object} dataContext - Data context for LLM
   * @param {Object} _options - Query options
   * @param {Function} _progressCallback - Callback for progress updates
   * @param {Object} _req - Express request object
   * @returns {Promise<Object>} LLM processed result
   */
  async processChannelDataWithLLM(
    integrationId,
    dataContext,
    _options = {},
    _progressCallback = null,
    _req = null,
    gptClient = null,
    _gptModel = null,
  ) {
    const result = {
      answer: '',
      thinking: '',
      reason: '',
      success: false,
    };

    try {
      // Build comprehensive thinking process
      const thinkingProcess = `
Step 1: User Query Analysis
- User Question: "${dataContext.userQuery}"
- Determining what information is being requested...

Step 2: Channel Data Collection
- Channel Name: "${dataContext.channelTitle}"
- Total Videos in Channel: ${dataContext.totalVideos}
- Videos Retrieved: ${dataContext.videos.length}

Step 3: Video Analysis
- Analyzing ${dataContext.videos.length} videos for patterns and insights

Step 4: Formulating Response
- Extracting specific information requested by the user
- Organizing data for clear presentation
      `.trim();

      result.thinking = thinkingProcess;

      // Prepare comprehensive video data for analysis
      const videoStats = {
        totalVideos: dataContext.totalVideos,
        analyzedVideos: dataContext.videos.length,
        totalViews: dataContext.videos.reduce((sum, v) => sum + (parseInt(v.views) || 0), 0),
        totalLikes: dataContext.videos.reduce((sum, v) => sum + (parseInt(v.likes) || 0), 0),
        totalComments: dataContext.videos.reduce(
          (sum, v) => sum + (parseInt(v.commentCount) || 0),
          0,
        ),
        videos: dataContext.videos,
      };

      // If a GPT client is available, prefer LLM analysis first
      if (gptClient) {
        const systemPrompt = getYouTubeAnalysisPrompt({
          title: dataContext.channelTitle,
          id: dataContext.channelId,
        });

        const formattedVideos = videoStats.videos.map((video, index) => {
          const videoData = {
            index: index + 1,
            videoId: video.videoId,
            videoUrl: video.videoUrl,
            title: video.title,
            publishedAt: video.publishedAt,
            views: video.views,
            likes: video.likes,
            commentCount: video.commentCount,
            duration: video.duration,
          };

          // Include actual comments if available
          if (video.comments && video.comments.length > 0) {
            videoData.comments = video.comments.map((c) => ({
              author: c.author,
              text: c.text,
              likes: c.likes,
              replies: c.replies,
            }));
          }

          return videoData;
        });

        const userPrompt = `User question: "${dataContext.userQuery}"\nChannel: ${dataContext.channelTitle}\nVideos analyzed (${formattedVideos.length}): ${JSON.stringify(formattedVideos, null, 2)}`;

        try {
          const completion = await gptClient.chatCompletion({
            payload: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          });

          const llmText = extractChatText(completion);
          if (llmText) {
            result.answer = llmText;
            result.reason = 'LLM analysis completed';
            result.success = true;
            result.modelWorking = true; // Mark model as working

            return result;
          }
        } catch (llmError) {
          result.modelRunError = {
            message: llmError.message,
            stack: llmError.stack,
            name: llmError.name,
          };
        }
      }
      if (!gptClient) {
        result.modelRunError = {
          message: 'GPT client not available (client not initialized).',
          name: 'ClientUnavailable',
        };
      }

      // Analyze the query to determine what user is asking for
      const queryLower = dataContext.userQuery.toLowerCase();
      let answer = '';

      // Check for channel statistics requests
      if (
        queryLower.includes('channel stat') ||
        queryLower.includes('subscriber') ||
        queryLower.includes('about my channel')
      ) {
        answer = `📊 Channel Analytics: **${dataContext.channelTitle}**\n\n`;
        answer += `**Key Metrics:**\n`;
        answer += `- 👥 Subscribers: **${(dataContext.channelAnalytics.subscribers || 0).toLocaleString()}**\n`;
        answer += `- 👀 Total Views: **${(dataContext.channelAnalytics.viewCount || 0).toLocaleString()}**\n`;
        answer += `- 🎬 Total Videos: **${dataContext.channelAnalytics.videoCount || 0}**\n`;
        answer += `- 📈 Average Views/Video: **${dataContext.channelAnalytics.analytics?.averageViewsPerVideo || 0}**\n`;
        answer += `- 📊 Engagement Rate: **${dataContext.channelAnalytics.analytics?.engagementMetric || '0%'}**\n\n`;
        if (dataContext.channelAnalytics.customUrl) {
          answer += `- 🔗 Channel URL: ${dataContext.channelAnalytics.channelUrl}\n`;
        }
      }

      // Check for channel information requests
      if (queryLower.includes('channel name') || (queryLower.includes('my channel') && !answer)) {
        answer = `Channel Name: **${dataContext.channelTitle}**\n\n`;
        if (queryLower.includes('views') || queryLower.includes('view')) {
          answer += `Total Views: **${videoStats.totalViews.toLocaleString()}** across ${videoStats.analyzedVideos} videos\n\n`;
        }
      }

      // Check for views information
      if (queryLower.includes('views') || queryLower.includes('view')) {
        if (!answer.includes('Total Views')) {
          answer += `Total Views: **${videoStats.totalViews.toLocaleString()}** across ${videoStats.analyzedVideos} videos\n\n`;
        }

        // Add per-video breakdown
        answer += `📊 Per Video Breakdown:\n`;
        const sortedByViews = [...dataContext.videos].sort(
          (a, b) => (b.views || 0) - (a.views || 0),
        );
        sortedByViews.forEach((video, i) => {
          answer += `${i + 1}. "${video.title}": **${(video.views || 0).toLocaleString()} views** (${video.likes || 0} 👍, ${video.commentCount || 0} 💬)\n`;
        });
        answer += '\n';
      }

      // Check for engagement/performance metrics
      if (
        queryLower.includes('engagement') ||
        queryLower.includes('performance') ||
        queryLower.includes('engagement rate')
      ) {
        if (!answer) answer = '';
        answer += `📈 Engagement Metrics:\n`;
        answer += `- Total Likes: **${videoStats.totalLikes}**\n`;
        answer += `- Total Comments: **${videoStats.totalComments}**\n`;
        answer += `- Overall Engagement Rate: **${videoStats.videos.length > 0 ? (((videoStats.totalLikes + videoStats.totalComments) / videoStats.totalViews) * 100).toFixed(2) : 0}%**\n`;
        answer += `- Average Views per Video: **${(videoStats.totalViews / videoStats.analyzedVideos).toFixed(1).toLocaleString()}**\n\n`;

        // Per-video engagement breakdown
        answer += `📊 Engagement by Video:\n`;
        const engagementByVideo = dataContext.videos
          .map((v) => ({
            title: v.title,
            views: v.views || 0,
            likes: v.likes || 0,
            comments: v.commentCount || 0,
            engagement:
              v.views > 0
                ? ((((v.likes || 0) + (v.commentCount || 0)) / v.views) * 100).toFixed(2)
                : '0',
          }))
          .sort((a, b) => parseFloat(b.engagement) - parseFloat(a.engagement));

        engagementByVideo.slice(0, 5).forEach((video, i) => {
          answer += `${i + 1}. **"${video.title}"** - ${video.engagement}% (${video.likes} 👍, ${video.comments} 💬)\n`;
        });
        answer += '\n';
      }

      // Check for best/top/most performing videos
      if (
        queryLower.includes('best') ||
        queryLower.includes('top') ||
        queryLower.includes('most viewed') ||
        queryLower.includes('highest')
      ) {
        if (!answer) answer = '';
        answer += `🏆 Top Performing Videos:\n\n`;

        const topByViews = [...dataContext.videos]
          .sort((a, b) => (b.views || 0) - (a.views || 0))
          .slice(0, 5);
        answer += `**Most Viewed:**\n`;
        topByViews.forEach((video, i) => {
          answer += `${i + 1}. "${video.title}" - **${(video.views || 0).toLocaleString()} views**\n`;
        });

        const topByEngagement = dataContext.videos
          .map((v) => ({
            ...v,
            engagement: v.views > 0 ? ((v.likes || 0) + (v.commentCount || 0)) / v.views : 0,
          }))
          .sort((a, b) => b.engagement - a.engagement)
          .slice(0, 3);

        answer += `\n**Most Engaging:**\n`;
        topByEngagement.forEach((video, i) => {
          const engageRate = (video.engagement * 100).toFixed(2);
          answer += `${i + 1}. "${video.title}" - ${engageRate}% engagement\n`;
        });
        answer += '\n';
      }

      // Check for comments-specific queries
      if (queryLower.includes('comment')) {
        if (!answer) answer = '';
        answer += `📝 Comments Analysis:\n`;
        answer += `- Total Comments Across Videos: **${videoStats.totalComments}**\n\n`;

        // Show videos with comments
        const videosWithComments = dataContext.videos.filter(
          (v) => v.comments && v.comments.length > 0,
        );

        if (videosWithComments.length === 0) {
          answer += `No comments found in the analyzed videos yet.\n`;
        } else {
          answer += `Videos with Comments:\n`;
          videosWithComments.forEach((video, i) => {
            answer += `\n**${i + 1}. "${video.title}"** (${video.comments.length} comments)\n`;
            answer += `   Video Stats: ${video.views} views | ${video.likes} likes | ${video.commentCount} total comments\n\n`;

            // Show all comments for this video
            answer += `   Comments:\n`;
            video.comments.forEach((comment, j) => {
              answer += `   ${j + 1}. **${comment.author}** (👍 ${comment.likes} likes)\n`;
              answer += `      "${comment.text}"\n`;
              if (comment.replies > 0) {
                answer += `      💬 ${comment.replies} replies\n`;
              }
              answer += `\n`;
            });
          });
        }
        answer += '\n';
      }

      // Check for performance metrics
      if (
        queryLower.includes('performance') ||
        queryLower.includes('engagement') ||
        (queryLower.includes('likes') && !queryLower.includes('comment'))
      ) {
        if (!answer) answer = '';
        answer += `Engagement Metrics:\n`;
        answer += `- Total Likes: **${videoStats.totalLikes}**\n`;
        answer += `- Total Comments: **${videoStats.totalComments}**\n`;
        answer += `- Average Views per Video: **${(videoStats.totalViews / videoStats.analyzedVideos).toFixed(1)}**\n\n`;

        // Find top performing video
        const topVideo = dataContext.videos.reduce((prev, current) =>
          (parseInt(current.views) || 0) > (parseInt(prev.views) || 0) ? current : prev,
        );
        answer += `Top Performing Video: "${topVideo.title}" with **${topVideo.views} views**\n\n`;
      }

      // Check for recent/latest videos
      if (
        queryLower.includes('recent') ||
        queryLower.includes('latest') ||
        queryLower.includes('new')
      ) {
        if (!answer) answer = '';
        answer += `Recent Videos:\n`;
        dataContext.videos.slice(0, 5).forEach((video, i) => {
          const pubDate = new Date(video.publishedAt).toLocaleDateString();
          answer += `${i + 1}. "${video.title}" (Published: ${pubDate}, Views: ${video.views})\n`;
        });
        answer += '\n';
      }

      // If no specific pattern matched, provide a comprehensive summary
      if (!answer) {
        answer = `Channel Overview: **${dataContext.channelTitle}**\n\n`;
        answer += `Summary:\n`;
        answer += `- Total Videos: ${videoStats.totalVideos}\n`;
        answer += `- Videos Analyzed: ${videoStats.analyzedVideos}\n`;
        answer += `- Total Views: **${videoStats.totalViews.toLocaleString()}**\n`;
        answer += `- Total Likes: ${videoStats.totalLikes}\n`;
        answer += `- Total Comments: ${videoStats.totalComments}\n`;
        answer += `- Average Views per Video: ${(videoStats.totalViews / videoStats.analyzedVideos).toFixed(1)}\n\n`;

        answer += `Video List with Engagement:\n`;
        dataContext.videos.forEach((video, i) => {
          answer += `\n${i + 1}. **"${video.title}"**\n`;
          answer += `   📊 Views: ${video.views} | 👍 Likes: ${video.likes} | 💬 Comments: ${video.commentCount}\n`;
          answer += `   📅 Published: ${new Date(video.publishedAt).toLocaleDateString()}\n`;

          // Include actual comments if available
          if (video.comments && video.comments.length > 0) {
            answer += `   💭 User Comments:\n`;
            video.comments.slice(0, 3).forEach((comment, j) => {
              const commentText =
                comment.text.substring(0, 80) + (comment.text.length > 80 ? '...' : '');
              answer += `      ${j + 1}. **${comment.author}**: "${commentText}" (👍 ${comment.likes})\n`;
            });
            if (video.comments.length > 3) {
              answer += `      ... and ${video.comments.length - 3} more comments\n`;
            }
          }
        });
        answer += `\n\nRegarding your question: "${dataContext.userQuery}", here is your channel data above.`;
      } else {
        // Add context to answer
        answer += `**Channel:** ${dataContext.channelTitle}\n`;
        answer += `**Analysis Date:** ${new Date().toLocaleDateString()}\n`;
        answer += `**Data Source:** Most Recent ${videoStats.analyzedVideos} Videos\n`;
      }

      result.answer = answer;
      result.success = true;
      result.reason = `Successfully analyzed ${dataContext.videos.length} videos and answered: "${dataContext.userQuery}"`;

      logger.info('[YouTubeService] Video processing successful', {
        videoCount: dataContext.videos.length,
        queryProcessed: dataContext.userQuery.substring(0, 50),
      });

      return result;
    } catch (error) {
      logger.error('[YouTubeService] Error processing videos', {
        error: error.message,
        stack: error.stack,
      });

      result.reason = `Processing encountered an issue: ${error.message}`;
      result.answer = `I encountered an error analyzing your channel data. Here's what I found:\n\n- Channel: ${dataContext.channelTitle}\n- Total Videos: ${dataContext.totalVideos}\n- Query: "${dataContext.userQuery}"\n\nPlease try your query again.`;
      result.thinking += `\n\nError encountered: ${error.message}`;
      return result;
    }
  }
}

module.exports = new YouTubeService();
