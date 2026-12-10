/// #739 (offline dictation): pure-kitchen audio prep for the Whisper worker.
/// The worker wants mono Float32Array at 16 kHz; the microphone delivers
/// whatever the device has. Both steps are plain, testable transforms.

/// Mix decoded channels to mono by averaging (shorter channels are padded
/// with silence). No channels → empty.
export function mixToMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0)
  const len = Math.max(...channels.map((c) => c.length))
  const out = new Float32Array(len)
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) out[i]! += ch[i]! / channels.length
  }
  return out
}

/// Linear-interpolation resample to 16 kHz. Already-16k input passes through.
export function resampleTo16k(samples: Float32Array, fromRate: number): Float32Array {
  if (fromRate === 16000 || samples.length === 0) return samples
  const outLen = Math.max(1, Math.floor((samples.length * 16000) / fromRate))
  const out = new Float32Array(outLen)
  const step = fromRate / 16000
  for (let i = 0; i < outLen; i++) {
    const pos = i * step
    const lo = Math.floor(pos)
    const hi = Math.min(lo + 1, samples.length - 1)
    const frac = pos - lo
    out[i] = samples[lo]! * (1 - frac) + samples[hi]! * frac
  }
  return out
}
