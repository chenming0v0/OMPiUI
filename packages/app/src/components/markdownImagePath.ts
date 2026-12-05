// Remote URLs keep browser semantics; all other scheme-free references belong to the backend.
export function getLocalMarkdownImagePath(src: string): string | null {
  const trimmed = src.trim()
  if (/^(?:https?:|blob:|\/\/)/i.test(trimmed)) return null
  let decoded: string
  try { decoded = decodeURIComponent(trimmed) } catch { decoded = trimmed }
  if (/^[a-z]:[\\/]/i.test(decoded)) return decoded
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) || decoded.startsWith('#')) return null
  return decoded || null
}
