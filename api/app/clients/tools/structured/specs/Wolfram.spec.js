const axios = require('axios');
const WolframAlphaAPI = require('../Wolfram');

const SECRET = 'PRIVATE-PROVIDER-DETAIL';

const httpError = (status) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data: `Wolfram|Alpha did not understand ${SECRET}` },
  });

describe('WolframAlphaAPI', () => {
  const appId = process.env.WOLFRAM_APP_ID;

  beforeAll(() => {
    process.env.WOLFRAM_APP_ID = 'probe-app-id';
  });

  afterAll(() => {
    process.env.WOLFRAM_APP_ID = appId;
  });

  it('returns approved text, never the provider body or the app id, when a request fails', async () => {
    const tool = new WolframAlphaAPI({});
    const get = jest.spyOn(axios, 'get');

    get.mockRejectedValueOnce(httpError(501));
    const uninterpretable = await tool._call({ input: SECRET });
    get.mockRejectedValueOnce(httpError(503));
    const unavailable = await tool._call({ input: 'integrate x' });
    get.mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${SECRET}`));
    const network = await tool._call({ input: 'integrate x' });
    get.mockResolvedValueOnce({ data: 'x^2/2' });
    const answer = await tool._call({ input: 'integrate x' });

    expect(uninterpretable).toMatch(/^Error: Wolfram\|Alpha could not interpret the input\./);
    expect(unavailable).toBe('Error: Wolfram|Alpha is unavailable; try again later (status 503).');
    expect(network).toBe('Error: The tool request failed.');
    expect(answer).toBe('x^2/2');
    for (const result of [uninterpretable, unavailable, network]) {
      expect(result).not.toContain(SECRET);
      expect(result).not.toContain('probe-app-id');
    }
  });
});
