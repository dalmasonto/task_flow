/// ProofSay server-proxied speech-to-text dictation (#TSK1645 / voice).
/// Records audio via MediaRecorder, POSTs it to TaskFlow's authenticated
/// `/api/taskflow/stt/dictate` proxy (so the ProofSay API key stays strictly
/// on the server), and returns cleaned transcript text.
///
/// If the server replies 503 (`proofsay_not_configured`), `onUnavailable` is
/// invoked so the caller can transparently fall back to offline Whisper or
/// browser SpeechRecognition.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export function proofsayDictationSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined"
  )
}

export interface ProofsayDictationHandle {
  stop: () => void
}

export function startProofsayDictation(opts: {
  onFinalText: (text: string) => void
  onError?: (message: string) => void
  onEnd?: () => void
  onStatus?: (message: string) => void
  onUnavailable?: () => void
}): ProofsayDictationHandle | null {
  if (!proofsayDictationSupported()) return null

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
      const mimeType = recorder?.mimeType || "audio/webm"
      const ext = mimeType.includes("mp4") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm"
      const blob = new Blob(chunks, { type: mimeType })
      if (blob.size === 0) {
        endOnce()
        return
      }
      opts.onStatus?.("Transcribing with ProofSay…")
      const form = new FormData()
      form.append("audio", blob, `dictation.${ext}`)
      const res = await fetch(
        `${API_BASE_URL}/api/taskflow/stt/dictate`,
        withBearer({
          method: "POST",
          body: form,
        }),
      )
      if (res.status === 503) {
        opts.onStatus?.("ProofSay not configured — falling back…")
        opts.onUnavailable?.()
        endOnce()
        return
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string; detail?: string } | null
        fail(body?.detail ?? body?.error ?? `Transcription failed (${res.status}).`)
        return
      }
      const data = (await res.json()) as {
        final_text?: string
        text?: string
        no_speech?: boolean
      }
      const text = (data.final_text ?? data.text ?? "").trim()
      if (!data.no_speech && text) {
        opts.onFinalText(`${text} `)
      }
      endOnce()
    } catch {
      fail("Could not reach the transcription server.")
    }
  }

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      const name = err instanceof DOMException ? err.name : ""
      fail(
        name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone access was denied. Allow it in browser site settings to dictate."
          : "No microphone was found.",
      )
      return
    }
    if (stopping) {
      stream.getTracks().forEach((t) => t.stop())
      endOnce()
      return
    }
    try {
      recorder = new MediaRecorder(stream)
    } catch {
      fail("Audio recording isn't supported in this browser.")
      return
    }
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data)
    }
    recorder.onstop = () => {
      stream?.getTracks().forEach((t) => t.stop())
      void finish()
    }
    opts.onStatus?.("Listening… click mic again to transcribe")
    recorder.start()
  })()

  return {
    stop() {
      stopping = true
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop()
        } catch {
          stream?.getTracks().forEach((t) => t.stop())
          endOnce()
        }
      } else {
        stream?.getTracks().forEach((t) => t.stop())
        endOnce()
      }
    },
  }
}
