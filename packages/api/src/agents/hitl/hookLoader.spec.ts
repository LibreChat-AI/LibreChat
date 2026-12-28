import { logger } from '@librechat/data-schemas';
import type { TToolApprovalHookConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import {
  loadConfiguredToolApprovalHooks,
  applyStagedToolApprovalHooks,
  stageToolApprovalHooks,
  loadToolApprovalHooks,
} from './hookLoader';
import {
  getRegisteredToolApprovalHookCount,
  buildToolApprovalHooks,
  clearToolApprovalHooks,
} from './hooks';

/** A conforming hook module: (options) => (context) => (input) => decision. */
const goodModule = (options?: Record<string, unknown>) => () => async () => ({
  decision: (options?.decision as 'ask') ?? 'ask',
});

describe('loadToolApprovalHooks', () => {
  beforeEach(() => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  afterEach(() => {
    clearToolApprovalHooks();
    jest.restoreAllMocks();
  });

  test('registers a hook from a module default export', async () => {
    const importModule = jest.fn(async () => ({ default: goodModule }));
    const n = await loadToolApprovalHooks([{ module: './hook.js', matcher: 'write_.*' }], {
      importModule,
    });
    expect(n).toBe(1);
    expect(getRegisteredToolApprovalHookCount()).toBe(1);
    expect(importModule).toHaveBeenCalledTimes(1);
  });

  test('supports a module that IS the builder (no default export)', async () => {
    const importModule = jest.fn(async () => goodModule);
    expect(await loadToolApprovalHooks([{ module: 'some-pkg' }], { importModule })).toBe(1);
  });

  test('passes the entry options to the builder', async () => {
    const builder = jest.fn(goodModule);
    const importModule = jest.fn(async () => ({ default: builder }));
    await loadToolApprovalHooks([{ module: './h.js', options: { foo: 'bar' } }], { importModule });
    expect(builder).toHaveBeenCalledWith({ foo: 'bar' });
  });

  test('returns 0 for empty / undefined config and registers nothing', async () => {
    expect(await loadToolApprovalHooks(undefined)).toBe(0);
    expect(await loadToolApprovalHooks([])).toBe(0);
    expect(getRegisteredToolApprovalHookCount()).toBe(0);
  });

  test('skips a module whose export is not a function (no crash)', async () => {
    const importModule = jest.fn(async () => ({ default: { notAFunction: true } }));
    expect(
      await loadToolApprovalHooks([{ module: './bad.js', onLoadError: 'skip' }], { importModule }),
    ).toBe(0);
    expect(getRegisteredToolApprovalHookCount()).toBe(0);
    expect(logger.error).toHaveBeenCalled();
  });

  test('skips when the builder returns a non-function', async () => {
    const importModule = jest.fn(async () => ({ default: () => 'not a factory' }));
    expect(
      await loadToolApprovalHooks([{ module: './bad.js', onLoadError: 'skip' }], { importModule }),
    ).toBe(0);
  });

  test('resolves (does not throw) when a module import fails', async () => {
    const importModule = jest.fn(async () => {
      throw new Error('cannot find module');
    });
    await expect(
      loadToolApprovalHooks([{ module: './missing.js', onLoadError: 'skip' }], { importModule }),
    ).resolves.toBe(0);
    expect(getRegisteredToolApprovalHookCount()).toBe(0);
    expect(logger.error).toHaveBeenCalled();
  });

  test('continues past a bad entry to load the good ones', async () => {
    const importModule = jest.fn(async (spec: string) =>
      spec.includes('bad') ? Promise.reject(new Error('nope')) : { default: goodModule },
    );
    const n = await loadToolApprovalHooks(
      [{ module: './bad.js', onLoadError: 'skip' }, { module: './good.js' }],
      {
        importModule,
      },
    );
    expect(n).toBe(1);
    expect(getRegisteredToolApprovalHookCount()).toBe(1);
  });

  test('reload unregisters the previous batch (idempotent, no double-register)', async () => {
    const importModule = jest.fn(async () => ({ default: goodModule }));
    await loadToolApprovalHooks([{ module: './a.js' }, { module: './b.js' }], { importModule });
    expect(getRegisteredToolApprovalHookCount()).toBe(2);

    // A reload with a single hook must drop the previous two.
    await loadToolApprovalHooks([{ module: './a.js' }], { importModule });
    expect(getRegisteredToolApprovalHookCount()).toBe(1);
  });

  test('unwraps a nested default (CJS/transpiled `exports.default = fn` interop)', async () => {
    // import() of TS/Babel CJS output surfaces as { default: { default: builder } }.
    const importModule = jest.fn(async () => ({ default: { default: goodModule } }));
    expect(await loadToolApprovalHooks([{ module: './cjs.js' }], { importModule })).toBe(1);
    expect(getRegisteredToolApprovalHookCount()).toBe(1);
  });

  test('skips an entry with an invalid matcher regex (does not register a throwing pattern)', async () => {
    const importModule = jest.fn(async () => ({ default: goodModule }));
    expect(
      await loadToolApprovalHooks([{ module: './h.js', matcher: '[', onLoadError: 'skip' }], {
        importModule,
      }),
    ).toBe(0);
    expect(getRegisteredToolApprovalHookCount()).toBe(0);
    expect(importModule).not.toHaveBeenCalled(); // rejected before import
    expect(logger.error).toHaveBeenCalled();
  });

  test('loads valid hooks even when a sibling entry has a bad matcher', async () => {
    const importModule = jest.fn(async () => ({ default: goodModule }));
    const n = await loadToolApprovalHooks(
      [
        { module: './bad.js', matcher: '(', onLoadError: 'skip' },
        { module: './good.js', matcher: 'write_.*' },
      ],
      { importModule },
    );
    expect(n).toBe(1);
  });

  describe('onLoadError', () => {
    const ask = async (matcher: string | undefined, toolName: string) => {
      const hook = buildToolApprovalHooks({}).find((h) => h.matcher === matcher);
      expect(hook).toBeDefined();
      return hook!.hook({ toolName } as never, new AbortController().signal);
    };

    test('defaults to fail_closed: a throwing module registers a guard that asks', async () => {
      const importModule = jest.fn(async () => {
        throw new Error('cannot find module /secret/path');
      });
      const count = await loadToolApprovalHooks([{ module: './missing.js', matcher: '^write_' }], {
        importModule,
      });
      expect(count).toBe(0);
      expect(getRegisteredToolApprovalHookCount()).toBe(1);
      const result = await ask('^write_', 'write_file');
      expect(result).toEqual({ decision: 'ask', reason: expect.any(String), failed: true });
      expect(result.reason).not.toContain('/secret/path');
    });

    test('fail_closed on an invalid matcher guards every tool', async () => {
      await loadToolApprovalHooks([{ module: './h.js', matcher: '[' }], {
        importModule: jest.fn(async () => ({ default: goodModule })),
      });
      expect(await ask(undefined, 'any_tool')).toMatchObject({ decision: 'ask' });
    });

    test('fail_closed covers a bad export and a bad factory', async () => {
      await loadToolApprovalHooks([{ module: './a.js' }], {
        importModule: jest.fn(async () => ({ default: { nope: true } })),
      });
      expect(getRegisteredToolApprovalHookCount()).toBe(1);
      expect(await ask(undefined, 'any_tool')).toMatchObject({ decision: 'ask' });

      await loadToolApprovalHooks([{ module: './b.js' }], {
        importModule: jest.fn(async () => ({ default: () => 'not a factory' })),
      });
      expect(getRegisteredToolApprovalHookCount()).toBe(1);
      expect(await ask(undefined, 'any_tool')).toMatchObject({ decision: 'ask' });
    });

    test('forwards timeoutMs from config to the registered hook', async () => {
      const importModule = jest.fn(async () => ({ default: goodModule }));
      await loadToolApprovalHooks([{ module: './h.js', timeoutMs: 60_000 }], { importModule });
      expect(buildToolApprovalHooks({})[0]?.timeoutMs).toBe(60_000);
    });

    test('crash rejects instead of starting without the hook', async () => {
      const importModule = jest.fn(async () => {
        throw new Error('boom');
      });
      await expect(
        loadToolApprovalHooks([{ module: './h.js', onLoadError: 'crash' }], { importModule }),
      ).rejects.toThrow('boom');
      await expect(
        loadToolApprovalHooks([{ module: './h.js', matcher: '[', onLoadError: 'crash' }], {
          importModule,
        }),
      ).rejects.toThrow('Invalid matcher');
    });
  });

  describe('config reload', () => {
    const reloaded = (hooks: TToolApprovalHookConfig[], enabled = true) =>
      ({ endpoints: { agents: { toolApproval: { enabled, hooks } } } }) as AppConfig;
    const matchers = () => buildToolApprovalHooks({}).map(({ matcher }) => matcher);

    beforeEach(async () => {
      await loadToolApprovalHooks([{ module: './old.js', matcher: 'old' }], {
        importModule: async () => ({ default: goodModule }),
      });
    });

    test('keeps the previous hooks in force until the reloaded config is published', async () => {
      const appConfig = reloaded([{ module: './new.js', matcher: 'new' }]);
      let finish: (mod: unknown) => void = () => undefined;
      const importModule = () => new Promise<unknown>((resolve) => (finish = resolve));

      const staging = stageToolApprovalHooks(appConfig, { mode: 'reload', importModule });
      expect(matchers()).toEqual(['old']);
      finish({ default: goodModule });
      await staging;
      expect(matchers()).toEqual(['old']);

      applyStagedToolApprovalHooks(appConfig);
      expect(matchers()).toEqual(['new']);
    });

    test('keeps the previous hooks when a crash entry refuses the reload', async () => {
      const appConfig = reloaded([{ module: './new.js', onLoadError: 'crash' }]);
      const importModule = async () => Promise.reject(new Error('boom'));

      await expect(
        stageToolApprovalHooks(appConfig, { mode: 'reload', importModule }),
      ).rejects.toThrow('boom');
      applyStagedToolApprovalHooks(appConfig);
      expect(matchers()).toEqual(['old']);
    });

    test('runs hooks listed with approval off only where an override turns it on', async () => {
      const importModule = async () => ({ default: goodModule });
      const appConfig = reloaded([{ module: './new.js', matcher: 'new' }], false);

      await stageToolApprovalHooks(appConfig, { mode: 'reload', importModule });
      applyStagedToolApprovalHooks(appConfig);
      expect(matchers()).toEqual([]);
      expect(buildToolApprovalHooks({ appConfig })).toEqual([]);
      expect(buildToolApprovalHooks({ appConfig: reloaded([]) })).toHaveLength(1);
    });

    test('guards instead of crashing when approval is off and a crash entry fails', async () => {
      const importModule = async () => Promise.reject(new Error('boom'));
      const appConfig = reloaded([{ module: './new.js', onLoadError: 'crash' }], false);

      await expect(loadConfiguredToolApprovalHooks(appConfig, { importModule })).resolves.toBe(0);
      const [guard] = buildToolApprovalHooks({ appConfig: reloaded([]) });
      expect(await guard.hook({ toolName: 'any' } as never, new AbortController().signal)).toEqual(
        expect.objectContaining({ decision: 'ask' }),
      );
    });

    test('stages nothing at startup, which loads its hooks itself', async () => {
      const importModule = jest.fn(async () => ({ default: goodModule }));
      const appConfig = reloaded([{ module: './new.js' }]);

      await stageToolApprovalHooks(appConfig, { mode: 'startup', importModule });
      applyStagedToolApprovalHooks(appConfig);
      expect(matchers()).toEqual(['old']);
      expect(importModule).not.toHaveBeenCalled();
    });
  });

  describe('module specifier resolution', () => {
    test('resolves an app-root-relative FILE without a leading dot to a file:// URL', async () => {
      const importModule = jest.fn(async () => ({ default: goodModule }));
      // `hookLoader.ts` exists next to this spec — a bare-looking path that is a real file.
      await loadToolApprovalHooks([{ module: 'hookLoader.ts' }], {
        importModule,
        basePath: __dirname,
      });
      expect(importModule).toHaveBeenCalledWith(
        expect.stringMatching(/^file:\/\/.*hookLoader\.ts$/),
      );
    });

    test('leaves a bare package specifier untouched when no such file exists', async () => {
      const importModule = jest.fn(async () => ({ default: goodModule }));
      await loadToolApprovalHooks([{ module: 'some-approval-hooks-pkg' }], {
        importModule,
        basePath: __dirname,
      });
      expect(importModule).toHaveBeenCalledWith('some-approval-hooks-pkg');
    });

    test('resolves a ./ relative path to a file:// URL', async () => {
      const importModule = jest.fn(async () => ({ default: goodModule }));
      await loadToolApprovalHooks([{ module: './hooks/x.js' }], {
        importModule,
        basePath: '/srv/app',
      });
      expect(importModule).toHaveBeenCalledWith('file:///srv/app/hooks/x.js');
    });
  });
});
