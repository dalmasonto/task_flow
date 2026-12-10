/// #739 (offline dictation): Whisper in a Web Worker via Transformers.js.
///
/// The model (onnx-community/whisper-base, q8) and the ONNX runtime download
/// ONCE on first use and then live in the browser cache — after that,
/// transcription runs fully offline and audio never leaves the device.
/// Protocol (postMessage):
///   in:  {type:"load", id} | {type:"transcribe", id, audio:Float32Array, language?}
///   out: {type:"progress", id, status?, progress?} | {type:"ready", id}
///      | {type:"result", id, text} | {type:"error", id, message}
/// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference lib="webworker" />
import { env, pipeline } from "@huggingface/transformers"

import { createDownloadProgress, type FileProgress } from "../lib/download-progress"

env.allowLocalModels = false

const MODEL = "onnx-community/whisper-base"

type ProgressInfo = FileProgress
type TranscribeFn = (
  audio: Float32Array,
  options: Record<string, unknown>,
) => Promise<{ text?: string }>

let transcriber: TranscribeFn | null = null
let loading: Promise<TranscribeFn> | null = null

function load(onProgress: (p: ProgressInfo) => void): Promise<TranscribeFn> {
  if (transcriber) return Promise.resolve(transcriber)
  loading ??= pipeline("automatic-speech-recognition", MODEL, {
    dtype: "q8",
    progress_callback: onProgress,
  }).then((pipe) => {
    transcriber = pipe as unknown as TranscribeFn
    return transcriber
  })
  return loading
}

interface WorkerMessage {
  type: "load" | "transcribe"
  id: number
  audio?: Float32Array
  language?: string
}

self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  const { type, id, audio, language } = event.data
  const post = (msg: Record<string, unknown>) => self.postMessage(msg)
  try {
    // One overall, monotonic percentage across every file the model needs
    // (per-file progress made the number jump around).
    const overall = createDownloadProgress()
    const onProgress = (p: ProgressInfo) => {
      const percent = overall.update(p)
      if (percent != null) post({ type: "progress", id, status: p.status, progress: percent })
    }
    const pipe = await load(onProgress)
    if (type === "load") {
      post({ type: "ready", id })
      return
    }
    if (!audio || audio.length === 0) {
      post({ type: "result", id, text: "" })
      return
    }
    const out = await pipe(audio, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: false,
      ...(language ? { language, task: "transcribe" } : {}),
    })
    post({ type: "result", id, text: out?.text ?? "" })
  } catch (err) {
    post({
      type: "error",
      id,
      message: err instanceof Error ? err.message : "Speech model failed to run.",
    })
  }
}
