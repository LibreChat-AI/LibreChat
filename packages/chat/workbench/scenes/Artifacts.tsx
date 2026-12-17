import { useMemo, useState } from 'react';
import { ContentTypes, lockArtifactResult } from 'librechat-data-provider';
import { ContentParts } from '@librechat/chat/components';
import { MessagePartsHostProvider, useMessagePartsHost } from '@librechat/chat/react';
import type { ExhibitPanel } from '@librechat/chat/react';
import type { StoredContentPart } from 'librechat-data-provider';
import { text, tool } from '../replay/parts';

const title = 'Garden shop report';
const page = [
  '<!doctype html>',
  '<link rel="stylesheet" href="style.css">',
  '<h1>Garden shop, first half</h1>',
  '<p>Visits rose in every month but one.</p>',
].join('\n');

const create = {
  title,
  kind: 'html',
  files: [
    { path: 'index.html', content: page },
    { path: 'style.css', content: 'h1 { font-size: 2rem }' },
  ],
};
const update = {
  artifact_id: 'artifact_garden',
  base_version: 1,
  edits: [{ path: 'index.html', old_text: 'Visits rose', new_text: 'Orders rose' }],
};

const saved = (version: number, id = 'garden', named = title, kind = 'html', problems?: number) =>
  JSON.stringify({ artifact_id: `artifact_${id}`, version, kind, title: named, problems });
const refused = (code: string) => JSON.stringify({ saved: false, error: { code } });

const call = (
  id: string,
  name: 'create_artifact' | 'update_artifact' | 'read_artifact',
  output: string,
  status?: 'failed' | 'cancelled',
) => tool({ id, name, args: name === 'create_artifact' ? create : update, output, status });

/** A call whose arguments are still arriving, cut inside the first file. */
const partial = JSON.stringify(create);
const arriving: StoredContentPart = {
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id: 'artifact-live',
    name: 'create_artifact',
    args: partial.slice(0, partial.indexOf('Visits')),
    output: '',
    progress: 0.1,
    type: 'tool_call',
  },
};

/** The whole call has arrived, and it has not answered. */
const waiting: StoredContentPart = {
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id: 'artifact-waits',
    name: 'create_artifact',
    args: partial,
    output: '',
    progress: 0.1,
    type: 'tool_call',
  },
};

type State = { parts: StoredContentPart[]; isLive?: boolean; isShared?: boolean };

const states: Record<string, State> = {
  creating: { parts: [arriving], isLive: true },
  created: { parts: [call('artifact-created', 'create_artifact', saved(1))] },
  checking: {
    parts: [waiting],
    isLive: true,
  },
  'with problems': {
    parts: [call('artifact-faulty', 'create_artifact', saved(1, 'garden', title, 'html', 2))],
  },
  'several calls': {
    parts: [
      call('artifact-first', 'create_artifact', saved(1)),
      call('artifact-read', 'read_artifact', saved(1)),
      call('artifact-second', 'update_artifact', saved(2)),
      call('artifact-notes', 'create_artifact', saved(1, 'notes', 'Meeting notes', 'document')),
      text('The report now compares orders, and the notes are in an artifact of their own.'),
    ],
  },
  'not saved': {
    parts: [call('artifact-conflict', 'update_artifact', refused('version_conflict'))],
  },
  failed: {
    parts: [call('artifact-failed', 'update_artifact', 'Error: the tool did not answer', 'failed')],
  },
  stopped: { parts: [call('artifact-stopped', 'create_artifact', '', 'cancelled')] },
  'stopped after it was saved': {
    parts: [call('artifact-late', 'create_artifact', '', 'cancelled')],
  },
  'on a share link': {
    parts: [
      call(
        'artifact-shared',
        'create_artifact',
        lockArtifactResult(saved(1, 'plan', 'Launch plan', 'diagram')),
      ),
    ],
    isShared: true,
  },
};

const early = { artifactId: 'artifact_garden', version: 1, kind: 'html', title } as const;
/** What these calls have saved, although they have not answered. */
const unanswered = { 'artifact-waits': early, 'artifact-late': early };

/** The rows of the artifact tools, with a panel that only remembers what it was asked to show. */
export function Artifacts() {
  const host = useMessagePartsHost();
  const [current, setCurrent] = useState<ExhibitPanel['current']>(null);
  const [open, shared] = useMemo(() => {
    const panel: ExhibitPanel = {
      current,
      saved: unanswered,
      open: setCurrent,
      close: () => setCurrent(null),
      offer: () => undefined,
    };
    return [
      { ...host, useExhibitPanel: () => panel },
      { ...host, useExhibitPanel: () => null },
    ];
  }, [host, current]);
  return Object.entries(states).map(([state, { parts, isLive = false, isShared }]) => (
    <section key={state} aria-label={state} style={{ marginBottom: 16 }}>
      <h3 className="text-text-secondary text-xs">{state}</h3>
      <MessagePartsHostProvider host={isShared ? shared : open}>
        <ContentParts
          messageId={`artifacts-${state}`}
          content={parts}
          isCreatedByUser={false}
          showThinking={false}
          isSubmitting={isLive}
          isLast={isLive}
          isLatestMessage={isLive}
        />
      </MessagePartsHostProvider>
    </section>
  ));
}
