import type { TurnCaller, TurnSource, TurnScope } from './scope';
import type { ServerRequest } from '~/types/http';

/** Types only: `tsc` checks this file, and an expected error that is missing fails it. */
describe('the scope of a chat turn', () => {
  const read = (_value: unknown): void => undefined;

  it('is satisfied by a request', () => {
    const helper = (_req: TurnSource): void => undefined;
    const caller = (_req: TurnCaller): void => undefined;
    const route = (req: ServerRequest): void => {
      helper(req);
      caller(req);
    };
    expect(route).toBeInstanceOf(Function);
  });

  it('gives no access to HTTP', () => {
    const helper = (scope: TurnScope): void => {
      // @ts-expect-error A run has no headers.
      read(scope.headers);
      // @ts-expect-error A run has no response.
      read(scope.res);
      // @ts-expect-error A run has no route parameters.
      read(scope.params);
      // @ts-expect-error A run has no query.
      read(scope.query);
      // @ts-expect-error A run has no Express application.
      read(scope.app);
    };
    expect(helper).toBeInstanceOf(Function);
  });

  it('is not a request, and has a user and a config', () => {
    const route = (_req: ServerRequest): void => undefined;
    const setup = (_scope: TurnScope): void => undefined;
    const caller = (scope: TurnScope, source: TurnSource): void => {
      // @ts-expect-error A helper that needs HTTP cannot be given a run.
      route(scope);
      // @ts-expect-error The user and config of a turn may still be missing.
      setup(source);
    };
    expect(caller).toBeInstanceOf(Function);
  });
});
