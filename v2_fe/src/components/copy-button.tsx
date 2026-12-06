import { useCallback, useEffect, useRef, useState } from "react"
import { ClipboardCheckIcon, CopyIcon } from "lucide-react"
import { Button } from "@/components/ui/button"

/// A copy-to-clipboard button that says "Copied" for a moment.
export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  // #44: keep the reset timer in a ref so rapid re-clicks don't stack timers and
  // a timer never fires setCopied on an unmounted component.
  const resetTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
  }, [])

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
      resetTimer.current = window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setCopied(false)
    }
  }, [value])

  return (
    <Button type="button" variant="outline" size="sm" className={className} onClick={handleCopy}>
      {copied ? <ClipboardCheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : label}
    </Button>
  )
}
