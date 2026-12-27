/** Takes the place of the server's logger, whose module also brings the database along. */
const ignore = () => {};

export const logger = { debug: ignore, info: ignore, warn: ignore, error: ignore };
