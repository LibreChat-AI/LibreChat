import { ArtifactModes, ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import type { ContextEntry, SendSnapshot, TurnContextAgent } from './registry';
import type { RetrievedFile } from '~/files/rag/context';
import type { TurnContextMessage } from './anchor';
import type { TurnPlan } from './ledger';
import { assembleSystemPrompt, contributeContext, ContextPartKeys } from '../systemParts';
import { generateArtifactsPrompt, generateVisualsPrompt, visualsPrompt } from '~/prompts';
import { findGone, renderAnchorText, storeOwned } from './registry';
import { formatContextUpdate } from '../contextUpdates';
import { formatMemoryContext } from '../memory';
import { applyTurnContext } from './anchor';
import { planTurnContext } from './ledger';

const START = '2026-03-09T20:00:00.000Z';
const minutes = (n: number) => new Date(Date.parse(START) + n * 60_000).toISOString();
const ARTIFACTS = generateArtifactsPrompt({
  endpoint: EModelEndpoint.openAI,
  artifacts: ArtifactModes.DEFAULT,
}) as string;
const WEB_SEARCH_RUNTIME = '# `web_search` Runtime Context\nConversation started: 2026-03-09';

interface State {
  artifacts?: boolean;
  visuals?: boolean | string;
  project?: string;
  /** Which project it is. */
  projectId?: string;
  skills?: string;
  guard?: string;
  memory?: string;
  webSearch?: boolean;
  files?: string;
  images?: string;
  queued?: string;
  rag?: string;
  /** Files told whole, or why one could not be read. */
  whole?: RetrievedFile[];
  /** The files the passages were looked for in. */
  ragFiles?: string[];
  /** The files of earlier messages that are still there. */
  earlierFiles?: string[];
}

function buildAgent(state: State): TurnContextAgent {
  const agent: TurnContextAgent = {
    provider: EModelEndpoint.openAI,
    additional_instructions: 'Own guidance.',
    artifacts: state.artifacts ? ArtifactModes.DEFAULT : undefined,
  };
  if (state.project) {
    contributeContext(agent, ContextPartKeys.project, state.project);
  }
  if (state.guard) {
    contributeContext(agent, ContextPartKeys.memoryGuard, state.guard);
  }
  if (state.artifacts) {
    contributeContext(agent, ContextPartKeys.artifacts, ARTIFACTS);
  }
  if (state.visuals) {
    contributeContext(
      agent,
      ContextPartKeys.visuals,
      state.visuals === true ? visualsPrompt : state.visuals,
    );
  }
  if (state.skills) {
    contributeContext(agent, ContextPartKeys.skills, state.skills);
  }
  contributeContext(agent, ContextPartKeys.memory, state.memory);
  agent.dynamicToolContextMap = {
    ...(state.webSearch ? { web_search: WEB_SEARCH_RUNTIME } : {}),
    ...(state.files ? { execute_code: state.files } : {}),
    ...(state.images ? { image_edit_oai: state.images } : {}),
    ...(state.queued ? { queued_code_files: state.queued } : {}),
  };
  return agent;
}

function snapshotOf(state: State): SendSnapshot {
  const projectId = state.project ? (state.projectId ?? 'p1') : undefined;
  return { agent: buildAgent(state), memory: state.memory, projectId };
}

/** What the history pass prepends to each message: one call per visible user message, in order. */
function renderUpdates(plan: TurnPlan, messages: TurnContextMessage[]): Array<string | undefined> {
  return messages.map((message, i) => {
    if (i < plan.segment.visibleFrom || message.isCreatedByUser !== true) {
      return undefined;
    }
    const lines = plan.lines(message, i);
    return lines ? formatContextUpdate(lines) : undefined;
  });
}

interface Row extends TurnContextMessage {
  messageId: string;
  parentMessageId: string | null;
  contextUpdates?: ContextEntry[];
  contextAnchor?: ContextEntry[];
}

/** Stores what the server stores: entries on user messages, anchors on the conversation and on summary carriers. */
class Conversation {
  rows: Row[] = [];
  anchor: ContextEntry[] | null = null;
  private count = 0;

  branch(leafId: string | null): Row[] {
    const byId = new Map(this.rows.map((row) => [row.messageId, row]));
    const chain: Row[] = [];
    for (let id = leafId; id != null; id = byId.get(id)?.parentMessageId ?? null) {
      const row = byId.get(id);
      if (row == null) {
        break;
      }
      chain.unshift(row);
    }
    return chain;
  }

  /** Sends a user message after `parentId` (the last message by default) and stores the turn. */
  send(
    state: State,
    _at: string,
    {
      parentId = this.rows[this.rows.length - 1]?.messageId ?? null,
      reuseId,
      summary,
    }: { parentId?: string | null; reuseId?: string; summary?: boolean } = {},
  ): { plan: TurnPlan & { block: string }; messages: Row[]; texts: Array<string | undefined> } {
    const userId = reuseId ?? `u${++this.count}`;
    const user: Row = { messageId: userId, parentMessageId: parentId, isCreatedByUser: true };
    const messages = [...this.branch(parentId), user];
    const plan = planTurnContext({
      messages,
      conversationAnchor: this.anchor,
      snapshot: snapshotOf(state),
      currentIndex: messages.length - 1,
    });
    const { rag: text, ragFiles: fileIds, whole: files, earlierFiles } = state;
    plan.setRetrievedContext({ text, fileIds, files }, earlierFiles ?? files?.map(({ id }) => id));
    const texts = renderUpdates(plan, messages);
    this.store(plan, user);
    const reply: Row = {
      messageId: `a-${userId}-${this.count}`,
      parentMessageId: userId,
      isCreatedByUser: false,
      content: summary ? [summaryPart()] : [{ type: ContentTypes.TEXT, text: 'Answer' }],
    };
    this.rows.push(reply);
    return { plan, messages, texts };
  }

  private store(plan: TurnPlan, user: Row) {
    this.rows = this.rows.filter((row) => row.messageId !== user.messageId);
    this.rows.push({ ...user, contextUpdates: plan.currentEntries });
    if (plan.anchorTarget?.messageId === null) {
      this.anchor ??= plan.anchor;
    } else if (plan.anchorTarget != null) {
      const carrier = this.rows.find((row) => row.messageId === plan.anchorTarget?.messageId);
      if (carrier != null) {
        carrier.contextAnchor ??= plan.anchor;
      }
    }
  }
}

const summaryPart = (retainedFromMessageId?: string) => ({
  type: ContentTypes.SUMMARY,
  content: [{ type: ContentTypes.TEXT, text: 'Earlier discussion.' }],
  boundary: { messageId: 'm', contentIndex: 0 },
  ...(retainedFromMessageId ? { coverage: { retainedFromMessageId } } : {}),
});

const last = (texts: Array<string | undefined>) => texts[texts.length - 1];
/** The declared-reset profile every anchor records; it renders nothing. */
/** No tool groups are sampled here, so each start is one without them. */
const SEGMENT_KEYS = ['model', 'agent', 'provider_tools', 'tools_unread'].map(
  (name) => `segment:${name}`,
);

describe('planTurnContext', () => {
  const base: State = { project: 'Quote prices in EUR.', memory: 'Likes tea.', webSearch: true };

  it('anchors the first turn to the live state and announces nothing', () => {
    const convo = new Conversation();
    const { plan, texts } = convo.send(base, minutes(0));
    expect(plan.anchorTarget).toEqual({ messageId: null });
    expect(plan.anchor.map(({ key }) => key)).toEqual([
      'project',
      'runtime:web_search',
      'memory',
      ...SEGMENT_KEYS,
    ]);
    expect(plan.block).toBe(
      ['Quote prices in EUR.', WEB_SEARCH_RUNTIME, 'Likes tea.'].join('\n\n'),
    );
    expect(plan.currentEntries).toEqual([]);
    expect(texts).toStrictEqual([undefined]);
    expect(plan.memoryTexts).toEqual(['Likes tea.']);
  });

  it('keeps the anchor, announces a toggle once and replays it byte for byte', () => {
    const convo = new Conversation();
    const first = convo.send(base, minutes(0)).plan;
    const turn2 = convo.send({ ...base, artifacts: true }, minutes(1));
    expect(turn2.plan.anchorTarget).toBeUndefined();
    expect(turn2.plan.block).toBe(first.block);
    expect(turn2.plan.currentEntries).toEqual([{ key: 'artifacts', value: 'default' }]);
    expect(last(turn2.texts)).toBe(
      `<context_update>\nArtifacts instructions:\n${ARTIFACTS}\n</context_update>`,
    );

    const turn3 = convo.send({ ...base, artifacts: true }, minutes(2));
    expect(turn3.plan.currentEntries).toEqual([]);
    expect(turn3.texts[2]).toBe(last(turn2.texts));
    expect(last(turn3.texts)).toBeUndefined();

    const turn4 = convo.send(base, minutes(3));
    expect(last(turn4.texts)).toBe(
      '<context_update>\nArtifacts instructions no longer applies.\n</context_update>',
    );
    expect(turn4.texts.filter(Boolean)).toHaveLength(2);
    expect(turn4.plan.block).toBe(first.block);
  });

  it('announces the instructions for visuals once to a chat that began without them', () => {
    const convo = new Conversation();
    const first = convo.send(base, minutes(0)).plan;
    const turn2 = convo.send({ ...base, visuals: true }, minutes(1));
    expect(turn2.plan.block).toBe(first.block);
    expect(turn2.plan.currentEntries).toEqual([{ key: 'visuals', value: 'on' }]);
    expect(last(turn2.texts)).toBe(
      `<context_update>\nInstructions for visuals:\n${visualsPrompt}\n</context_update>`,
    );
    expect(convo.send({ ...base, visuals: true }, minutes(2)).plan.currentEntries).toEqual([]);

    const fresh = new Conversation().send({ ...base, visuals: true }, minutes(0));
    expect(fresh.plan.block).toContain(visualsPrompt);
  });

  it('announces the instructions for visuals again when their limits change', () => {
    const textFor = (maxHeight: number) =>
      generateVisualsPrompt({
        kinds: true,
        custom: { maxCharacters: 24_000, maxPerAnswer: 2, maxHeight },
      });
    const convo = new Conversation();
    const first = convo.send({ ...base, visuals: textFor(800) }, minutes(0)).plan;
    expect(first.block).toContain('Stay under 800 px high');
    const same = convo.send({ ...base, visuals: textFor(800) }, minutes(1));
    expect(same.plan.currentEntries).toEqual([]);
    const lower = convo.send({ ...base, visuals: textFor(400) }, minutes(2));
    expect(lower.plan.block).toBe(first.block);
    expect(last(lower.texts)).toContain('Stay under 400 px high');
  });

  describe('toggles flipped before sending', () => {
    it('leave no trace when they end where they started', () => {
      const baseline = new Conversation();
      baseline.send(base, minutes(0));
      const untouched = baseline.send(base, minutes(1));

      /** On, off, on, off between the turns: only the state at send time is read. */
      const flapped = new Conversation();
      flapped.send(base, minutes(0));
      const result = flapped.send({ ...base, artifacts: false }, minutes(1));
      expect(result.plan.anchor).toEqual(untouched.plan.anchor);
      expect(result.plan.block).toBe(untouched.plan.block);
      expect(result.texts).toEqual(untouched.texts);
      expect(result.plan.currentEntries).toEqual([]);
    });
  });

  it('follows the parent chain: a branch does not see the changes of another branch', () => {
    const convo = new Conversation();
    convo.send(base, minutes(0));
    const firstReply = convo.rows[1].messageId;
    convo.send({ ...base, artifacts: true }, minutes(1));
    convo.send({ ...base, artifacts: true }, minutes(2));

    const branch = convo.send(base, minutes(3), { parentId: firstReply });
    expect(branch.messages).toHaveLength(3);
    expect(branch.plan.currentEntries).toEqual([]);
    expect(branch.texts.filter(Boolean)).toHaveLength(0);

    const branchOn = convo.send({ ...base, artifacts: true }, minutes(4), { parentId: firstReply });
    expect(branchOn.plan.currentEntries).toEqual([{ key: 'artifacts', value: 'default' }]);
  });

  describe('compaction', () => {
    function compacted() {
      const convo = new Conversation();
      convo.send(base, minutes(0));
      convo.send({ ...base, artifacts: true }, minutes(1));
      convo.send({ ...base, artifacts: true, project: 'P2' }, minutes(2), {
        summary: true,
      });
      return convo;
    }

    it('re-anchors the next turn to the live state, keeping the previous order', () => {
      const convo = compacted();
      const carrier = convo.rows[convo.rows.length - 1].messageId;
      const { plan, texts } = convo.send(
        { ...base, artifacts: true, project: 'P2', skills: 'S', memory: undefined },
        minutes(3),
      );
      expect(plan.anchorTarget).toEqual({ messageId: carrier });
      expect(plan.anchor.filter(({ key }) => !SEGMENT_KEYS.includes(key))).toEqual([
        { key: 'project', value: storeOwned('P2', ['p1']) },
        { key: 'runtime:web_search', value: WEB_SEARCH_RUNTIME },
        { key: 'artifacts', value: 'default' },
        { key: 'skills', value: 'S' },
      ]);
      expect(plan.block).toBe(['P2', WEB_SEARCH_RUNTIME, ARTIFACTS, 'S'].join('\n\n'));
      expect(plan.currentEntries).toEqual([]);
      expect(texts.every((text) => text == null)).toBe(true);
    });

    it('does not re-announce changes from before the boundary and keeps the new anchor', () => {
      const convo = compacted();
      const state = { ...base, artifacts: true, project: 'P2' };
      convo.send(state, minutes(3));
      const next = convo.send({ ...state, project: 'P3' }, minutes(4));
      expect(next.plan.anchorTarget).toBeUndefined();
      expect(next.texts.filter(Boolean)).toEqual([
        '<context_update>\nProject guidance (replaces any earlier version):\nP3\n</context_update>',
      ]);
    });
  });

  describe('memory', () => {
    const formatted = (...entries: string[]) =>
      formatMemoryContext(entries.map((entry, i) => `${i + 1}. ${entry}`).join('\n\n'));
    const entry = (key: string, value: string, date = '2026-03-09') =>
      `[${date}]. ["key": "${key}"]. ["value": "${value}"]`;

    it('announces added entries and stores the diff, not the memory', () => {
      const convo = new Conversation();
      const first = convo.send({ ...base, memory: formatted(entry('pet', 'cat')) }, minutes(0));
      const job = entry('job', 'pilot', '2026-03-10');
      const added = convo.send(
        { ...base, memory: formatted(entry('pet', 'cat'), job) },
        minutes(1),
      );
      expect(added.plan.currentEntries).toEqual([
        { key: 'memory', value: JSON.stringify({ added: [job], changed: [], removed: [] }) },
      ]);
      expect(added.plan.block).toBe(first.plan.block);
      expect(last(added.texts)).toBe(
        `<context_update>\nMemory about the user changed:\nAdded:\n${job}\n</context_update>`,
      );
    });

    it.each([
      ['deleted', []],
      ['changed', [entry('color', 'green', '2026-03-10')]],
    ])('sends nothing of a memory that was %s, from the next turn on', (_label, color) => {
      const blue = entry('color', 'blue');
      const pet = entry('pet', 'cat');
      const text = ({ plan, texts }: ReturnType<Conversation['send']>) =>
        [plan.block, ...texts].join('\n');

      for (const anchored of [true, false]) {
        const convo = new Conversation();
        convo.send({ ...base, memory: formatted(pet, ...(anchored ? [blue] : [])) }, minutes(0));
        const told = convo.send({ ...base, memory: formatted(pet, blue) }, minutes(1));
        expect(text(told)).toContain('blue');

        const memory = formatted(pet, ...color);
        const next = convo.send({ ...base, memory }, minutes(2));
        expect(text(next)).not.toContain('blue');
        expect(text(next)).not.toContain('Removed');
        expect(next.plan.reset).toEqual(['memory']);
        for (const kept of [pet, ...color]) expect(next.plan.block).toContain(kept);

        /** The cache is rewritten once: the turn after it starts with the same prompt. */
        const later = convo.send({ ...base, memory }, minutes(3));
        expect(later.plan.reset).toBeUndefined();
        expect(later.plan.block).toBe(next.plan.block);
        expect(text(later)).not.toContain('blue');
      }
    });

    it('sends nothing of a deleted memory when an answer is made again', () => {
      const convo = new Conversation();
      const pet = entry('pet', 'cat');
      const city = entry('city', 'Oslo');
      convo.send({ ...base, memory: formatted(pet, city) }, minutes(0));
      const agent = { contextParts: { [ContextPartKeys.project]: 'Quote prices in EUR.' } };
      const plan = planTurnContext({
        messages: convo.rows,
        conversationAnchor: convo.anchor,
        regenerates: true,
        snapshot: { agent, memory: formatted(pet), projectId: 'p1' },
      });
      const lines = convo.rows.flatMap((row, i) => plan.lines(row, i) ?? []);
      expect([plan.block, ...lines].join('\n')).not.toContain('Oslo');
      expect(plan.block).toContain(pet);
      /** The next message of the person stores the new start. */
      expect(plan.anchorTarget).toBeUndefined();
      expect(plan.opened).toBe(true);
    });

    it('withholds memory everywhere while it is off, and records nothing', () => {
      const convo = new Conversation();
      convo.send(base, minutes(0));
      const more = `${base.memory}\nLikes coffee.`;
      convo.send({ ...base, memory: more }, minutes(1));
      const off = convo.send({ ...base, memory: undefined }, minutes(2));
      expect(off.plan.block).not.toContain('Likes');
      expect(off.texts.join('')).not.toContain('Likes');
      expect(off.plan.currentEntries).toEqual([]);
      expect(off.plan.memoryTexts).toEqual([]);

      const back = convo.send({ ...base, memory: more }, minutes(3));
      expect(back.plan.currentEntries).toEqual([]);
      expect(back.texts.join('')).toContain('Likes coffee.');
      expect(back.plan.block).toContain('Likes tea.');
    });

    it('keeps multi-line memories stable across subsequent turns without re-emitting diffs', () => {
      const convo = new Conversation();
      const multiline = entry('notes', 'Line one\nLine two');
      const initial = formatted(multiline);
      convo.send({ ...base, memory: initial }, minutes(0));

      const added = formatted(multiline, entry('pet', 'cat', '2026-03-10'));
      const turn2 = convo.send({ ...base, memory: added }, minutes(1));
      expect(turn2.plan.currentEntries).toHaveLength(1);

      const turn3 = convo.send({ ...base, memory: added }, minutes(2));
      expect(turn3.plan.currentEntries).toEqual([]);
      expect(last(turn3.texts)).toBeUndefined();
    });

    const catalog = (...names: string[]) =>
      ['## Available Skills\n', ...names.map((name) => `- ${name}: How to ${name}`)].join('\n');
    const PROJECT = 'Quote prices in EUR.';
    const list = (...names: string[]) =>
      ['- Note: Files:', ...names.map((name) => `\t- ${name}`)].join('\n');

    it.each([
      ['a project', { project: PROJECT }, {}, PROJECT],
      ['another project', { project: PROJECT }, { project: 'Be kind.', projectId: 'p2' }, PROJECT],
      ['a skill', { skills: catalog('bake', 'cook') }, { skills: catalog('cook') }, 'bake'],
      ['all skills', { skills: catalog('bake') }, {}, 'bake'],
      ['a file', { files: list('a.csv', 'b.csv') }, { files: list('b.csv') }, 'a.csv'],
    ])('sends nothing of %s that is gone, told at the start or later', (_, had, has, text) => {
      const { project: _project, ...plain } = base;
      for (const before of [[], [plain]]) {
        const convo = new Conversation();
        [...before, { ...plain, ...had }].forEach((state) => convo.send(state, minutes(0)));
        const gone = convo.send({ ...plain, ...has }, minutes(1));
        const later = convo.send({ ...plain, ...has }, minutes(2));
        for (const turn of [gone, later]) {
          expect([turn.plan.block, ...turn.texts].join('\n')).not.toContain(text);
        }
        expect(later.plan.block).toBe(gone.plan.block);
        expect(later.plan.reset).toBeUndefined();

        /** It comes back: told again, once. */
        const times = (told: string) => told.split(text).length - 1;
        const first = new Conversation().send({ ...plain, ...had }, minutes(0));
        for (const at of [3, 4]) {
          const { plan, texts } = convo.send({ ...plain, ...had }, minutes(at));
          expect(times([plan.block, ...texts].join('\n'))).toBe(times(first.plan.block));
        }
      }
    });

    it('starts over once while code or file search is not there, and not when it is back', () => {
      const convo = new Conversation();
      const has = { ...base, files: list('a.csv') };
      const resets = [has, base, base, has, has, has].map(
        (state, i) => convo.send(state, minutes(i)).plan.reset,
      );
      const once = ['runtime:execute_code'];
      expect(resets).toEqual([undefined, once, undefined, undefined, undefined, undefined]);
    });

    it('tells a change in a note and keeps the start', () => {
      const convo = new Conversation();
      const had = { ...base, skills: catalog('bake'), files: list('a.csv') };
      const first = convo.send(had, minutes(0));
      const has = {
        ...base,
        project: 'Quote prices in USD.',
        skills: `${catalog('bake')} well\n- cook: How to cook`,
        files: list('a.csv', 'b.csv'),
      };
      const changed = convo.send(has, minutes(1));
      expect(changed.plan.reset).toBeUndefined();
      expect(changed.plan.block).toBe(first.plan.block);
      for (const text of ['in USD', 'bake well', 'cook: ', 'b.csv']) {
        expect(last(changed.texts)).toContain(text);
      }
    });

    it('keeps the start when a preview is ready and when other images are sent', () => {
      const convo = new Conversation();
      const images = (...ids: string[]) => ({ ...base, images: list(...ids) });
      const first = convo.send(
        { ...images('i1'), files: list('a.docx (preview not yet generated)') },
        minutes(0),
      );
      const next = convo.send({ ...images('i2'), files: list('a.docx') }, minutes(1));
      expect(next.plan.reset).toBeUndefined();
      expect(next.plan.block).toBe(first.plan.block);
    });

    it('sends nothing that another agent was given when an answer is made again', () => {
      const convo = new Conversation();
      convo.send(base, minutes(0));
      const agent = { ...buildAgent({ webSearch: true }), instructions: 'Another agent.' };
      const plan = planTurnContext({
        messages: convo.rows,
        conversationAnchor: convo.anchor,
        regenerates: true,
        snapshot: { agent },
      });
      expect(plan.block).toBe(WEB_SEARCH_RUNTIME);
      expect(plan.anchorTarget).toBeUndefined();
    });
  });

  it('drops stored entries of sources it no longer has, such as the dates of earlier versions', () => {
    const convo = new Conversation();
    convo.anchor = [
      { key: 'project', value: storeOwned('Quote prices in EUR.', ['p1']) },
      { key: 'date', value: '2026-03-09 (Monday)' },
    ];
    convo.rows.push(
      {
        messageId: 'old',
        parentMessageId: null,
        isCreatedByUser: true,
        contextUpdates: [
          { key: 'date', value: '2026-03-10 (Tuesday)' },
          { key: 'message_time', value: '2026-03-10 09:00:00 +03:00 (Tuesday)' },
        ],
      },
      { messageId: 'old-reply', parentMessageId: 'old', isCreatedByUser: false },
    );
    const { plan, texts } = convo.send({ project: 'Quote prices in EUR.' }, minutes(0));
    expect(plan.anchor).toEqual([convo.anchor[0]]);
    expect(plan.block).toBe('Quote prices in EUR.');
    expect(texts).toStrictEqual([undefined, undefined, undefined]);
  });

  it('shows queued upload files with their own message only', () => {
    const convo = new Conversation();
    convo.send(base, minutes(0));
    const upload = convo.send({ ...base, queued: '- /mnt/data/report.csv' }, minutes(1));
    expect(last(upload.texts)).toBe('<context_update>\n- /mnt/data/report.csv\n</context_update>');
    expect(upload.plan.block).not.toContain('report.csv');
    const next = convo.send(base, minutes(2));
    expect(next.texts[2]).toBe(last(upload.texts));
    expect(last(next.texts)).toBeUndefined();
  });

  describe('retrieved context (RAG)', () => {
    it('binds it to the message it was retrieved for, stores it and replays it', () => {
      const convo = new Conversation();
      convo.send(base, minutes(0));
      const turn2 = convo.send(
        { ...base, rag: 'Passage 7919 from report.pdf\n', ragFiles: ['report'] },
        minutes(1),
      );
      expect(turn2.plan.currentEntries).toEqual([
        { key: 'rag', value: storeOwned('Passage 7919 from report.pdf', ['report']) },
      ]);
      expect(last(turn2.texts)).toBe(
        '<context_update>\nPassage 7919 from report.pdf\n</context_update>',
      );
      expect(turn2.plan.block).not.toContain('Passage');
      expect(turn2.plan.ragTexts).toEqual(['Passage 7919 from report.pdf']);

      const turn3 = convo.send(
        { ...base, rag: 'Passage 104729', ragFiles: ['plan'], earlierFiles: ['report'] },
        minutes(2),
      );
      expect(turn3.texts[2]).toBe(last(turn2.texts));
      expect(last(turn3.texts)).toBe('<context_update>\nPassage 104729\n</context_update>');
      expect(turn3.plan.block).toBe(turn2.plan.block);

      /** The report was deleted, and the search finds nothing in what is left. */
      const turn4 = convo.send({ ...base, earlierFiles: ['plan'] }, minutes(3));
      expect(turn4.texts.join('\n')).not.toContain('Passage 7919');
      expect(turn4.texts[4]).toBe(last(turn3.texts));
      expect(turn4.plan.block).toBe(turn2.plan.block);
    });
  });

  describe('whole files', () => {
    const plan = { id: 'plan', text: 'Text of the plan' };
    const offer = { id: 'offer', text: 'Text of the offer' };
    const down = { id: 'plan', error: new Error('The search is down') };
    const note = (text: string) => `<context_update>\n${text}\n</context_update>`;
    const told = ({ texts }: ReturnType<Conversation['send']>) => texts.filter(Boolean);
    const stored = (convo: Conversation) => convo.rows.flatMap((row) => row.contextUpdates ?? []);

    it('tells each once, and again only what changed', () => {
      const convo = new Conversation();
      const first = convo.send({ ...base, whole: [plan] }, minutes(0));
      expect(told(first)).toEqual([note(plan.text)]);
      expect(told(convo.send({ ...base, whole: [plan] }, minutes(1)))).toEqual(told(first));
      const second = convo.send({ ...base, whole: [plan, offer] }, minutes(2));
      expect(told(second)).toEqual([note(plan.text), note(offer.text)]);

      const changed = { ...plan, text: 'New text of the plan' };
      const third = convo.send({ ...base, whole: [changed, offer] }, minutes(3));
      const replaced = note(`This replaces the earlier text of the same file:\n${changed.text}`);
      expect(told(third)).toEqual([...told(second), replaced]);
      const fourth = convo.send({ ...base, whole: [changed, offer] }, minutes(4));
      expect(told(fourth)).toEqual(told(third));
      expect(fourth.plan.ragTexts).toHaveLength(3);
      expect(fourth.plan.block).toBe(first.plan.block);
      expect(stored(convo)).toEqual([
        { key: 'rag:plan', value: plan.text },
        { key: 'rag:offer', value: offer.text },
        { key: 'rag:plan', value: changed.text },
      ]);
    });

    it.each([
      ['a file that is gone', { whole: [offer] }, [note(offer.text)]],
      ['all of them once File Search is off', { earlierFiles: ['plan', 'offer'] }, []],
    ])('leaves out %s, and keeps the start', (_, state, left) => {
      const convo = new Conversation();
      const whole = [plan, offer];
      const first = convo.send({ ...base, whole: [plan] }, minutes(0));
      const second = convo.send({ ...base, whole }, minutes(1));
      const next = convo.send({ ...base, ...state }, minutes(2));
      expect(told(next)).toEqual(left);
      expect(next.plan.block).toBe(first.plan.block);
      /** Once it is back it is read where it was told first. */
      expect(told(convo.send({ ...base, whole }, minutes(3)))).toEqual(told(second));
    });

    it('keeps what it told of a file that cannot be read now, and raises for one never told', () => {
      const convo = new Conversation();
      const first = convo.send({ ...base, whole: [plan] }, minutes(0));
      const second = convo.send({ ...base, whole: [down] }, minutes(1));
      expect(told(second)).toEqual(told(first));
      expect(told(convo.send({ ...base, whole: [plan] }, minutes(2)))).toEqual(told(first));
      expect(stored(convo)).toHaveLength(1);

      const state = { ...base, whole: [plan, { ...down, id: 'offer' }] };
      expect(() => convo.send(state, minutes(3))).toThrow(down.error);
      /** Nor is a text that was told before its file was lost to the chat there again. */
      expect(() =>
        convo.send({ ...base, whole: [down], earlierFiles: ['offer'] }, minutes(4)),
      ).toThrow(down.error);
    });

    it.each([
      ['as it is now', plan],
      ['as it was told, if it cannot be read', down],
    ])('tells a file again once after a summary, %s', (_, file) => {
      const convo = new Conversation();
      convo.send({ ...base, whole: [plan] }, minutes(0), { summary: true });
      const next = convo.send({ ...base, whole: [file] }, minutes(1));
      expect(told(next)).toEqual([note(plan.text)]);
      expect(last(next.texts)).toBe(note(plan.text));
      expect(told(convo.send({ ...base, whole: [plan] }, minutes(2)))).toEqual(told(next));
    });

    it('tells it again when its message no longer fits, and does not count it twice before', () => {
      const user = (messageId: string) => ({ messageId, isCreatedByUser: true });
      const contextUpdates = [{ key: 'rag:plan', value: plan.text }];
      const messages = [{ ...user('u1'), contextUpdates }, user('u2')];
      const tell = (retainedFrom: number) => {
        const snapshot = snapshotOf(base);
        const planned = planTurnContext({
          messages,
          snapshot,
          currentIndex: 1,
          conversationAnchor: [],
        });
        planned.setRetrievedContext({ files: [plan] }, ['plan']);
        expect(planned.previewLines(messages[1], 1)?.join() ?? '').not.toContain(plan.text);
        planned.setRetainedFrom(retainedFrom);
        planned.lines(messages[0], 0);
        return planned.lines(messages[1], 1)?.join() ?? '';
      };
      expect(tell(0)).not.toContain(plan.text);
      expect(tell(1)).toContain(plan.text);
    });

    it('stays where it was told when the prompt starts over, also without a new message', () => {
      const convo = new Conversation();
      const first = convo.send({ ...base, project: 'Be kind.', whole: [plan] }, minutes(0));
      const messages = convo.branch('u1');
      const again = planTurnContext({
        messages,
        conversationAnchor: convo.anchor,
        snapshot: snapshotOf({ ...base, project: 'Be brief.', projectId: 'p2' }),
        regenerates: true,
      });
      again.setRetrievedContext({ files: [plan] }, ['plan']);
      expect(again.block).toContain('Be brief.');
      expect(renderUpdates(again, messages)).toEqual(first.texts);

      const moved = { project: 'Be brief.', projectId: 'p2', whole: [plan] };
      const next = convo.send({ ...base, ...moved }, minutes(1));
      expect(next.plan.reset).toEqual(['project']);
      expect(told(next)).toEqual(told(first));
    });
  });
});

describe('a stored text with what it comes from', () => {
  const live = new Map([['project', storeOwned('New', ['p1'])]]);
  const read = (value: string) => ({
    text: renderAnchorText('project', value, {}),
    gone: findGone([{ key: 'project', value }], live).has('project'),
  });

  it('is read as it was written', () => {
    expect(read(storeOwned('Old', ['p1']))).toEqual({ text: 'Old', gone: false });
    expect(read(storeOwned('Old', ['p2']))).toEqual({ text: 'Old', gone: true });
    expect(read(storeOwned('Old'))).toEqual({ text: 'Old', gone: true });
  });

  it.each([
    '{"policy":"Be kind."}',
    '{"owners":null,"text":"Be kind."}',
    '{"owners":[1],"text":"Be kind."}',
    '{"owners":["p1"],"text":1}',
    '{"owners":["p1"]}',
    '{"owners":["p1"],"text":"Be kind.","policy":"x"}',
    '["Be kind."]',
    '42',
    'null',
    '"Be kind."',
  ])('is the text itself where an earlier version stored %s', (value) => {
    expect(read(value)).toEqual({ text: value, gone: true });
  });
});

describe('applyTurnContext', () => {
  function initialized(): TurnContextAgent {
    const agent = buildAgent({
      project: 'Project',
      artifacts: true,
      memory: 'Memory',
      webSearch: true,
      queued: 'queued.csv',
    });
    agent.instructions = 'Base.';
    agent.toolContextMap = { web_search: 'Search instructions.' };
    contributeContext(agent, ContextPartKeys.agentFiles, 'Agent files.');
    contributeContext(agent, ContextPartKeys.rag, 'Retrieved passage.');
    return agent;
  }

  it('renders the system prompt from the anchor block, without any per-turn part', () => {
    const agent = initialized();
    applyTurnContext(agent, { block: 'Anchored block.' });
    expect(agent.additional_instructions).toBe('Own guidance.\n\nAgent files.\n\nAnchored block.');
    expect(assembleSystemPrompt(agent)).toEqual({
      instructions: 'Search instructions.\nBase.',
      conversation_instructions: '',
      additional_instructions: 'Own guidance.\n\nAgent files.\n\nAnchored block.',
    });
  });

  it('leaves nothing for the SDK to move when the provider moves the dynamic part', () => {
    const agent = initialized();
    applyTurnContext(agent, { block: 'Anchored block.' });
    expect(assembleSystemPrompt(agent, { conversationBlock: true })).toEqual({
      instructions: 'Search instructions.\nBase.',
      conversation_instructions: 'Own guidance.\n\nAgent files.\n\nAnchored block.',
      additional_instructions: '',
    });
  });
});
