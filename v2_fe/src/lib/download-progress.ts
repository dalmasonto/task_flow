/// One overall percentage for a model download made of several files.
///
/// Transformers.js reports progress PER FILE (config, tokenizer, encoder,
/// decoder… often in parallel), and forwarding whichever file spoke last made
/// the bar jump 20% → 10% → 50%. This sums bytes across every file seen and
/// never moves backwards: a new file joining (its size adds to the total) can
/// hold the number still, but never lower it.
export type FileProgress = { file?: string; status?: string; loaded?: number; total?: number; progress?: number }

export function createDownloadProgress() {
  const files = new Map<string, { loaded: number; total: number }>()
  let shown = 0
  return {
    /// Feed one callback event; returns the overall percent (0-100), or null
    /// while no file has reported a size yet.
    update(p: FileProgress): number | null {
      const key = p.file ?? "model"
      const prev = files.get(key) ?? { loaded: 0, total: 0 }
      const total = typeof p.total === "number" && p.total > 0 ? p.total : prev.total
      let loaded = typeof p.loaded === "number" ? p.loaded : prev.loaded
      if (p.status === "done" && total > 0) loaded = total
      files.set(key, { loaded: Math.max(prev.loaded, Math.min(loaded, total || loaded)), total })
      let sumLoaded = 0
      let sumTotal = 0
      for (const f of files.values()) {
        sumLoaded += f.loaded
        sumTotal += f.total
      }
      if (sumTotal <= 0) return null
      shown = Math.max(shown, Math.min(100, (sumLoaded / sumTotal) * 100))
      return shown
    },
  }
}
