/// #739: browser speech recognition for dictation — the FALLBACK engine.
///
/// The primary engine is offline Whisper (`whisper-dictation.ts`); this
/// Web Speech API path remains only for browsers without Worker /
/// MediaRecorder. Note what that means for privacy: the browser's own
/// speech service handles the audio (in Chrome, Google's) — it never
/// touches our server, but it does leave the device. Where neither engine
/// exists (insecure contexts) dictation simply reports unsupported and
/// the UI hides the mic.
///
/// Everything here is framework-free and injectable: the recognizer
/// constructor is resolved at call time, final transcripts are extracted
/// by a pure function, and tests drive a fake constructor.

type AltLike = { transcript: string };
type ResultLike = { isFinal?: boolean; [index: number]: AltLike | undefined };

interface RecognizerLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ResultLike> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type RecognizerCtor = new () => RecognizerLike;

function ctorOf(): RecognizerCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognizerCtor; webkitSpeechRecognition?: RecognizerCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function speechRecognitionSupported(): boolean {
  return ctorOf() != null;
}

/**
 * The final transcripts in `results` from `fromIndex` onward, joined.
 * Interim (non-final) results are skipped — the caller advances its index
 * past finals it has already emitted, so nothing is inserted twice.
 */
export function finalTranscript(results: ArrayLike<ResultLike>, fromIndex = 0): string {
  const parts: string[] = [];
  for (let i = Math.max(0, fromIndex); i < results.length; i++) {
    const result = results[i];
    if (!result?.isFinal) continue;
    const text = result[0]?.transcript?.trim();
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

export interface DictationHandle {
  stop: () => void;
}

/**
 * Start dictating. `onFinalText` fires per final segment (already trimmed,
 * trailing space added by the caller convention here). Returns null when
 * speech recognition is unavailable. `onEnd` fires when recognition stops
 * for any reason (silence timeout included — browsers end sessions).
 */
export function startDictation(opts: {
  onFinalText: (text: string) => void;
  onError?: (message: string) => void;
  onEnd?: () => void;
  lang?: string;
}): DictationHandle | null {
  const Ctor = ctorOf();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = opts.lang || (typeof navigator !== "undefined" ? navigator.language : "en-US");
  let lastIndex = 0;
  rec.onresult = (event) => {
    const from = typeof event.resultIndex === "number" ? event.resultIndex : lastIndex;
    lastIndex = from;
    const text = finalTranscript(event.results, from);
    if (text.trim()) opts.onFinalText(`${text.trim()} `);
  };
  rec.onerror = (event) => {
    const code = event.error ?? "unknown";
    opts.onError?.(
      code === "not-allowed" || code === "service-not-allowed"
        ? "Microphone access was denied. Allow it in the browser site settings to dictate."
        : code === "audio-capture"
          ? "No microphone was found."
          : "Dictation stopped with an error. Try again.",
    );
  };
  rec.onend = () => opts.onEnd?.();
  try {
    rec.start();
  } catch {
    opts.onError?.("Dictation could not start. Try again.");
    return null;
  }
  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    },
  };
}
