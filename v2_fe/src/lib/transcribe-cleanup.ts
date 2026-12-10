/// #739 (offline dictation): the light cleanup pass over a Whisper transcript.
///
/// Whisper already returns punctuation and casing, which is most of what the
/// old browser SpeechRecognition lacked. What remains is the spoken-static:
/// filler words ("um", "uh"), the doubled spaces they leave behind, spacing
/// before punctuation, and the occasional hallucinated non-speech token
/// ("[BLANK_AUDIO]") on silence. This pass is deliberately conservative and
/// deterministic — no second model in the loop.

const FILLERS = /\b(?:um|uh|uhh|umm|erm|hmm)\b[,.\s]*/gi
const HALLUCINATIONS = /\[\s*(?:blank_audio|inaudible|music|noise|applause|silence)\s*\]/gi

export function cleanupTranscript(raw: string): string {
  let text = raw.replace(HALLUCINATIONS, " ")
  text = text.replace(FILLERS, " ")
  text = text.replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1").trim()
  if (!text) return ""
  // Sentence-case: the first letter, and any letter opening a sentence.
  text = text.replace(/(^\s*[a-z])|([.!?]\s+[a-z])/g, (m) => m.toUpperCase())
  return text
}
