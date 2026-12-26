import { useEffect, useRef } from 'react';

type TCustomAudioResult = { audioRef: React.MutableRefObject<HTMLAudioElement | null> };

/** How far from the end of what it holds an element may stop and still have played it all. */
const END_SLACK_SECONDS = 0.25;

/**
 * Whether the element played everything it was given. A stream whose length is unknown can stop at
 * the end of its data without an `ended` event, while a stall stops anywhere.
 */
const playedOut = (audio: HTMLAudioElement) =>
  audio.ended ||
  (audio.buffered.length > 0 &&
    audio.currentTime >= audio.buffered.end(audio.buffered.length - 1) - END_SLACK_SECONDS);

export default function useCustomAudioRef({
  setIsPlaying,
  onPlayedOut,
}: {
  setIsPlaying: (isPlaying: boolean) => void;
  /** Playback reached the end of the audio the element holds, instead of being paused before it. */
  onPlayedOut?: () => void;
}): TCustomAudioResult {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /* Not a dependency below: that effect's cleanup revokes the audio being played. */
  const onPlayedOutRef = useRef(onPlayedOut);
  onPlayedOutRef.current = onPlayedOut;
  useEffect(() => {
    let lastTimeUpdate: number | null = null;
    let sameTimeUpdateCount = 0;

    const handleEnded = () => {
      lastTimeUpdate = null;
      sameTimeUpdateCount = 0;
      setIsPlaying(false);
      console.log('global audio ended');
      if (audioRef.current) {
        URL.revokeObjectURL(audioRef.current.src);
        if (playedOut(audioRef.current)) {
          onPlayedOutRef.current?.();
        }
      }
    };

    const handleStart = () => {
      lastTimeUpdate = null;
      sameTimeUpdateCount = 0;
      setIsPlaying(true);
      console.log('global audio started');
    };

    const handlePause = () => {
      console.log('global audio paused');
    };

    const handleTimeUpdate = () => {
      if (!audioRef.current || audioRef.current.paused || audioRef.current.currentTime === 0) {
        return;
      }
      const currentTime = audioRef.current.currentTime;

      if (currentTime === lastTimeUpdate) {
        sameTimeUpdateCount += 1;
      } else {
        sameTimeUpdateCount = 0;
      }

      lastTimeUpdate = currentTime;

      if (sameTimeUpdateCount >= 1) {
        console.log('Detected end of audio based on time update');
        audioRef.current.pause();
        handleEnded();
      }
    };

    const audioElement = audioRef.current;

    if (audioRef.current) {
      audioRef.current.addEventListener('ended', handleEnded);
      audioRef.current.addEventListener('play', handleStart);
      audioRef.current.addEventListener('pause', handlePause);
      audioRef.current.addEventListener('timeupdate', handleTimeUpdate);
    }

    return () => {
      if (audioElement) {
        audioElement.removeEventListener('ended', handleEnded);
        audioElement.removeEventListener('play', handleStart);
        audioElement.removeEventListener('pause', handlePause);
        audioElement.removeEventListener('timeupdate', handleTimeUpdate);
        URL.revokeObjectURL(audioElement.src);
      }
    };
  }, [setIsPlaying]);

  return { audioRef };
}
