import { useEffect, useRef, useState } from 'react';
import { Button, Spinner } from '@librechat/client';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Flag, Mic, Square, Trash2, Upload } from 'lucide-react';
import type { TClipWizardConfigResponse, TClipWizardErrorCode } from 'librechat-data-provider';
import {
  clipWizardCheckedAtom,
  clipWizardOwnVoiceAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';
import { useVoiceUploadClipWizardMutation } from '~/data-provider';
import { clipWizardErrorCode } from './errors';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

const RECORDER_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

const toBase64 = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const canRecord = (): boolean =>
  typeof MediaRecorder !== 'undefined' && navigator.mediaDevices?.getUserMedia != null;

/**
 * The user's own narration: upload an audio file or record in the browser, hear it, and use it in
 * place of a synthetic voice. The server reads the real type and length from the bytes.
 */
export default function OwnVoice({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const { maxUploadMb, maxSeconds } = config.ownVoice;
  const [ownVoice, setOwnVoice] = useAtom(clipWizardOwnVoiceAtom);
  const setChecked = useSetAtom(clipWizardCheckedAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const sceneCount = storyboard?.scenes.length ?? 0;
  const audio = useRef<HTMLAudioElement>(null);
  const upload = useVoiceUploadClipWizardMutation();
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const [recording, setRecording] = useState(false);
  const [micDenied, setMicDenied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (recorder.current?.state === 'recording') {
        recorder.current.stop();
      }
    },
    [],
  );
  useEffect(
    () => () => {
      if (preview) {
        URL.revokeObjectURL(preview);
      }
    },
    [preview],
  );

  const send = async (blob: Blob) => {
    setError(null);
    setTooBig(false);
    if (blob.size > maxUploadMb * 1024 * 1024) {
      setTooBig(true);
      return;
    }
    const base64 = await toBase64(blob).catch(() => '');
    if (base64.length < 16) {
      setError('invalid_audio');
      return;
    }
    upload.mutate(
      { base64 },
      {
        onSuccess: (result) => {
          setPreview(URL.createObjectURL(blob));
          setChecked(null);
          setOwnVoice({ fileId: result.fileId, durationSec: result.durationSec });
        },
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  const stop = () => {
    clearTimeout(timer.current);
    if (recorder.current?.state === 'recording') {
      recorder.current.stop();
    }
    setRecording(false);
  };

  const start = async () => {
    setError(null);
    setMicDenied(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = RECORDER_TYPES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
      const chunks: Blob[] = [];
      const active = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      active.ondataavailable = (event) => chunks.push(event.data);
      active.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        void send(new Blob(chunks, { type: active.mimeType }));
      };
      recorder.current = active;
      active.start();
      setRecording(true);
      timer.current = setTimeout(stop, maxSeconds * 1000);
    } catch {
      setMicDenied(true);
    }
  };

  const clear = () => {
    setPreview(null);
    setOwnVoice(null);
    setChecked(null);
  };

  const markers = ownVoice?.markers ?? [];
  const setMarkers = (next: number[]) => {
    setChecked(null);
    setOwnVoice((current) => (current ? { ...current, markers: next } : current));
  };
  /** Tap while the audio plays: the current second is where the next scene starts */
  const mark = () => {
    const at = Math.round((audio.current?.currentTime ?? 0) * 10) / 10;
    if (at > 0 && !markers.includes(at)) {
      setMarkers([...markers, at].sort((a, b) => a - b));
    }
  };

  return (
    <div
      className="border-border-light flex flex-col gap-2 rounded-lg border px-3 py-2"
      data-testid="clipwizard-ownvoice"
    >
      <span className="text-sm font-medium">{localize('com_clipwizard_own_title')}</span>
      <p className="text-text-secondary text-xs">
        {localize('com_clipwizard_own_hint', { 0: maxSeconds, 1: maxUploadMb })}
      </p>
      <div className="flex flex-wrap gap-2">
        <input
          ref={input}
          type="file"
          accept="audio/*"
          className="hidden"
          data-testid="clipwizard-ownvoice-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) {
              void send(file);
            }
          }}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={upload.isLoading || recording}
          onClick={() => input.current?.click()}
        >
          <Upload className="size-4" aria-hidden="true" />
          {localize('com_clipwizard_own_upload')}
        </Button>
        {canRecord() ? (
          recording ? (
            <Button
              size="sm"
              variant="outline"
              data-testid="clipwizard-ownvoice-stop"
              onClick={stop}
            >
              <Square className="size-4" aria-hidden="true" />
              {localize('com_clipwizard_own_stop')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={upload.isLoading}
              data-testid="clipwizard-ownvoice-record"
              onClick={() => void start()}
            >
              <Mic className="size-4" aria-hidden="true" />
              {localize('com_clipwizard_own_record')}
            </Button>
          )
        ) : null}
        {upload.isLoading ? <Spinner className="size-4" /> : null}
      </div>
      {recording ? (
        <p role="status" className="text-xs">
          {localize('com_clipwizard_own_recording')}
        </p>
      ) : null}
      {ownVoice ? (
        <div className="flex flex-col gap-2" data-testid="clipwizard-ownvoice-ready">
          {preview ? (
            <audio
              ref={audio}
              controls
              src={preview}
              aria-label={localize('com_clipwizard_own_preview')}
            />
          ) : null}
          <p className="text-text-secondary text-xs">
            {localize('com_clipwizard_own_ready', { 0: ownVoice.durationSec })}
          </p>
          <p className="text-text-secondary text-xs">
            {localize(
              markers.length > 0 ? 'com_clipwizard_own_markers_set' : 'com_clipwizard_own_approx',
            )}
          </p>
          {preview ? (
            <div className="flex flex-col gap-1" data-testid="clipwizard-ownvoice-markers">
              <p className="text-text-secondary text-xs">
                {localize('com_clipwizard_own_markers_hint')}
              </p>
              {sceneCount > 1 ? (
                <p className="text-xs" data-testid="clipwizard-ownvoice-markers-count">
                  {localize('com_clipwizard_own_markers_count', {
                    0: markers.length,
                    1: sceneCount - 1,
                  })}
                </p>
              ) : null}
              {markers.length > 0 ? (
                <p className="text-xs" dir="ltr">
                  {markers.map((marker) => `${marker}s`).join('  ')}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="clipwizard-ownvoice-mark"
                  onClick={mark}
                >
                  <Flag className="size-4" aria-hidden="true" />
                  {localize('com_clipwizard_own_mark')}
                </Button>
                {markers.length > 0 ? (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="clipwizard-ownvoice-markers-clear"
                    onClick={() => setMarkers([])}
                  >
                    {localize('com_clipwizard_own_markers_clear')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
          <div>
            <Button
              size="sm"
              variant="outline"
              data-testid="clipwizard-ownvoice-remove"
              onClick={clear}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {localize('com_clipwizard_own_remove')}
            </Button>
          </div>
        </div>
      ) : null}
      {tooBig ? (
        <p role="alert" className="text-text-destructive text-xs">
          {localize('com_clipwizard_own_too_big', { 0: maxUploadMb })}
        </p>
      ) : null}
      {micDenied ? (
        <p role="alert" className="text-text-destructive text-xs">
          {localize('com_clipwizard_own_mic_denied')}
        </p>
      ) : null}
      {error ? <Notice code={error} /> : null}
    </div>
  );
}
