/** Lightweight parser for the Markdown subset used in reports and questions, plus plain-text URL linkification; never interprets raw HTML. */

export type Inline = { kind: 'text' | 'bold' | 'code'; text: string } | { kind: 'link'; text: string; url: string }
export type Block = { kind: 'heading' | 'paragraph'; text: string } | { kind: 'list'; ordered: boolean; items: string[] }

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
const BARE_URL_RE = /https?:\/\/(?:[^\s()，。]+|\([^\s()，。]*\))+/g
const TRAILING_PUNCT = /[.,;:!?'"]+$/
const INLINE_SPLIT_RE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/(?:[^\s()]+|\([^\s()]*\))+\))/
const MARKDOWN_LINK_RE = /^\[([^\]]+)\]\((https?:\/\/(?:[^\s()]+|\([^\s()]*\))+)\)$/

/** Splits plain text into text and bare-URL link nodes, supporting one-level balanced parentheses while excluding trailing sentence punctuation. */
export function linkify(text: string): Inline[] {
  const parts: Inline[] = []
  const pushText = (value: string) => {
    if (!value) return
    const prev = parts.at(-1)
    if (prev?.kind === 'text') prev.text += value
    else parts.push({ kind: 'text', text: value })
  }
  let cursor = 0
  BARE_URL_RE.lastIndex = 0
  for (const match of text.matchAll(BARE_URL_RE)) {
    const start = match.index ?? 0
    if (start > cursor) pushText(text.slice(cursor, start))
    const raw = match[0]
    const trailing = TRAILING_PUNCT.exec(raw)?.[0] ?? ''
    const url = trailing ? raw.slice(0, -trailing.length) : raw
    if (url.length > 'https://'.length) {
      parts.push({ kind: 'link', text: shortUrl(url), url })
      pushText(trailing)
    } else {
      pushText(raw)
    }
    cursor = start + raw.length
  }
  if (cursor < text.length) pushText(text.slice(cursor))
  return parts
}
export function inlines(text: string): Inline[] {
  return text.split(INLINE_SPLIT_RE).flatMap((part): Inline[] => {
    if (!part) return []
    if (/^\*\*[^*]+\*\*$/.test(part)) return [{ kind: 'bold', text: part.slice(2, -2) }]
    if (/^`[^`]+`$/.test(part)) return [{ kind: 'code', text: part.slice(1, -1) }]
    const link = MARKDOWN_LINK_RE.exec(part)
    return link ? [{ kind: 'link', text: link[1]!, url: link[2]! }] : linkify(part)
  })
}
export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = []
  let list: Extract<Block, { kind: 'list' }> | undefined
  for (const line of text.split('\n')) {
    const item = /^\s*[-*]\s+(.*)$/.exec(line) ?? /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (item) {
      const ordered = !/^\s*[-*]/.test(line)
      if (!list || list.ordered !== ordered) blocks.push(list = { kind: 'list', ordered, items: [] })
      list.items.push(item[1]!)
      continue
    }
    list = undefined
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (line.trim()) blocks.push(heading ? { kind: 'heading', text: heading[1]! } : { kind: 'paragraph', text: line })
  }
  return blocks
}
