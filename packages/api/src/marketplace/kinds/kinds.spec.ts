import {
  createSkillKind,
  createPromptKind,
  createKindRegistry,
  projectSkill,
  projectPrompt,
} from './index';
import { scanListingContent, redactPath } from '../scan';
import { buildCard, widensCapabilities } from './types';

const SECRET = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';

describe('projectors', () => {
  it('keep secrets in slots the allowlist does not name out of the payload', () => {
    const skill = projectSkill({
      skill: {
        name: 'code-review',
        description: 'Reviews a diff.',
        body: 'Read the diff.',
        ...{
          frontmatter: { 'x-note': SECRET },
          displayTitle: SECRET,
          authorName: SECRET,
          sourceMetadata: { token: SECRET },
        },
      },
      files: [
        {
          row: {
            relativePath: 'notes.md',
            bytes: 5,
            ...{ filepath: `/uploads/${SECRET}`, storageKey: SECRET, file_id: SECRET },
          },
          text: 'notes',
        },
      ],
    });
    const prompt = projectPrompt({
      name: 'Release notes',
      category: 'writing',
      productionPrompt: { prompt: 'Summarize.', type: 'text' },
      ...{ oneliner: SECRET, authorName: SECRET, author: SECRET, sourceProjectId: SECRET },
    });
    expect(skill.ok && prompt.ok).toBe(true);
    expect(JSON.stringify([skill, prompt])).not.toContain(SECRET);
  });

  it('hard-blocks a key in a skill body with the field path and never the value', () => {
    const projected = projectSkill({
      skill: { name: 'leaky', description: 'x', body: `Use ${SECRET}` },
      files: [],
    });
    if (!projected.ok) {
      throw new Error('projection failed');
    }
    const scan = scanListingContent(projected.value.payload, projected.value.files);
    expect(scan.blocked).toEqual([{ path: 'payload.body', rule: 'api-key' }]);
    expect(JSON.stringify(scan)).not.toContain(SECRET);
  });

  it('never echoes a secret that appears in a file name', () => {
    const scan = scanListingContent({}, [{ path: `${SECRET}.txt`, text: `Use ${SECRET}` }]);
    expect(scan.blocked).toEqual([{ path: 'files[0]', rule: 'api-key' }]);
    expect(JSON.stringify(scan)).not.toContain(SECRET);
  });

  it('never echoes a URL-encoded secret in a file name', () => {
    const encoded = [...SECRET.slice(0, 2)].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
    const name = `${encoded}${SECRET.slice(2)}.txt`;
    const scan = scanListingContent({}, [{ path: name, text: `Use ${SECRET}` }]);
    expect(scan.blocked).toEqual([{ path: 'files[0]', rule: 'api-key' }]);
    expect(JSON.stringify(scan)).not.toContain(name);
  });

  it('blocks a URL password or token username but lets the git user through', () => {
    const scan = (text: string) => scanListingContent({ text }, []).blocked;
    expect(scan('clone https://user:hunter2@host.example/repo')).toEqual([
      { path: 'payload.text', rule: 'url-credentials' },
    ]);
    expect(scan('clone ssh://git@github.com/org/repo.git')).toEqual([]);
    expect(scan('clone https://git@host.example/repo')).toEqual([]);
    expect(scan('clone https://ghtoken123@host.example/repo')).toEqual([
      { path: 'payload.text', rule: 'url-credentials' },
    ]);
    expect(scan('clone https://${TOKEN}@host.example/repo')).toEqual([]);
  });

  it('exempts only a username that is one complete placeholder', () => {
    const scan = (text: string) => scanListingContent({ text }, []).blocked.length;
    expect(scan('clone https://${TOKEN}@host.example/repo')).toBe(0);
    expect(scan('clone https://${TOKEN}liveSecret123@host.example/repo')).toBe(1);
  });

  it('blocks an AWS access key id between underscores in a file name', () => {
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    const scan = scanListingContent({}, [{ path: `backup_${key}_old.txt`, text: 'notes' }]);
    expect(scan.blocked).toEqual([{ path: 'files[0]', rule: 'aws-access-key' }]);
  });

  it('lets a complete placeholder password through and still blocks a literal one', () => {
    const scan = (text: string) => scanListingContent({ text }, []).blocked.length;
    expect(scan('connect to https://user:${PASSWORD}@host.example')).toBe(0);
    expect(scan('connect to https://user:{{password}}@host.example')).toBe(0);
    expect(scan('connect to https://user:${PASSWORD}x@host.example')).toBe(1);
  });
});

describe('credential parameters', () => {
  const scan = (text: string) => scanListingContent({ text }, []).blocked.length;

  it('exempts only complete placeholders, not a literal starting with $', () => {
    expect(scan('https://h.example/x?password=${PASSWORD}&a=1')).toBe(0);
    expect(scan('https://h.example/x?token={{token}}')).toBe(0);
    expect(scan('https://h.example/x?key=<your-key>')).toBe(0);
    expect(scan('https://h.example/x?password=$uperSecret123')).toBe(1);
    expect(scan('https://h.example/x?password=${A}tail')).toBe(1);
    expect(scan('https://h.example/x?password=%24%7BPASSWORD%7D')).toBe(0);
    expect(scan('https://h.example/x?password=%24%7BA%7Dtail')).toBe(1);
    expect(scan('https://h.example/x?password=%24%7BA%7Dsecret%7D')).toBe(1);
    expect(scan('curl "https://h.example/x?token=${TOKEN}"')).toBe(0);
    expect(scan('https://h.example/x?token=%7B%7Btoken%7D%7D')).toBe(0);
  });

  it('treats an empty value inside quotes or a link as no credential', () => {
    expect(scan('curl "https://h.example/x?token="')).toBe(0);
    expect(scan('[docs](https://h.example/x?token=)')).toBe(0);
    expect(scan('curl "https://h.example/x?token=abc123"')).toBe(1);
  });

  it('matches encoded parameter names', () => {
    expect(scan('https://h.example/x?%74oken=abc')).toBe(1);
    expect(scan('https://h.example/x?api%5Fkey=abc')).toBe(1);
    expect(scan('100% coverage; https://h.example/x?%74oken=abc')).toBe(1);
  });
});

describe('content limits', () => {
  it('warns about a random token that appears only in a file name, without echoing it', () => {
    const name = 'q8Zr2LmX0vTy7KbN4wPe9HcJ3sFd6GuA1oRi5YxE';
    const scan = scanListingContent({}, [{ path: `${name}.txt`, text: 'notes' }]);
    expect(scan.blocked).toEqual([]);
    expect(scan.warnings).toEqual([{ path: 'files[0]', rule: 'high-entropy' }]);
  });

  it('blocks a credential that appears only in a file name', () => {
    const scan = scanListingContent({}, [{ path: `${SECRET}.txt`, text: 'notes' }]);
    expect(scan.blocked).toEqual([{ path: 'files[0]', rule: 'api-key' }]);
  });

  it('finds a credential prefix after an underscore and keeps it out of the path', () => {
    const scan = scanListingContent({}, [{ path: `backup_${SECRET}.txt`, text: 'notes' }]);
    expect(scan.blocked).toEqual([{ path: 'files[0]', rule: 'api-key' }]);
    expect(redactPath(`backup_${SECRET}.txt`)).toBe('[redacted]');
  });

  it('blocks a secret used as an object key without echoing it', () => {
    const scan = scanListingContent({ env: { [SECRET]: 'x' } }, []);
    expect(scan.blocked).toEqual([{ path: 'payload.env.[redacted]', rule: 'api-key' }]);
    expect(JSON.stringify(scan)).not.toContain(SECRET);
  });

  it('scans long runs of scheme and token characters in linear time', () => {
    const started = Date.now();
    for (const text of ['a-'.repeat(40_000), 'eyJ-'.repeat(20_000)]) {
      expect(scanListingContent({ text }, []).blocked).toEqual([]);
    }
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('scans repeated encoded placeholders in bounded time', () => {
    const started = Date.now();
    const text = '?key=%7B'.repeat(40_000) + '%7D';
    expect(scanListingContent({ text }, []).blocked).toEqual([
      { path: 'payload.text', rule: 'url-credential-param' },
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('bounds a prompt by the configured length', () => {
    const source = { name: 'Long', category: '', productionPrompt: { prompt: 'x'.repeat(10) } };
    expect(projectPrompt(source, { maxPromptLength: 9 })).toMatchObject({ ok: false });
    expect(projectPrompt(source, { maxPromptLength: 10 })).toMatchObject({ ok: true });
  });
});

describe('disabled copies', () => {
  const limits = { maxFileBytes: 10, maxVersionBytes: 10, maxFiles: 1 };
  const disabled = { marketplace: { disabled: true } };

  it('are SOURCE_UNAVAILABLE before any file is read', async () => {
    const readSkillFile = jest.fn();
    const listSkillFiles = jest.fn();
    const skill = createSkillKind({
      getSkillById: async () => ({ name: 'a-skill', description: 'x', ...disabled }),
      listSkillFiles,
      readSkillFile,
    });
    const prompt = createPromptKind({
      getPromptGroup: async () => ({
        name: 'p',
        category: '',
        productionPrompt: { prompt: 'hi' },
        ...disabled,
      }),
    });
    const ctx = { req: {} as never, limits };
    expect(await skill.load(ctx, 'id')).toMatchObject({
      ok: false,
      error: { code: 'LISTING_SOURCE_UNAVAILABLE' },
    });
    expect(listSkillFiles).not.toHaveBeenCalled();
    expect(await prompt.load(ctx, 'id')).toMatchObject({
      ok: false,
      error: { code: 'LISTING_SOURCE_UNAVAILABLE' },
    });
  });
});

describe('skill capabilities', () => {
  const kind = createSkillKind({
    getSkillById: async () => null,
    listSkillFiles: async () => [],
    readSkillFile: async () => Buffer.alloc(0),
  });
  const derive = (fields: Record<string, unknown>, files: Array<Record<string, unknown>> = []) => {
    const projected = projectSkill({
      skill: { name: 'a-skill', description: 'x', body: '', ...fields },
      files: files.map((row) => ({ row: row as never, text: '' })),
    });
    if (!projected.ok) {
      throw new Error('projection failed');
    }
    return kind.capabilities(projected.value);
  };

  it('derives allowedTools, alwaysApply, modelInvocation and executableFiles', () => {
    expect(derive({ allowedTools: ['Bash(git add:*)'], alwaysApply: true })).toEqual([
      'allowedTools:Bash(git%20add%3A*)',
      'alwaysApply',
      'modelInvocation',
    ]);
    expect(
      derive({ disableModelInvocation: true }, [
        { relativePath: 'run.sh', bytes: 0, isExecutable: true },
      ]),
    ).toEqual(['executableFiles']);
  });

  it('respects both the bundled file cap and the snapshot read limit', async () => {
    const files = [
      { relativePath: 'a.md', bytes: 1 },
      { relativePath: 'b.md', bytes: 1 },
    ];
    let reading = 0;
    const capped = createSkillKind({
      getSkillById: async () => ({ name: 'a-skill', description: 'x', body: '' }),
      listSkillFiles: async () => files,
      readSkillFile: async () => {
        expect(++reading).toBe(1);
        await Promise.resolve();
        reading--;
        return Buffer.from('x');
      },
    });
    const load = (maxFiles: number) =>
      capped.load(
        {
          req: {} as never,
          limits: { maxFileBytes: 10, maxVersionBytes: 10, maxFiles, snapshotReads: 1 },
        },
        'id',
      );
    expect(await load(1)).toMatchObject({
      ok: false,
      error: { code: 'LISTING_VERSION_TOO_LARGE' },
    });
    expect(await load(2)).toMatchObject({ ok: true });
  });

  it('treats any new capability against the approved version as widening', () => {
    expect(widensCapabilities(['modelInvocation'], ['modelInvocation', 'alwaysApply'])).toBe(false);
    expect(widensCapabilities(['modelInvocation', 'alwaysApply'], ['modelInvocation'])).toBe(true);
  });

  it('resolves a kind by its resource type', () => {
    expect(createKindRegistry([kind]).forResource('skill')?.kind).toBe('skill');
  });
});

describe('listing cards', () => {
  it('keeps the words apart when a derived summary spans lines', () => {
    const card = buildCard({ name: 'Helper', summary: 'Drafts replies.\r\n\nChecks tone.' });

    expect(card.summary).toBe('Drafts replies. Checks tone.');
  });
});
