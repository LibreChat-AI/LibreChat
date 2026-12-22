import { FileSources, EImageOutputType } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TurnSource } from '~/agents/scope';
import type { RequestUser } from '~/types/http';
import { updateChatTurnState } from './state';
import { requestRun } from './run';

const user: RequestUser = {
  _id: 'user-1',
  id: 'user-1',
  email: 'user@example.test',
  emailVerified: true,
  provider: 'local',
};
const config: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
};

describe('requestRun', () => {
  it('gives the request as the scope, and its stream', () => {
    const req: TurnSource = { user, config, body: {} };
    updateChatTurnState(req, { streamId: 'stream-1' });

    const run = requestRun(req);

    expect(run.scope).toBe(req);
    expect(run.streamId).toBe('stream-1');
  });

  it('refuses a request whose run has no stream', () => {
    expect(() => requestRun({ user, config, body: {} })).toThrow(
      'A chat run needs its stream before setup',
    );
  });

  it('refuses a request without its user before reading the stream', () => {
    const req: TurnSource = { config, body: {} };
    updateChatTurnState(req, { streamId: 'stream-1' });

    expect(() => requestRun(req)).toThrow('signed-in user and the loaded config');
  });
});
