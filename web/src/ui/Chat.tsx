import { createContext, memo } from 'preact/compat'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { Fragment, type ComponentChildren, type JSX } from 'preact'
import type { Backend } from '../git/backend'
import { Icon, tokenCount, webUrl } from './bits'
import { BUILTIN, ChatInput, contextWindow } from './ChatInput'
import { Zoom, markdown } from './PrView'

/** What a tool gave back, and when. */
interface Result {
  text: string
  images: string[]
  error: boolean
  at: number
}

/** What a Claude Code conversation shows, one entry for each thing said or done, with when it was written. */
export type Item =
  | { kind: 'user'; key: string; at: number; text: string; images: string[] }
  | {
      kind: 'text' | 'thinking'
      key: string
      at: number
      text: string
      ctx?: number
    }
  | { kind: 'note'; key: string; at: number; text: string; more?: string }
  | {
      kind: 'tool'
      key: string
      at: number
      id: string
      name: string
      input: Record<string, unknown>
      result?: Result
      ctx?: number
    }
  | { kind: 'error' | 'limit'; key: string; at: number; text: string }
type Tool = Item & { kind: 'tool' }

// the pictures a page may show from a transcript, which holds them as base64
const IMAGE = /^image\/(png|jpeg|gif|webp)$/
const image = (b: any) =>
  b?.type === 'image' && b.source?.type === 'base64' && IMAGE.test(b.source.media_type) && typeof b.source.data === 'string' ? `data:${b.source.media_type};base64,${b.source.data}` : undefined

const content = (c: unknown) => {
  if (typeof c === 'string') return { text: c, images: [] }
  const blocks: any[] = Array.isArray(c) ? c : []
  return {
    text: blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n\n'),
    images: blocks.map(image).filter((s): s is string => !!s),
  }
}

const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim() ?? ''

// What a person's line says. Claude Code wraps slash commands, their output and ! commands in tags; other tagged text
// is for the model.
function said(text: string): { kind: 'user' | 'note'; text: string } | undefined {
  if (text.startsWith('<command-name>'))
    return {
      kind: 'user',
      text: `${tag(text, 'command-name')} ${tag(text, 'command-args')}`.trim(),
    }
  if (text.startsWith('<bash-input>')) return { kind: 'user', text: `! ${tag(text, 'bash-input')}` }
  if (text.startsWith('<local-command-stdout>')) return (text = tag(text, 'local-command-stdout')) ? { kind: 'note', text } : undefined
  if (text.startsWith('<bash-stdout>')) return (text = [tag(text, 'bash-stdout'), tag(text, 'bash-stderr')].filter(Boolean).join('\n')) ? { kind: 'note', text } : undefined
  if (text.startsWith('[Request interrupted by user')) return { kind: 'note', text: 'Interrupted.' }
  if (text.startsWith('<') || !text.trim()) return undefined
  return { kind: 'user', text }
}

const LIMIT = /^(You['’]ve hit your .*limit|Claude AI usage limit reached)/i

/** A conversation as the chat shows it: what was said, and the model, effort, context and cost of its latest reply. */
export interface Talk {
  items: Item[]
  model?: string
  effort?: string
  context?: number
  cost?: number
  /** how many replies it holds, to tell a new one */
  replies: number
}

export const NO_TALK: Talk = { items: [], replies: 0 }

/** A model's name as people say it: claude-opus-5-5 is Opus 5.5. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : id
}

const count = (n: unknown) => (typeof n === 'number' && n >= 0 ? n : 0)

/** The conversation with the transcript lines in `text` added, as Claude Code writes them; `talk` stays as it was. */
export function addLines(talk: Talk, text: string): Talk {
  const items = talk.items
  let out = items
  const own = () => (out === items ? (out = [...items]) : out)
  let { model, effort, context, cost, replies } = talk
  for (const line of text.split('\n')) {
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    // subagents' turns and the text Claude Code adds for the model
    if (!o || typeof o !== 'object' || o.isSidechain || o.isMeta) continue
    const key = typeof o.uuid === 'string' ? o.uuid : `line${out.length}`
    const at = Date.parse(o.timestamp) || 0
    if (o.type === 'user' && o.message?.role === 'user') {
      const c = o.message.content
      if (o.isCompactSummary) {
        own().push({
          kind: 'note',
          key,
          at,
          text: 'The conversation was compacted.',
          more: content(c).text,
        })
        continue
      }
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type !== 'tool_result') continue
        const i = out.findLastIndex((x) => x.kind === 'tool' && x.id === b.tool_use_id)
        if (i >= 0)
          own()[i] = {
            ...(out[i] as Tool),
            result: { ...content(b.content), error: b.is_error === true, at },
          }
      }
      const { text, images } = content(c)
      const s = said(text)
      if (s?.kind === 'note') model = /^Set model to `([^`]+)`/.exec(s.text)?.[1] ?? model
      if (s?.kind === 'note') own().push({ kind: 'note', key, at, text: s.text })
      else if (s || images.length) own().push({ kind: 'user', key, at, text: s?.text ?? '', images })
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      let ctx: number | undefined
      // limits, errors and its "No response requested." come from Claude Code, not the model
      if (!o.isApiErrorMessage && o.message.model !== '<synthetic>') {
        const u = o.message.usage
        if (typeof o.message.model === 'string') model = modelName(o.message.model)
        if (typeof o.effort === 'string') effort = o.effort
        if (u && typeof u === 'object') context = ctx = count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens)
        replies++
      }
      o.message.content.forEach((b: any, i: number) => {
        const k = `${key}:${i}`
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
          own().push(
            o.isApiErrorMessage
              ? {
                  kind: LIMIT.test(b.text) ? 'limit' : 'error',
                  key: k,
                  at,
                  text: b.text,
                }
              : { kind: 'text', key: k, at, text: b.text, ctx },
          )
        else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) own().push({ kind: 'thinking', key: k, at, text: b.thinking, ctx })
        else if (b?.type === 'tool_use' && typeof b.id === 'string')
          own().push({
            kind: 'tool',
            key: k,
            at,
            id: b.id,
            name: String(b.name ?? 'Tool'),
            input: b.input && typeof b.input === 'object' ? b.input : {},
            ctx,
          })
      })
    } else if (o.type === 'attachment' && o.attachment?.type === 'queued_command' && o.attachment.commandMode === 'prompt' && o.attachment.origin?.kind !== 'peer') {
      // a message sent while Claude Code worked, which it read mid-turn instead of as a turn of its own
      const { text, images } = content(o.attachment.prompt)
      const s = said(text)
      if (s?.kind === 'user' || images.length) own().push({ kind: 'user', key, at, text: s?.kind === 'user' ? s.text : '', images })
    } else if (o.type === 'system' && o.subtype === 'local_command' && typeof o.content === 'string') {
      // a slash command Claude Code runs itself, such as /context or /cost, and what it printed
      const s = said(o.content.replace(/\x1b\[[0-9;]*m/g, ''))
      if (s?.kind === 'note') model = /^Set model to `([^`]+)`/.exec(s.text)?.[1] ?? model
      if (s) own().push(s.kind === 'note' ? { kind: 'note', key, at, text: s.text } : { kind: 'user', key, at, text: s.text, images: [] })
    } else if (o.type === 'system' && o.subtype === 'compact_boundary')
      own().push({
        kind: 'note',
        key,
        at,
        text: 'The conversation was compacted.',
      })
    else if (o.type === 'cost-state' && typeof o.totalCostUSD === 'number' && o.totalCostUSD >= 0) cost = o.totalCostUSD
  }
  const same = out === items && model === talk.model && effort === talk.effort && context === talk.context && cost === talk.cost && replies === talk.replies
  return same ? talk : { items: out, model, effort, context, cost, replies }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * When a usage limit Claude Code reported at `sent` resets: "resets 4:50pm (America/Vancouver)", "resets Nov 29 at 7pm
 * (…)", or the older "Claude AI usage limit reached|<seconds>". The next such moment after `sent`, in that time zone.
 */
export function resetAt(text: string, sent: number): number | undefined {
  const old = /usage limit reached\|(\d{9,11})/i.exec(text)
  if (old) return Number(old[1]) * 1000
  const m = /resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([^)]+)\))?/i.exec(text)
  if (!m) return undefined
  const [, mon, day, h, min, ap, zone] = m
  const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1
  if (mon && month < 0) return undefined
  const hour = (Number(h) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0)
  const opts = {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  } as const
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: zone })
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', opts)
  }
  // the clock in that zone at a moment, read as if it were UTC
  const wall = (t: number) => {
    const v = Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, Number(x.value)]))
    return Date.UTC(v.year, v.month - 1, v.day, v.hour % 24, v.minute, v.second)
  }
  // a time on that zone's clock as a moment: its offset is the gap between the two, checked again near the answer
  const moment = (y: number, mo: number, d: number) => {
    const guess = Date.UTC(y, mo, d, hour, Number(min ?? 0))
    const t = guess - (wall(guess) - guess)
    return guess - (wall(t) - t)
  }
  const today = new Date(wall(sent))
  const y = today.getUTCFullYear()
  const at = mon ? moment(y, month, Number(day)) : moment(y, today.getUTCMonth(), today.getUTCDate())
  if (at > sent) return at
  return mon ? moment(y + 1, month, Number(day)) : moment(y, today.getUTCMonth(), today.getUTCDate() + 1)
}

/** What the carrying on after a usage limit has done so far. */
export interface Tries {
  n: number
  at: number
}

/**
 * Whether to type `continue` now for a limit that resets at `at`: a minute after it, at most three times, 20 s apart,
 * since the first Return may only close Claude Code's limit menu.
 */
export const due = (t: Tries, at: number, now: number) => now >= at + 60_000 && t.n < 3 && now - t.at >= 20_000

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const firstLine = (s: string) => s.trim().split('\n')[0]
const isTool = (it: Item): it is Tool => it.kind === 'tool'

/** The one line a tool call shows while folded. */
export function toolLine(name: string, i: Record<string, unknown>): string {
  const path = str(i.file_path) || str(i.notebook_path) || str(i.path)
  if (name === 'Bash') return firstLine(str(i.command))
  if (name === 'Task' || name === 'Agent') return str(i.description)
  if (name === 'TodoWrite') return 'Updated the to-do list'
  const first = [str(i.pattern), path, str(i.url), str(i.query), str(i.description), str(i.prompt)].find(Boolean) ?? Object.values(i).find((v) => typeof v === 'string')
  return firstLine(str(first))
}

type Kind = 'shell' | 'file' | 'search' | 'web' | 'mcp' | 'agent' | 'todo' | 'tool'

/** What sort of tool a call is, which picks its icon and how a group of steps counts it. */
export function toolKind(name: string): Kind {
  const n = name.toLowerCase()
  if (n.startsWith('mcp__')) return 'mcp'
  if (n === 'task' || n === 'agent') return 'agent'
  if (/todo|task|plan/.test(n)) return 'todo'
  if (/bash|shell|exec|command|terminal/.test(n)) return 'shell'
  if (/web|fetch|http|url|browse/.test(n)) return 'web'
  if (/grep|glob|search|find/.test(n)) return 'search'
  if (/read|write|edit|file|patch|notebook/.test(n)) return 'file'
  return 'tool'
}

const KIND_ICON: Record<Kind, string> = {
  shell: 'terminal',
  file: 'file',
  search: 'search',
  web: 'globe',
  mcp: 'plug',
  agent: 'hubot',
  todo: 'checklist',
  tool: 'tools',
}
const EDITS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']

const lines = (s: string) => (s ? s.split('\n') : [])

/** An edit as the lines it took out and put in, with up to two unchanged lines on each side. */
export function editLines(before: string, after: string) {
  const a = lines(before)
  const b = lines(after)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  return {
    before: a.slice(Math.max(0, head - 2), head),
    del: a.slice(head, a.length - tail),
    ins: b.slice(head, b.length - tail),
    after: a.slice(a.length - tail, a.length - tail + 2),
  }
}

// what a file tool changed, as old and new text; a new file is all new
const editsOf = (t: Tool): unknown[] =>
  t.name === 'MultiEdit' && Array.isArray(t.input.edits) ? t.input.edits : t.name === 'Edit' ? [t.input] : t.name === 'Write' ? [{ old_string: '', new_string: t.input.content }] : []

/** The lines a file tool added and removed. */
export function diffStat(t: Tool) {
  let add = 0
  let del = 0
  for (const e of editsOf(t) as any[]) {
    const d = editLines(str(e?.old_string), str(e?.new_string))
    add += d.ins.length
    del += d.del.length
  }
  return { add, del }
}

/** A stretch of time as a short label: 4.2s, 12s, 3m 5s; nothing under a second. */
export function span(ms: number): string {
  if (!(ms >= 1000)) return ''
  const s = ms / 1000
  const r = Math.round(s)
  return s < 9.95 ? `${s.toFixed(1)}s` : r < 60 ? `${r}s` : `${Math.floor(r / 60)}m ${r % 60}s`
}

/** What a run of steps did, in a few words: "4 steps · edited 2 files, ran a command". */
export function stepsLine(steps: Item[]): string {
  const tools = steps.filter(isTool)
  const files = (names: string[]) => new Set(tools.filter((t) => names.includes(t.name)).map((t) => str(t.input.file_path) || t.key)).size
  const kinds = (k: Kind[]) => tools.filter((t) => k.includes(toolKind(t.name)) && !EDITS.includes(t.name) && t.name !== 'Read').length
  const said: [number, string, string][] = [
    [files(EDITS), 'edited a file', 'edited # files'],
    [files(['Read']), 'read a file', 'read # files'],
    [kinds(['shell']), 'ran a command', 'ran # commands'],
    [kinds(['search']), 'searched once', 'searched # times'],
    [kinds(['web']), 'searched the web once', 'searched the web # times'],
    [kinds(['agent']), 'ran a subagent', 'ran # subagents'],
    [kinds(['mcp', 'tool', 'todo', 'file']), 'used a tool', 'used # tools'],
  ]
  const words = said
    .filter(([n]) => n > 0)
    .slice(0, 3)
    .map(([n, one, many]) => (n === 1 ? one : many.replace('#', String(n))))
  return [`${steps.length} steps`, words.join(', ')].filter(Boolean).join(' · ')
}

/** The to-do list as Claude Code last wrote it, and how much of it is done. */
export function todosIn(items: Item[]): { done: number; todos: { content: string; status: string }[] } | undefined {
  const t = items.findLast((x): x is Tool => isTool(x) && x.name === 'TodoWrite' && Array.isArray(x.input.todos))
  if (!t) return undefined
  const todos = (t.input.todos as any[]).map((x) => ({
    content: str(x?.content),
    status: str(x?.status),
  }))
  return { done: todos.filter((x) => x.status === 'completed').length, todos }
}

/** One step of a turn (a tool call or a thought), steps in a row, an entry, or the line closing a finished turn. */
export type Block = { kind: 'item'; it: Item } | { kind: 'steps'; key: string; steps: Item[] } | { kind: 'end'; key: string; turn: Item[] }

const asks = (it: Item) => isTool(it) && it.name === 'AskUserQuestion' && !it.result

/**
 * The conversation as the chat lays it out: tool calls and thoughts in a row fold into one line, and each turn the
 * person started ends with a line saying how it went, once it is over (`live` says the last one is still going).
 */
export function blocks(items: Item[], live: boolean): Block[] {
  const out: Block[] = []
  let run: Item[] = []
  let turn: Item[] = []
  const flush = () => {
    if (run.length > 1) out.push({ kind: 'steps', key: `steps ${run[0].key}`, steps: run })
    else if (run.length) out.push({ kind: 'item', it: run[0] })
    run = []
  }
  const close = () => {
    if (turn.some((x) => x.kind !== 'user' && x.kind !== 'note')) out.push({ kind: 'end', key: `end ${turn[0].key}`, turn })
  }
  for (const it of items) {
    if (it.kind === 'user') {
      flush()
      close()
      turn = []
    }
    turn.push(it)
    if ((it.kind === 'tool' && !asks(it)) || it.kind === 'thinking') run.push(it)
    else {
      flush()
      out.push({ kind: 'item', it })
    }
  }
  flush()
  // a question still waiting for its answer keeps the turn open
  if (!live && !(items.length && asks(items[items.length - 1]))) close()
  return out
}

// shortcut: a path with spaces in it is missed; quote-aware matching if agents name files that way
const MEDIA_RE = /(?<![\w:/.~%@+-])(?:[A-Za-z]:\\|\/)?(?:[\w.@%+-]+[\\/])*[\w.@%+-]+\.(?:png|jpe?g|gif|webp|mp4|webm|mov)(?!\w|\.\w)/gi

/** The pictures and videos a piece of text names, by path, as the chat shows a few of them. */
export const mediaPaths = (text: string) => [...new Set(text.match(MEDIA_RE) ?? [])].slice(0, 4)

// what a finished tool call named that it may have made; a picture a tool read already shows
const toolMedia = (t: Tool) => (t.result && !t.result.error && !t.result.images.length ? mediaPaths([str(t.input.command), str(t.input.file_path), t.result.text].join('\n')) : [])

const named = new WeakMap<Item, string[]>()
const mediaOf = (it: Item) => {
  let m = named.get(it)
  if (!m) named.set(it, (m = it.kind === 'text' ? mediaPaths(it.text) : isTool(it) ? toolMedia(it) : []))
  return m
}

/**
 * Where each picture or video shows, by entry, as paths a line apart: once, at the entry that names it last, so one made
 * again shows as it is now.
 */
export function mediaAt(items: Item[]): Map<string, string> {
  const seen = new Set<string>()
  const out = new Map<string, string>()
  for (let i = items.length - 1; i >= 0; i--) {
    const fresh = mediaOf(items[i]).filter((m) => !seen.has(m) && seen.add(m))
    if (fresh.length) out.set(items[i].key, fresh.join('\n'))
  }
  return out
}

/** What the conversation's parts can do in the app around it. */
interface Acts {
  be: Backend
  look: string
  /** the folder's file a piece of inline code names, if it names one */
  fileOf: (code: string) => string | undefined
  open: (path: string) => void
  reuse: (text: string) => void
  keys: (data: string) => void
  terminal: () => void
}
const ActsContext = createContext<Acts>(null as unknown as Acts)

/** The folder's file a piece of text names: as it is, with ./ or a line number, or as a full path ending in one. */
export function fileIn(files: Set<string>, code: string): string | undefined {
  const t = code
    .trim()
    .replace(/^\.\//, '')
    .replace(/:\d+(?::\d+)?$/, '')
  if (!/^[\w.@/\\-]+$/.test(t) || !files.size) return undefined
  if (files.has(t)) return t
  const parts = t.split('/')
  for (let i = 1; i < parts.length; i++) {
    const tail = parts.slice(i).join('/')
    if (files.has(tail)) return tail
  }
  return undefined
}

const SHELL = /^(npm|npx|git|python3?|pip3?|yarn|pnpm|cargo|go|make|node|tsx|bun|deno|docker|brew)\s/

// colors a code block's text with Monaco, which the app already loads for diffs
function colorize(code: HTMLElement, lang: string, look: string) {
  import('./monaco')
    .then(({ monaco, themeFor }) => {
      const l = lang.toLowerCase()
      const hit = monaco.languages.getLanguages().find((x) => x.id === l || x.aliases?.some((a) => a.toLowerCase() === l) || x.extensions?.includes(`.${l}`))
      if (!hit) return
      monaco.editor.setTheme(themeFor(look))
      return monaco.editor.colorize(code.textContent ?? '', hit.id, {}).then((html) => {
        code.innerHTML = html
      })
    })
    .catch(() => {})
}

// Code blocks get a header with their language and a copy button, and colors; inline code that names one of the
// folder's files opens it, and a shell command gets its own tint. Runs again on the same page without doubling up.
function dress(el: HTMLElement, a: Acts) {
  for (const pre of el.querySelectorAll('pre')) {
    if (pre.parentElement?.classList.contains('code')) continue
    const code = pre.querySelector('code')
    const lang = /language-([\w+#.-]+)/.exec(code?.className ?? '')?.[1] ?? ''
    const box = document.createElement('div')
    box.className = 'code'
    const head = document.createElement('div')
    head.className = 'code-head'
    const label = document.createElement('span')
    label.textContent = lang || 'text'
    const copy = document.createElement('button')
    copy.className = 'code-copy'
    copy.title = 'Copy'
    copy.setAttribute('aria-label', 'Copy code')
    copy.innerHTML = '<i class="codicon codicon-copy" aria-hidden="true"></i>'
    head.append(label, copy)
    pre.replaceWith(box)
    box.append(head, pre)
    if (code && lang) colorize(code, lang, a.look)
  }
  for (const code of el.querySelectorAll<HTMLElement>(':not(pre) > code')) {
    const t = code.textContent ?? ''
    const path = a.fileOf(t)
    code.classList.toggle('path', !!path)
    if (path) {
      code.dataset.path = path
      code.title = `Open ${path}`
    } else if (SHELL.test(t)) code.classList.add('cmd')
  }
}

function Markdown({ text, dense }: { text: string; dense?: boolean }) {
  const a = useContext(ActsContext)
  const html = useMemo(() => markdown(text), [text])
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (ref.current) dress(ref.current, a)
  }, [html, a])
  return <div class={`md ${dense ? 'dense' : ''}`} ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g

// plain text with its web addresses as links
function linked(text: string) {
  const out: (string | JSX.Element)[] = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    out.push(
      text.slice(last, m.index),
      <a href={webUrl(m[0])} target="_blank" rel="noreferrer">
        {m[0]}
      </a>,
    )
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out
}

// long text shows its start, and all of it on request
function Fold(p: { text: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false)
  const n = p.text.split('\n').length
  if (p.text.length <= 1500 && n <= 16) return <>{p.children}</>
  return (
    <div class={`fold ${open ? 'open' : ''}`}>
      {p.children}
      <button class="fold-more" onClick={() => setOpen(!open)}>
        {open ? 'Collapse' : `Show all (${p.text.length.toLocaleString()} chars, ${n} lines)`}
      </button>
    </div>
  )
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      class={`act ${done ? 'done' : ''}`}
      title={label}
      aria-label={label}
      onClick={() =>
        navigator.clipboard.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1500)
        })
      }
    >
      <Icon name={done ? 'check' : 'copy'} />
    </button>
  )
}

// a picture or video an agent made, read through the helper; a video only once asked for, as it can be large
function Media({ path }: { path: string }) {
  const { be } = useContext(ActsContext)
  // null when there is no such file
  const [m, setM] = useState<{ url: string; video: boolean } | null>()
  const video = /\.(mp4|webm|mov)$/i.test(path)
  const [play, setPlay] = useState(!video)
  useEffect(() => {
    if (!play) return
    let url: string | undefined
    let gone = false
    be.agentMedia?.(path)
      .then((b) => {
        if (gone) return
        if (!b) return setM(null)
        url = URL.createObjectURL(b)
        setM({ url, video: b.type.startsWith('video/') })
      })
      .catch(() => {})
    return () => {
      gone = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [path, play])
  if (!play)
    return (
      <figure class="chat-media">
        <button class="secondary" onClick={() => setPlay(true)}>
          <Icon name="play" /> Play video
        </button>
        <figcaption>{path}</figcaption>
      </figure>
    )
  if (m === null && video) return <figcaption class="chat-media">{path} is not there.</figcaption>
  if (!m) return null
  return (
    <figure class="chat-media">
      {m.video ? <video src={m.url} controls autoplay={video} /> : <img src={m.url} alt={path} class="zoomable" />}
      <figcaption>{path}</figcaption>
    </figure>
  )
}

// shortcut: a result longer than this shows its start only; page it if people need the rest here rather than in the terminal
const RESULT_MAX = 20000
const clip = (s: string) => (s.length > RESULT_MAX ? `${s.slice(0, RESULT_MAX)}\n…` : s)

function Section(p: { label: string; error?: boolean; children: ComponentChildren }) {
  return (
    <div class={`step-section ${p.error ? 'error' : ''}`}>
      <div class="step-label">{p.label}</div>
      {p.children}
    </div>
  )
}

function Diff({ list }: { list: unknown[] }) {
  return (
    <div class="diff">
      {(list as any[]).map((e, n) => {
        const d = editLines(str(e?.old_string), str(e?.new_string))
        const row = (cls: string, mark: string) => (l: string, k: number) => (
          <div key={`${cls}${k}`} class={cls}>
            <i>{mark}</i>
            {l}
          </div>
        )
        return (
          <div key={n} class="hunk">
            {d.before.map(row('ctx', ' '))}
            {d.del.map(row('del', '-'))}
            {d.ins.map(row('ins', '+'))}
            {d.after.map(row('ctx', ' '))}
          </div>
        )
      })}
    </div>
  )
}

function ToolBody({ t }: { t: Tool }) {
  const a = useContext(ActsContext)
  const i = t.input
  const edits = editsOf(t)
  const todos = t.name === 'TodoWrite' && Array.isArray(i.todos) ? i.todos : undefined
  const agent = toolKind(t.name) === 'agent'
  const path = str(i.file_path) || str(i.notebook_path)
  const file = path ? a.fileOf(path) : undefined
  const r = t.result
  return (
    <div class="step-body">
      {path && (
        <Section label="File">
          {file ? (
            <button class="link mono" onClick={() => a.open(file)}>
              {path}
            </button>
          ) : (
            <span class="mono">{path}</span>
          )}
        </Section>
      )}
      {edits.length > 0 ? (
        <Section label="Changes">
          <Diff list={edits} />
        </Section>
      ) : todos ? (
        <Section label="To-do">
          <ul class="todos">
            {todos.map((x: any, n: number) => (
              <li key={n} class={str(x?.status)}>
                <Icon name={x?.status === 'completed' ? 'pass-filled' : x?.status === 'in_progress' ? 'circle-large-filled' : 'circle-large'} />
                {str(x?.content)}
              </li>
            ))}
          </ul>
        </Section>
      ) : agent ? (
        <Section label="Brief">
          <Markdown text={str(i.prompt)} dense />
        </Section>
      ) : t.name === 'Bash' ? (
        <Section label="Command">
          <pre>{str(i.command)}</pre>
        </Section>
      ) : t.name === 'Read' ? null : (
        <Section label="Input">
          <pre>{JSON.stringify(i, null, 2)}</pre>
        </Section>
      )}
      {r && (r.text || r.images.length > 0) && (
        <Section label={agent ? 'Result' : 'Output'} error={r.error}>
          {r.text && (agent && !r.error ? <Markdown text={clip(r.text)} dense /> : <pre>{clip(r.text)}</pre>)}
          {r.images.map((src, n) => (
            <img key={n} src={src} alt="" class="zoomable" />
          ))}
        </Section>
      )}
    </div>
  )
}

// a tool call or a thought, folded to one line: what kind it is, what it worked on, what it changed and how long it took
const Step = memo(function Step({ it, live }: { it: Item; live: boolean }) {
  if (it.kind === 'thinking') {
    const ls = it.text.trim().split('\n').filter(Boolean)
    return (
      <details class={`step thinking ${live ? 'running' : ''}`}>
        <summary>
          <Icon name="sparkle-filled" />
          <span class="step-desc">{live ? 'Thinking' : 'Thought'}</span>
          <span class="peek">{live ? ls[ls.length - 1] : ls[0]}</span>
          <span class="step-time">~{tokenCount(Math.round(it.text.length / 4))}</span>
          <Icon name="chevron-right" />
        </summary>
        <div class="step-body thought">
          <Markdown text={it.text} dense />
        </div>
      </details>
    )
  }
  if (!isTool(it)) return null
  const { add, del } = diffStat(it)
  const desc = it.name === 'Bash' || toolKind(it.name) === 'agent' ? str(it.input.description) : ''
  const path = str(it.input.file_path) || str(it.input.notebook_path)
  const line = path ? path.slice(path.lastIndexOf('/') + 1) : toolLine(it.name, it.input)
  return (
    <details class={`step ${it.result?.error ? 'failed' : ''} ${it.result ? '' : 'running'}`}>
      <summary title={path ? `${it.name} ${path}` : it.name}>
        <Icon name={KIND_ICON[toolKind(it.name)]} />
        {desc ? <span class="step-desc">{desc}</span> : <span class="step-line">{line || it.name}</span>}
        {(add > 0 || del > 0) && (
          <span class="stat">
            <ins>+{add}</ins> <del>−{del}</del>
          </span>
        )}
        <span class="step-time">{it.result ? span(it.result.at - it.at) : ''}</span>
        <Icon name="chevron-right" />
      </summary>
      <ToolBody t={it} />
    </details>
  )
})

function Steps({ steps, live }: { steps: Item[]; live: boolean }) {
  let add = 0
  let del = 0
  for (const t of steps.filter(isTool)) {
    const d = diffStat(t)
    add += d.add
    del += d.del
  }
  return (
    <details class="steps" open={live || undefined}>
      <summary>
        <Icon name="chevron-right" />
        <span>{stepsLine(steps)}</span>
        {(add > 0 || del > 0) && (
          <span class="stat">
            <ins>+{add}</ins> <del>−{del}</del>
          </span>
        )}
      </summary>
      <div class="steps-list">
        {steps.map((s, n) => (
          <Step key={s.key} it={s} live={live && n === steps.length - 1} />
        ))}
      </div>
    </details>
  )
}

// how far through the to-do list Claude Code is, as a ring, with the list on hover
function TodoRing({ todo }: { todo: NonNullable<ReturnType<typeof todosIn>> }) {
  const r = 5
  const c = 2 * Math.PI * r
  const part = todo.todos.length ? todo.done / todo.todos.length : 0
  return (
    <span class="todo-ring" tabIndex={0} aria-label={`${todo.done} of ${todo.todos.length} tasks done`}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="6" cy="6" r={r} class="ring-back" />
        <circle cx="6" cy="6" r={r} class="ring-done" stroke-dasharray={`${c * part} ${c}`} transform="rotate(-90 6 6)" />
      </svg>
      {todo.done}/{todo.todos.length}
      <span class="todo-pop" role="tooltip">
        <b>
          {todo.done}/{todo.todos.length} tasks done
        </b>
        {todo.todos.map((x, n) => (
          <span key={n} class={x.status}>
            <Icon name={x.status === 'completed' ? 'pass-filled' : x.status === 'in_progress' ? 'circle-large-filled' : 'circle-large'} />
            {x.content}
          </span>
        ))}
      </span>
    </span>
  )
}

const pct = (ctx: number) => `${Math.round((ctx / contextWindow(ctx)) * 100)}% context`

// the line under a finished turn: how it ended, how long it took, how full the context was, the plan, and copy
function TurnEnd({ turn }: { turn: Item[] }) {
  const last = turn[turn.length - 1]
  const end = Math.max(...turn.map((x) => (isTool(x) && x.result ? x.result.at : x.at)))
  const took = span(end - turn[0].at)
  const ctx = turn.findLast((x) => 'ctx' in x && x.ctx)
  const todo = todosIn(turn)
  const text = turn
    .filter((x): x is Item & { kind: 'text' } => x.kind === 'text')
    .map((x) => x.text)
    .join('\n\n')
  const stopped = last.kind === 'note' && last.text === 'Interrupted.'
  return (
    <div class="turn-end">
      <Icon name={stopped ? 'primitive-square' : 'check'} />
      {took && <span title={`${new Date(turn[0].at).toLocaleTimeString()} to ${new Date(end).toLocaleTimeString()}`}>{took}</span>}
      {ctx && 'ctx' in ctx && ctx.ctx ? <span>{pct(ctx.ctx)}</span> : null}
      {todo && <TodoRing todo={todo} />}
      {text && <CopyButton text={text} label="Copy the reply" />}
    </div>
  )
}

type Answer = { picked: number[]; other: string }
const typed = (a: Answer) => a.other.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()

/** The key presses, one per entry, that answer Claude Code's question menu; checked by hand against Claude Code 2.1.340. */
export function askKeys(qs: { options?: unknown; multiSelect?: unknown }[], answers: Answer[]): string[] {
  const keys: string[] = []
  qs.forEach((q, i) => {
    const n = Array.isArray(q.options) ? q.options.length : 0
    const text = typed(answers[i])
    // the menu adds "Type something else" after the options: its number opens a text field
    if (q.multiSelect !== true) keys.push(...(text ? [String(n + 1), text, '\r'] : [String(answers[i].picked[0] + 1)]))
    else {
      keys.push(...answers[i].picked.map((p) => String(p + 1)))
      // Enter after typed text moves to Next, so a second one leaves; otherwise → leaves the tab, or reaches Submit when it is the only question
      keys.push(...(text ? [String(n + 1), text, '\r', '\r'] : qs.length > 1 ? ['\x1b[C'] : ['\x1b[C', '\r']))
    }
  })
  // several questions end on a review tab whose first choice is Submit answers
  if (qs.length > 1) keys.push('1')
  return keys
}

type Prompt = { question: string; options: { key: string; label: string }[] }
const OPTION = /^(\s*)(?:❯\s*)?(\d)\.\s+(.*\S)/

/** The numbered menu at the foot of the terminal, such as Claude Code's "Do you want to proceed?"; its options vary by tool and settings. */
export function promptIn(screen: string[]): Prompt | undefined {
  const last = screen.findLastIndex((l) => OPTION.test(l))
  // the question sits just above the options; a numbered list further up is something else
  const q = screen.slice(0, last).findLastIndex((l) => l.trim().endsWith('?') && !OPTION.test(l))
  if (last < 0 || q < 0 || last - q > 12) return
  const options: Prompt['options'] = []
  let indent = 0
  for (const l of screen.slice(q + 1)) {
    const m = OPTION.exec(l)
    if (m) {
      options.push({ key: m[2], label: m[3] })
      indent = m[1].length
    } else if (options.length && l.trim() && l.search(/\S/) > indent + 2) options[options.length - 1].label += ' ' + l.trim()
    // a wrapped label is indented past its number; the hint line under the menu is not
    else if (options.length) break
  }
  return options.length ? { question: screen[q].trim(), options } : undefined
}

/** Whether Claude Code's input box shows, a line starting with ❯ under a rule; a panel such as /usage or /config hides it. */
export const inputIn = (screen: string[]) => screen.some((l, i) => l.startsWith('❯') && /^─{20}/.test(screen[i - 1] ?? ''))

export type Limit = { label: string; used: number; resets?: string }

/** The limits on Claude Code's /usage panel: a name, a bar ending in "N% used", then when it resets. */
export function usageIn(screen: string[]): Limit[] {
  const out: Limit[] = []
  screen.forEach((l, i) => {
    const m = /(\d+)% used\s*$/.exec(l)
    const label = screen.slice(0, i).findLast((x) => x.trim())?.trim()
    const resets = screen.slice(i + 1).find((x) => x.trim())?.trim()
    if (m && label) out.push({ label, used: Number(m[1]), resets: resets?.startsWith('Resets') ? resets : undefined })
  })
  return out
}

// a permission menu read off the terminal, answered by its option's number
function Permission({ prompt, onTerminal }: { prompt: Prompt; onTerminal: () => void }) {
  const a = useContext(ActsContext)
  const [sent, setSent] = useState(false)
  return (
    <div class="ask">
      <div class="ask-eyebrow">Claude Code needs your permission</div>
      <div class="ask-q">
        <p>{prompt.question}</p>
        <div class="ask-opts">
          {prompt.options.map((o) => (
            <button key={o.key} disabled={sent} onClick={() => (setSent(true), a.keys(o.key))}>
              <b>{o.label}</b>
            </button>
          ))}
        </div>
      </div>
      <div class="ask-actions">
        <button class="secondary" onClick={onTerminal}>
          Answer in the terminal
        </button>
      </div>
    </div>
  )
}

// a question Claude Code asks with its menu, answered here by typing the menu's keys into the terminal
function Question({ t }: { t: Tool }) {
  const a = useContext(ActsContext)
  const qs: any[] = Array.isArray(t.input.questions) ? t.input.questions : []
  const [answers, setAnswers] = useState<Answer[]>(() => qs.map(() => ({ picked: [], other: '' })))
  const [sent, setSent] = useState(false)
  const set = (qi: number, f: (x: Answer) => Answer) => setAnswers((all) => all.map((x, i) => (i === qi ? f(x) : x)))
  const submit = async (final: Answer[]) => {
    setSent(true)
    // the menu drops keys that come faster than it redraws
    for (const k of askKeys(qs, final)) {
      a.keys(k)
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  const ready = answers.every((x) => x.picked.length > 0 || typed(x) !== '')
  // a lone single-choice question needs no Send: the click is the answer
  const instant = qs.length === 1 && qs[0]?.multiSelect !== true
  const pick = (qi: number, i: number, multi: boolean) => {
    if (instant) return void submit([{ picked: [i], other: '' }])
    set(qi, (x) => (multi ? { ...x, picked: x.picked.includes(i) ? x.picked.filter((p) => p !== i) : [...x.picked, i] } : { picked: [i], other: '' }))
  }
  return (
    <div class="ask">
      <div class="ask-eyebrow">Your input is needed</div>
      {qs.map((q, qi) => {
        const multi = q?.multiSelect === true
        return (
          <div key={qi} class="ask-q" role="group" aria-label={str(q?.header) || str(q?.question)}>
            {q?.header && <div class="ask-head">{str(q.header)}</div>}
            <p>{str(q?.question)}</p>
            <div class="ask-opts">
              {(Array.isArray(q?.options) ? q.options : []).map((o: any, i: number) => (
                <button key={i} class={answers[qi].picked.includes(i) ? 'on' : ''} aria-pressed={answers[qi].picked.includes(i)} disabled={sent} onClick={() => pick(qi, i, multi)}>
                  <b>{str(o?.label)}</b>
                  {o?.description && <span>{str(o.description)}</span>}
                </button>
              ))}
              <input
                value={answers[qi].other}
                disabled={sent}
                placeholder={multi ? 'Something else (optional)' : 'Something else'}
                aria-label="Something else"
                onInput={(e) => {
                  const other = e.currentTarget.value
                  set(qi, (x) => ({ picked: multi || !other.trim() ? x.picked : [], other }))
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && ready && !sent) submit(answers)
                }}
              />
            </div>
            {multi && <div class="ask-note">Pick as many as you like.</div>}
          </div>
        )
      })}
      <div class="ask-actions">
        {(!instant || typed(answers[0]) !== '') && (
          <button disabled={!ready || sent} onClick={() => submit(answers)}>
            {sent ? 'Sending…' : 'Send answers'}
          </button>
        )}
        <button class="secondary" onClick={a.terminal}>
          Answer in the terminal
        </button>
      </div>
    </div>
  )
}

const Entry = memo(function Entry({ it, media, live = false }: { it: Item; media?: string; live?: boolean }) {
  const a = useContext(ActsContext)
  const shown = media?.split('\n').map((m) => <Media key={m} path={m} />)
  if (it.kind === 'user')
    return (
      <div class="msg user">
        <div class="bubble">
          {it.images.map((src, n) => (
            <img key={n} src={src} alt="" class="zoomable" />
          ))}
          {it.text && (
            <Fold text={it.text}>
              <div class="said">{linked(it.text)}</div>
            </Fold>
          )}
        </div>
        {it.text && (
          <div class="msg-acts">
            <CopyButton text={it.text} />
            <button class="act" title="Reuse prompt" aria-label="Reuse prompt" onClick={() => a.reuse(it.text)}>
              <Icon name="reply" />
            </button>
          </div>
        )}
      </div>
    )
  if (it.kind === 'text')
    return (
      <>
        <div class="msg">
          <Markdown text={it.text} />
        </div>
        {shown}
      </>
    )
  if (it.kind === 'note')
    return it.more ? (
      <details class="msg note compact">
        <summary>{it.text} Show the summary</summary>
        <Markdown text={it.more} dense />
      </details>
    ) : (
      <div class="msg note">
        <Fold text={it.text}>
          <pre>{it.text}</pre>
        </Fold>
      </div>
    )
  if (isTool(it) && asks(it)) return <Question t={it} />
  if (it.kind === 'tool' || it.kind === 'thinking')
    return (
      <>
        <Step it={it} live={live} />
        {shown}
      </>
    )
  return <div class={`msg ${it.kind === 'limit' ? 'limit' : 'error'}`}>{linked(it.text)}</div>
})

const DOING: Record<Kind, string> = {
  shell: 'Running a command',
  file: 'Reading',
  search: 'Searching',
  web: 'Searching the web',
  mcp: 'Calling a tool',
  agent: 'Subagent running',
  todo: 'Planning',
  tool: 'Using a tool',
}

/** What Claude Code is doing in a turn still going, and since when. */
export function doing(turn: Item[]): { label: string; since: number } {
  const open = turn.findLast((x): x is Tool => isTool(x) && !x.result)
  if (open)
    return {
      label: EDITS.includes(open.name) ? 'Editing' : DOING[toolKind(open.name)],
      since: open.at,
    }
  const last = turn[turn.length - 1]
  return {
    label: last?.kind === 'thinking' ? 'Thinking' : 'Working',
    since: turn[0]?.at ?? Date.now(),
  }
}

const STARTERS = ['Explain what this project does and how it is laid out', 'Review my uncommitted changes', 'Find a bug and fix it', 'Write tests for the latest change']

// the end of a long transcript that the view starts from
const TAIL = 8 << 20
const timeOf = (t: number) =>
  new Date(t).toLocaleString(undefined, {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })

/**
 * A Claude Code tab as a conversation, read from the transcript Claude Code writes as it works; what is sent here is
 * typed into the tab's terminal. When it stops at a usage limit, it carries on once the limit resets.
 */
export function Chat(p: {
  be: Backend
  id: string
  look: string
  shown: boolean
  focus: boolean
  busy: boolean
  /** text to put in the box, such as a prompt the app wrote */
  draft?: { id: number; text: string }
  /** types the text into Claude Code and presses Return; false when the terminal is not there yet */
  send: (text: string) => boolean
  /** sends keys to Claude Code as they are, such as Escape to stop */
  keys: (data: string) => void
  /** the terminal rows on show, where Claude Code draws its permission menu */
  screen: () => string[]
  /** opens one of the folder's files in the app */
  openFile: (path: string) => void
  onTerminal: () => void
  onFocused: () => void
  onDrafted: () => void
}) {
  const [log, setLog] = useState<{ talk: Talk; cut: boolean }>({
    talk: NO_TALK,
    cut: false,
  })
  const [text, setText] = useState('')
  const [zoom, setZoom] = useState<string>()
  const [files, setFiles] = useState<string[]>()
  const [queued, setQueued] = useState<{ text: string; at: number }[]>([])
  const [images, setImages] = useState(0)
  const [away, setAway] = useState(false)
  const [now, setNow] = useState(Date.now())
  const scroller = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  const stick = useRef(true)
  const latest = useRef(p)
  latest.current = p
  const kick = useRef(() => {})

  // Read as Claude Code writes, every second while it shows and now and then behind other tabs, to see a usage limit.
  useEffect(() => {
    let gone = false
    let busy = false
    let from = -TAIL
    let conversation: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (busy) return
      busy = true
      clearTimeout(timer)
      try {
        for (;;) {
          const asked = from
          const r = await latest.current.be.agentLog!(latest.current.id, asked)
          if (gone) return
          // the tab has not started yet
          if (!r) break
          // /clear or /resume moved Claude Code to another conversation, which is read from its end
          if (conversation !== undefined && r.id !== conversation) {
            conversation = r.id
            from = -TAIL
            continue
          }
          conversation = r.id
          // a transcript shorter than where the last read ended was written again from the start
          const fresh = asked < 0 || r.size < asked
          if (fresh || r.text)
            setLog((l) => ({
              talk: addLines(fresh ? NO_TALK : l.talk, r.text),
              cut: fresh ? asked < 0 && r.size > TAIL : l.cut,
            }))
          from = r.next
          if (r.next >= r.size || r.next === asked) break
        }
      } catch {
      } finally {
        busy = false
      }
      if (!gone) timer = setTimeout(tick, latest.current.shown ? 1000 : 10000)
    }
    kick.current = tick
    tick()
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (p.shown) kick.current()
  }, [p.shown])

  const talk = log.talk
  const items = talk.items

  // the folder's files, for the paths in replies and the @ menu, read once the chat shows and again after each turn
  const loadFiles = () =>
    p.be
      .files()
      .then(setFiles)
      .catch(() => setFiles([]))
  useEffect(() => {
    if (p.shown && (!files || !p.busy)) loadFiles()
  }, [p.shown, p.busy])
  const fileSet = useMemo(() => new Set(files), [files])

  const acts = useMemo<Acts>(
    () => ({
      be: p.be,
      look: p.look,
      fileOf: (code) => fileIn(fileSet, code),
      open: (path) => latest.current.openFile(path),
      reuse: (t) => {
        setText(t)
        box.current?.focus()
      },
      keys: (d) => latest.current.keys(d),
      terminal: () => latest.current.onTerminal(),
    }),
    [fileSet, p.look],
  )

  // follows the end unless the person scrolled up to read
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [log, p.shown, queued])

  useEffect(() => {
    if (!p.focus) return
    box.current?.focus()
    p.onFocused()
  }, [p.focus])

  useEffect(() => {
    if (!p.draft) return
    setText(p.draft.text)
    box.current?.focus()
    p.onDrafted()
  }, [p.draft?.id])

  // the clock for the live line, while Claude Code works where it can be seen
  useEffect(() => {
    if (!p.busy || !p.shown) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [p.busy, p.shown])

  // what was sent while Claude Code worked waits until it shows up in the conversation, or the work ends
  useEffect(() => {
    if (!p.busy) setQueued([])
  }, [p.busy])
  useEffect(() => {
    setQueued((q) => q.filter((x) => !items.some((u) => u.kind === 'user' && u.at >= x.at - 2000 && u.text.trim() === x.text.trim())))
  }, [items])

  // A usage limit as the last thing said. It carries on after the reset (see `due`) if this tab saw the limit before then,
  // not for a conversation opened long after.
  const media = useMemo(() => mediaAt(items), [items])
  const last = items[items.length - 1]
  const limit = last?.kind === 'limit' ? last : undefined
  const at = limit && resetAt(limit.text, limit.at)
  // the person's own choice for this limit, which overrides the default
  const [want, setWant] = useState<{ key: string; on: boolean }>()
  const tries = useRef({ key: '', early: false, n: 0, at: 0 })
  if (limit && tries.current.key !== limit.key)
    tries.current = {
      key: limit.key,
      early: at !== undefined && Date.now() < at,
      n: 0,
      at: 0,
    }
  const auto = !!limit && at !== undefined && (want?.key === limit.key ? want.on : tries.current.early)
  useEffect(() => {
    if (!auto || at === undefined) return
    const check = () => {
      const t = tries.current
      const now = Date.now()
      if (!due(t, at, now)) return
      t.n++
      t.at = now
      latest.current.send('continue')
    }
    check()
    // a timer that also wakes after the computer slept through the reset
    const timer = setInterval(check, 5000)
    return () => clearInterval(timer)
  }, [auto, at])

  // A panel such as /usage or /config takes the keys meant for the input box, so Escape closes it first, once more for
  // each level it has; not when a tool waits on an answer, where Escape would say no.
  const ready = async (then: () => void) => {
    for (let n = 0; n < 3; n++) {
      const screen = latest.current.screen()
      if (!screen.some((l) => l.trim()) || inputIn(screen) || (last && isTool(last) && !last.result)) break
      latest.current.keys('\x1b')
      await new Promise((r) => setTimeout(r, 300))
    }
    then()
  }

  // the limits from Claude Code's /usage panel, which is closed once read
  const [limits, setLimits] = useState<Limit[]>()
  const showUsage = () =>
    ready(async () => {
      if (!latest.current.send('/usage')) return
      // the panel fetches the numbers, so it is read until two looks agree
      let seen = ''
      for (let n = 0; n < 30; n++) {
        await new Promise((r) => setTimeout(r, 200))
        const screen = latest.current.screen()
        const rows = usageIn(screen)
        const now = JSON.stringify(rows)
        // the panel hides the input box; without that, the numbers are Claude's own words and Escape would stop it
        if (rows.length && now === seen && !inputIn(screen)) {
          latest.current.keys('\x1b')
          stick.current = true
          return setLimits(rows)
        }
        seen = now
      }
      latest.current.onTerminal()
    })

  const send = (raw: string) => {
    const msg = raw.startsWith('/') ? raw.trim() : raw
    setLimits(undefined)
    if (msg !== '/usage') return ready(() => typeIn(msg))
    setText('')
    showUsage()
  }
  const typeIn = (msg: string) => {
    if (!p.send(msg)) return
    if (p.busy && msg.trim()) setQueued((q) => [...q, { text: msg, at: Date.now() }])
    setText('')
    setImages(0)
    stick.current = true
    if (BUILTIN.some((c) => c.term && msg === `/${c.name}`)) p.onTerminal()
  }

  // Claude Code's own keys for its queue: ctrl+x ctrl+s sends it now; ↑ takes it all back into its input, where each ctrl+u
  // clears a line or joins an empty one to the line above
  const steer = () => {
    p.keys('\x18')
    setTimeout(() => latest.current.keys('\x13'), 100)
  }
  const editQueued = async () => {
    const all = queued.map((q) => q.text).join('\n')
    setQueued([])
    setText((t) => [all, t].filter(Boolean).join('\n'))
    box.current?.focus()
    for (const k of ['\x1b[A', ...Array(2 * all.split('\n').length + 1).fill('\x15')]) {
      latest.current.keys(k)
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  // an effort picked here shows until Claude Code replies with it
  const [chosen, setChosen] = useState<{ effort: string; replies: number }>()
  const effort = chosen && chosen.replies === talk.replies ? chosen.effort : talk.effort
  const history = useMemo(() => items.flatMap((x) => (x.kind === 'user' && x.text ? [x.text] : [])).filter((t, i, all) => t !== all[i - 1]), [items])

  const laid = useMemo(() => blocks(items, p.busy), [items, p.busy])
  const turnStart = items.findLastIndex((x) => x.kind === 'user')
  const turn = items.slice(Math.max(0, turnStart))
  const live = p.busy ? doing(turn) : undefined
  const todo = p.busy ? todosIn(turn) : undefined
  const asking = !p.busy && !!last && isTool(last) && !last.result && !asks(last)
  // the terminal draws its menu a moment after the transcript names the tool, and nothing tells the chat when
  const [prompt, setPrompt] = useState<Prompt>()
  useEffect(() => {
    if (!asking) return setPrompt(undefined)
    const read = () =>
      setPrompt((was) => {
        const now = promptIn(latest.current.screen())
        return JSON.stringify(now) === JSON.stringify(was) ? was : now
      })
    read()
    const t = setInterval(read, 500)
    return () => clearInterval(t)
  }, [asking])

  return (
    <ActsContext.Provider value={acts}>
      <div class="chat" hidden={!p.shown}>
        <div
          class="chat-log"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
            setAway(!stick.current)
          }}
          onClick={(e) => {
            const el = e.target as HTMLElement
            const img = el.closest('img.zoomable') as HTMLImageElement | null
            if (img) return setZoom(img.src)
            const copy = el.closest('.code-copy')
            if (copy) {
              navigator.clipboard.writeText(copy.closest('.code')?.querySelector('pre')?.textContent ?? '').then(() => {
                copy.classList.add('done')
                setTimeout(() => copy.classList.remove('done'), 1500)
              })
              return
            }
            const path = (el.closest('code.path') as HTMLElement | null)?.dataset.path
            if (path) p.openFile(path)
          }}
        >
          <div class="chat-inner">
            {log.cut && <div class="msg note">Older messages are not shown.</div>}
            {!items.length && (
              <div class="chat-empty">
                <p>Ask Claude Code something below. The terminal button above shows the same conversation as Claude Code draws it.</p>
                <div class="starters">
                  {STARTERS.map((s) => (
                    <button
                      key={s}
                      onClick={() => {
                        setText(s)
                        box.current?.focus()
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {laid.map((b, n) =>
              b.kind === 'item' ? (
                <Entry key={b.it.key} it={b.it} media={media.get(b.it.key)} live={p.busy && n === laid.length - 1} />
              ) : b.kind === 'steps' ? (
                <Fragment key={b.key}>
                  <Steps steps={b.steps} live={p.busy && n === laid.length - 1} />
                  {b.steps.map((s) =>
                    media
                      .get(s.key)
                      ?.split('\n')
                      .map((m) => <Media key={m} path={m} />),
                  )}
                </Fragment>
              ) : (
                <TurnEnd key={b.key} turn={b.turn} />
              ),
            )}
            {live && (
              <div class="chat-working">
                <Icon name="loading" />
                <span>{[live.label, span(now - live.since)].filter(Boolean).join(' · ')}</span>
                {todo && <TodoRing todo={todo} />}
              </div>
            )}
            {asking && prompt && <Permission key={JSON.stringify(prompt)} prompt={prompt} onTerminal={p.onTerminal} />}
            {asking && !prompt && (
              <div class="chat-banner">
                Claude Code may be asking you something in the terminal.
                <button class="secondary" onClick={p.onTerminal}>
                  Answer in the terminal
                </button>
              </div>
            )}
            {limits && (
              <div class="ask">
                <div class="ask-eyebrow">Plan usage</div>
                {limits.map((l) => (
                  <div key={l.label} class="usage-row">
                    <div class="usage-head">
                      <b>{l.label}</b>
                      <span>{l.used}% used</span>
                    </div>
                    <div class="usage-bar" role="progressbar" aria-label={l.label} aria-valuenow={l.used} aria-valuemin={0} aria-valuemax={100}>
                      <i style={{ width: `${Math.min(100, l.used)}%` }} />
                    </div>
                    {l.resets && <div class="usage-resets">{l.resets}</div>}
                  </div>
                ))}
                <div class="ask-actions">
                  <button class="secondary" onClick={() => setLimits(undefined)}>
                    Close
                  </button>
                  <button class="secondary" onClick={() => ready(() => p.send('/usage') && p.onTerminal())}>
                    More in the terminal
                  </button>
                </div>
              </div>
            )}
            {limit && (
              <div class="chat-banner">
                {at === undefined
                  ? 'Claude Code stopped at a usage limit.'
                  : auto
                    ? `Claude Code stopped at a usage limit. It carries on by itself at ${timeOf(at + 60_000)}.`
                    : Date.now() < at
                      ? `Claude Code stopped at a usage limit, which resets ${timeOf(at)}.`
                      : `The usage limit reset ${timeOf(at)}.`}
                {auto ? (
                  <button class="secondary" onClick={() => setWant({ key: limit.key, on: false })}>
                    Don't carry on
                  </button>
                ) : (
                  at !== undefined &&
                  Date.now() < at && (
                    <button class="secondary" onClick={() => setWant({ key: limit.key, on: true })}>
                      Carry on when it resets
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        </div>
        {away && (
          <button
            class="jump"
            title="Jump to the end"
            aria-label="Jump to the end"
            onClick={() => {
              const el = scroller.current
              if (el) el.scrollTop = el.scrollHeight
            }}
          >
            <Icon name="arrow-down" />
          </button>
        )}
        <ChatInput
          be={p.be}
          box={box}
          text={text}
          setText={setText}
          busy={p.busy}
          model={talk.model}
          effort={effort}
          context={talk.context}
          cost={talk.cost}
          files={files}
          loadFiles={loadFiles}
          history={history}
          queued={queued.map((q) => q.text)}
          onSendNow={steer}
          onEditQueued={editQueued}
          images={images}
          onSend={send}
          onStop={() => p.keys('\x1b')}
          onModel={(m) => ready(() => p.send(`/model ${m}`))}
          onEffort={(e) => ready(() => p.send(`/effort ${e}`) && setChosen({ effort: e, replies: talk.replies }))}
          onImage={() => {
            p.keys('\x16')
            setImages((n) => n + 1)
          }}
          onUsage={showUsage}
        />
        {zoom && <Zoom src={zoom} alt="" onClose={() => setZoom(undefined)} />}
      </div>
    </ActsContext.Provider>
  )
}
