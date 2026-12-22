import { FileContext } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { CodeFileAgent } from './queued';
import { planCodeFileUploads, prepareQueuedCodeFileContext } from './queued';

function file(id: string, overrides: Partial<TFile> = {}): TFile {
  return {
    file_id: id,
    filename: 'data.csv',
    filepath: '/uploads/data.csv',
    type: 'text/csv',
    user: 'user-1',
    object: 'file',
    bytes: 10,
    embedded: false,
    usage: 0,
    context: FileContext.message_attachment,
    ...overrides,
  };
}

function agent(id: string, files: TFile[]): CodeFileAgent {
  return {
    id,
    fileConsumers: { executeCode: true, fileSearch: false },
    provisionState: {
      codeEnvFiles: files,
      vectorDBFiles: [],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(),
    },
    dynamicToolContextMap: {},
  };
}

describe('queued code-file destinations', () => {
  it('keeps an advertised shared path when a lazy agent adds a newer colliding input', () => {
    const shared = file('shared', { createdAt: '2026-09-01' });
    const parent = agent('parent', [{ ...shared }]);
    prepareQueuedCodeFileContext(parent, [parent], 'user-1');
    const advertised = parent.provisionState?.codeEnvDestinations?.get('shared');
    const child = agent('child', [{ ...shared }, file('new', { createdAt: '2026-10-01' })]);
    prepareQueuedCodeFileContext(child, [parent, child], 'user-1', true);

    expect(child.provisionState?.codeEnvDestinations?.get('shared')).toBe(advertised);
    expect(child.provisionState?.codeEnvDestinations?.get('new')).not.toBe(advertised);
    expect(
      planCodeFileUploads({
        context: child,
        contexts: [parent, child],
        agentId: child.id,
        userId: 'user-1',
        useAdvertisedNames: true,
      }).find((upload) => upload.file.file_id === 'shared')?.destination,
    ).toBe(advertised);
  });

  it('does not move a confirmed live path when another agent also queues that file', () => {
    const shared = file('shared', {
      createdAt: '2026-09-01',
      metadata: {
        codeEnvRefs: {
          default: {
            kind: 'user',
            id: 'user-1',
            storage_session_id: 'session',
            file_id: 'remote',
            sandboxFilename: 'data.csv',
          },
        },
      },
    });
    const parent = agent('parent', [file('new', { createdAt: '2026-10-01' })]);
    parent.tool_resources = { execute_code: { files: [shared] } };
    const child = agent('child', [{ ...shared }, file('new', { createdAt: '2026-10-01' })]);
    for (const current of [parent, child]) {
      prepareQueuedCodeFileContext(current, [parent, child], 'user-1');
    }

    expect(parent.provisionState?.codeEnvDestinations?.get('new')).not.toBe('data.csv');
    expect(child.provisionState?.codeEnvDestinations?.get('shared')).toBe('data.csv');
  });

  it.each([false, true])(
    'keeps one shared snapshot name across private contributors (reverse %s)',
    (reverse) => {
      const shared = file('shared', { context: FileContext.execute_code_snapshot });
      const privateFile = file('private', {
        metadata: {
          codeEnvRef: {
            kind: 'agent',
            id: 'child',
            storage_session_id: 'private-session',
            file_id: 'private-object',
            sandboxFilename: 'data.csv',
          },
        },
      });
      const parent = agent('parent', [shared]);
      const child = agent('child', [shared, privateFile]);
      child.provisionState!.agentScopedFileIds.add('private');
      const contexts = reverse ? [child, parent] : [parent, child];
      for (const context of contexts) prepareQueuedCodeFileContext(context, contexts, 'user-1');
      for (const context of contexts) {
        const uploads = planCodeFileUploads({
          context,
          contexts,
          agentId: context.id,
          userId: 'user-1',
          useAdvertisedNames: true,
        });
        expect(uploads.find(({ file }) => file.file_id === 'shared')?.destination).toBe('data.csv');
        expect(new Set(uploads.map(({ destination }) => destination)).size).toBe(uploads.length);
      }
      expect(child.provisionState?.codeEnvDestinations?.get('private')).toMatch(/^data-.+\.csv$/);
      expect(child.dynamicToolContextMap?.queued_code_files).toContain(
        child.provisionState?.codeEnvDestinations?.get('private'),
      );
    },
  );

  it('retains advertised paths after one file succeeds and another remains queued', () => {
    const current = agent('parent', [file('first'), file('second')]);
    prepareQueuedCodeFileContext(current, [current], 'user-1');
    const advertised = new Map(current.provisionState?.codeEnvDestinations);
    current.provisionState!.codeEnvFiles = [file('second')];
    current.pendingProvisionedCodeFiles = [
      {
        id: 'remote-first',
        name: advertised.get('first')!,
        storage_session_id: 'session',
        resource_id: 'user-1',
        kind: 'user',
      },
    ];
    prepareQueuedCodeFileContext(current, [current], 'user-1');

    expect(current.provisionState?.codeEnvDestinations?.get('second')).toBe(
      advertised.get('second'),
    );
  });

  it('announces oversized code files under their own context key without listing them as queued', () => {
    const oversized = file('big-pdf', {
      filename: 'scan.pdf',
      type: 'application/pdf',
      bytes: 60 * 1024 * 1024,
    });
    const current = agent('parent', []);
    current.provisionState!.tooLargeCodeFiles = [oversized];

    prepareQueuedCodeFileContext(current, [current], 'user-1');

    expect(current.dynamicToolContextMap?.queued_code_files).toBeUndefined();
    expect(current.dynamicToolContextMap?.oversized_code_files).toContain('"scan.pdf" (60 MB)');
  });
});
