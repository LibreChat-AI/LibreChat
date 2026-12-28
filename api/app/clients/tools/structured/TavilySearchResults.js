const { fetch } = require('undici');
const { Tool } = require('@librechat/agents/langchain/tools');
const { getEnvironmentVariable } = require('@librechat/agents/langchain/utils/env');
const {
  createTavilySearchSchema,
  getEnvProxyDispatcher,
  runToolRequest,
  toolRequestBudget,
} = require('@librechat/api');

const tavilySearchJsonSchema = createTavilySearchSchema();

class TavilySearchResults extends Tool {
  static lc_name() {
    return 'TavilySearchResults';
  }

  constructor(fields = {}) {
    super(fields);
    this.envVar = 'TAVILY_API_KEY';
    /* Used to initialize the Tool without necessary variables. */
    this.override = fields.override ?? false;
    this.timeouts = fields.timeouts;
    this.apiKey = fields[this.envVar] ?? this.getApiKey();

    this.kwargs = fields?.kwargs ?? {};
    this.name = 'tavily_search_results_json';
    this.description =
      'A search engine optimized for comprehensive, accurate, and trusted results. Useful for when you need to answer questions about current events.';

    this.schema = tavilySearchJsonSchema;
  }

  static get jsonSchema() {
    return tavilySearchJsonSchema;
  }

  getApiKey() {
    const apiKey = getEnvironmentVariable(this.envVar);
    if (!apiKey && !this.override) {
      throw new Error(`Missing ${this.envVar} environment variable.`);
    }
    return apiKey;
  }

  async _call(input) {
    const { query, ...rest } = input;

    const requestBody = {
      api_key: this.apiKey,
      query,
      ...rest,
      ...this.kwargs,
    };

    const fetchOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Name': 'librechat',
      },
      body: JSON.stringify(requestBody),
      signal: toolRequestBudget(this.timeouts).signal,
    };

    const dispatcher = getEnvProxyDispatcher();
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }

    return runToolRequest({
      service: 'Tavily',
      request: () => fetch('https://api.tavily.com/search', fetchOptions),
      read: async (response) => JSON.stringify(await response.json()),
    });
  }
}

module.exports = TavilySearchResults;
