import { useMemo, useRef, useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Code, Lock, Play, Trash2 } from 'lucide-react';
import {
  Radio,
  Button,
  Spinner,
  EmptyState,
  AlertDialog,
  useMediaQuery,
  useToastContext,
  AlertDialogTitle,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import type { PublishedArtifactDetail } from 'librechat-data-provider';
import type { SandpackPreviewRef } from '@codesandbox/sandpack-react';
import type { ProcessedMermaidSvg } from '~/utils/diagram/export';
import type { Artifact } from '~/common';
import { usePublishedArtifact, useUnpublishArtifact } from '~/data-provider';
import DownloadArtifact from '~/components/Artifacts/DownloadArtifact';
import MermaidExport from '~/components/Artifacts/Mermaid/Export';
import { ArtifactsProvider, EditorProvider } from '~/Providers';
import ArtifactTabs from '~/components/Artifacts/ArtifactTabs';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { MERMAID_ARTIFACT_TYPE } from '~/common/artifacts';
import { useDocumentTitle, useLocalize } from '~/hooks';
import { TYPE_LABELS } from './labels';

/** The view renders outside a chat: nothing streams and there is no pane to undock. */
const VIEW_CONTEXT = {
  isSubmitting: false,
  latestMessageId: null,
  latestMessageText: '',
  conversationId: null,
  canUndock: false,
};

/** An item in the shape the panel renders. It has no message `index`, so the editor stays
 *  read-only. */
function toArtifact(item: PublishedArtifactDetail): Artifact {
  return {
    id: `library-${item.id}`,
    identifier: item.identifier,
    type: item.type,
    title: item.title,
    content: item.content,
    lastUpdateTime: new Date(item.updatedAt).getTime() || 0,
  };
}

/** `/artifacts/:artifactId`: one item, read-only, in the artifact panel's renderer. */
export default function Item() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { artifactId } = useParams();
  const { showToast } = useToastContext();
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const query = usePublishedArtifact(artifactId);
  const item = query.data;
  const artifact = useMemo(() => (item ? toArtifact(item) : null), [item]);
  const previewRef = useRef<SandpackPreviewRef>();
  const [tab, setTab] = useState('preview');
  const [confirming, setConfirming] = useState(false);
  const [mermaidExport, setMermaidExport] = useState<ProcessedMermaidSvg | null>(null);
  const unpublish = useUnpublishArtifact();
  useDocumentTitle(item?.title ?? localize('com_ui_library'));

  if (query.isLoading) {
    return (
      <div className="flex h-full w-full items-center justify-center" role="status">
        <Spinner className="size-6" aria-hidden="true" />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  if (!item || !artifact) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-4">
        <EmptyState icon={Lock} description={localize('com_ui_library_not_found')} />
        <Button variant="outline" onClick={() => navigate('/artifacts')}>
          {localize('com_ui_library_back')}
        </Button>
      </div>
    );
  }

  const confirmUnpublish = () => {
    if (unpublish.isLoading) {
      return;
    }
    unpublish.mutate(item.id, {
      onSuccess: () => {
        showToast({ status: 'success', message: localize('com_ui_library_unpublished') });
        setConfirming(false);
        navigate('/artifacts', { replace: true });
      },
      onError: () => showToast({ status: 'error', message: localize('com_ui_error') }),
    });
  };

  const published = new Date(item.createdAt).toLocaleDateString(undefined, {
    dateStyle: 'medium',
  });
  const meta = [localize(TYPE_LABELS[item.type]), item.authorName, published].filter(Boolean);

  return (
    <div className="bg-presentation flex h-full w-full flex-col overflow-hidden">
      <header className="border-border-light flex flex-shrink-0 flex-col gap-3 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          {isSmallScreen && <OpenSidebar />}
          <Link
            to="/artifacts"
            className="text-text-secondary hover:text-text-primary flex items-center gap-1 text-sm"
          >
            <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
            {localize('com_ui_library_back')}
          </Link>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-text-primary text-xl font-bold">{item.title}</h1>
            <p className="text-text-secondary text-sm">{meta.join(' · ')}</p>
            {item.description && (
              <p className="text-text-primary mt-1 text-sm whitespace-pre-line">
                {item.description}
              </p>
            )}
            {item.source && (
              <Link
                to={`/c/${encodeURIComponent(item.source.conversationId)}`}
                className="text-text-secondary hover:text-text-primary text-sm underline"
              >
                {localize('com_ui_library_source_chat')}
              </Link>
            )}
          </div>
          {item.canUnpublish && (
            <Button
              variant="outline"
              onClick={() => setConfirming(true)}
              data-testid="library-unpublish"
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {localize('com_ui_library_unpublish')}
            </Button>
          )}
        </div>
      </header>

      <ArtifactsProvider value={VIEW_CONTEXT}>
        <EditorProvider>
          <Tabs.Root value={tab} onValueChange={setTab} asChild>
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="border-border-light bg-surface-primary-alt flex flex-shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
                <Radio
                  options={[
                    {
                      value: 'code',
                      label: localize('com_ui_code'),
                      icon: <Code className="size-4" aria-hidden="true" />,
                    },
                    {
                      value: 'preview',
                      label: localize('com_ui_preview'),
                      icon: <Play className="size-4" aria-hidden="true" />,
                    },
                  ]}
                  value={tab}
                  onChange={setTab}
                />
                {item.type === MERMAID_ARTIFACT_TYPE ? (
                  <MermaidExport artifact={artifact} exportData={mermaidExport} />
                ) : (
                  <DownloadArtifact artifact={artifact} />
                )}
              </div>
              <div className="bg-surface-primary relative min-h-0 flex-1">
                <div className="absolute inset-0 flex flex-col">
                  <ArtifactTabs
                    artifact={artifact}
                    previewRef={previewRef as React.MutableRefObject<SandpackPreviewRef>}
                    isSharedConvo
                    onMermaidExportReady={setMermaidExport}
                  />
                </div>
              </div>
            </div>
          </Tabs.Root>
        </EditorProvider>
      </ArtifactsProvider>

      <AlertDialog
        open={confirming}
        onOpenChange={(next) => !unpublish.isLoading && setConfirming(next)}
      >
        <AlertDialogContent className="w-11/12 max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_library_unpublish')}</AlertDialogTitle>
            <AlertDialogDescription>
              {localize('com_ui_library_unpublish_confirm', { 0: item.title })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button type="button" variant="outline" disabled={unpublish.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                type="button"
                variant="destructive"
                disabled={unpublish.isLoading}
                aria-busy={unpublish.isLoading}
                onClick={(event) => {
                  event.preventDefault();
                  confirmUnpublish();
                }}
              >
                {unpublish.isLoading && <Spinner className="size-4" aria-hidden="true" />}
                {localize('com_ui_library_unpublish')}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
