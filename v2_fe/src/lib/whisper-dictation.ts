/// #739 (offline dictation): push-to-talk Whisper dictation.
///
/// The offline successor to `speech.ts`'s browser SpeechRecognition (which
/// streams audio to the browser vendor's service). Here the recording is
/// decoded locally, transcribed by whisper-base in a Web Worker
/// (`workers/whisper-worker.ts`), cleaned up (`transcribe-cleanup.ts`), and
/// only the TEXT is inserted at the caret — same handle contract as
/// `startDictation`, so the composer swaps engines by availability.
///
/// First use downloads the model (~one-time, progress via `onStatus`);
/// after that everything works offline. Recording is push-to-talk: press
/// once to start, again to transcribe the whole utterance.

import { mixToMono, resampleTo16k } from "./audio"
import { cleanupTranscript } from "./transcribe-cleanup"

export function whisperDictationSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined" &&
    typeof Worker !== "undefined"
  )
}

export interface WhisperDictationHandle {
  stop: () => void
}

interface WorkerReply {
  type: string
  id: number
  text?: string
  message?: string
  progress?: number
  status?: string
}

let workerReady: Promise<Worker> | null = null
let nextId = 1
const pending = new Map<number, { resolve: (r: WorkerReply) => void; reject: (e: Error) => void }>()
let progressSink: ((msg: string) => void) | null = null

function ensureWorker(): Promise<Worker> {
  if (workerReady) return workerReady
  workerReady = (async () => {
    const w = new Worker(new URL("../workers/whisper-worker.ts", import.meta.url), { type: "module" })
    w.onmessage = (event: MessageEvent<WorkerReply>) => {
      const reply = event.data
      if (reply.type === "progress") {
        if (typeof reply.progress === "number") {
          progressSink?.(`Downloading the offline speech model… ${Math.round(reply.progress)}% (once only)`)
        }
        return
      }
      const entry = pending.get(reply.id)
      if (!entry) return
      pending.delete(reply.id)
      if (reply.type === "error") entry.reject(new Error(reply.message ?? "Speech model failed."))
      else entry.resolve(reply)
    }
    w.onerror = () => {
      for (const [, entry] of pending) entry.reject(new Error("The speech worker failed to start."))
      pending.clear()
      workerReady = null
    }
    await rpc(w, { type: "load" })
    return w
  })().catch((err) => {
    workerReady = null
    throw err
  })
  return workerReady
}

function rpc(w: Worker, msg: { type: string; audio?: Float32Array; language?: string }): Promise<WorkerReply> {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    if (msg.audio) w.postMessage({ ...msg, id, audio: msg.audio }, [msg.audio.buffer])
    else w.postMessage({ ...msg, id })
  })
}

export function startWhisperDictation(opts: {
  onFinalText: (text: string) => void
  onError?: (message: string) => void
  onEnd?: () => void
  onStatus?: (message: string) => void
  lang?: string
}): WhisperDictationHandle | null {
  if (!whisperDictationSupported()) return null

  let recorder: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let stopping = false
  let ended = false
  const chunks: Blob[] = []

  const endOnce = () => {
    if (ended) return
    ended = true
    opts.onEnd?.()
  }
  const fail = (message: string) => {
    stream?.getTracks().forEach((t) => t.stop())
    opts.onError?.(message)
    endOnce()
  }

  const finish = async () => {
    try {
      const type = recorder?.mimeType || "audio/webm"
      const blob = new Blob(chunks, { type })
      const bytes = await blob.arrayBuffer()
      const ctx = new AudioContext()
      let decoded: AudioBuffer
      try {
        decoded = await ctx.decodeAudioData(bytes)
      } finally {
        void ctx.close()
      }
      const channels: Float32Array[] = []
      for (let i = 0; i < decoded.numberOfChannels; i++) channels.push(decoded.getChannelData(i))
      const samples = resampleTo16k(mixToMono(channels), decoded.sampleRate)
      if (samples.length === 0) {
        endOnce()
        return
      }
      opts.onStatus?.("Transcribing…")
      progressSink = (msg) => opts.onStatus?.(msg)
      try {
        const w = await ensureWorker()
        const lang = (opts.lang || (typeof navigator !== "undefined" ? navigator.language : "")).split("-")[0]
        const reply = await rpc(w, {
          type: "transcribe",
          audio: samples,
          ...(lang ? { language: lang } : {}),
        })
        const text = cleanupTranscript(reply.text ?? "")
        if (text) opts.onFinalText(`${text} `)
      } finally {
        progressSink = null
      }
      endOnce()
    } catch {
      fail("Dictation failed while transcribing. Try again — the model may still be downloading.")
    }
  }

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      const name = err instanceof DOMException ? err.name : ""
      fail(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone access was denied. Allow it in the browser site settings to dictate."
          : "No microphone was found.",
      )
      return
    }
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data)
    }
    recorder.onstop = () => {
      stream?.getTracks().forEach((t) => t.stop())
      void finish()
    }
    recorder.start()
    if (stopping) recorder.stop()
  })()

  return {
    stop: () => {
      if (stopping) return
      stopping = true
      try {
        recorder?.stop()
      } catch {
        /* already stopped */
      }
      if (!recorder) endOnce()
    },
  }
}
