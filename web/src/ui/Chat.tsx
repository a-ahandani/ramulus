import { memo } from 'preact/compat'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { ComponentChildren, JSX } from 'preact'
import type { Backend } from '../git/backend'
import { Icon, webUrl } from './bits'
import { Zoom, markdown } from './PrView'

/** What a tool gave back. */
interface Result {
  text: string
  images: string[]
  error: boolean
}

/** What a Claude Code conversation shows, one entry for each thing said or done. */
export type Item =
  | { kind: 'user'; key: string; text: string; images: string[] }
  | { kind: 'text' | 'thinking' | 'note'; key: string; text: string }
  | { kind: 'tool'; key: string; id: string; name: string; input: Record<string, unknown>; result?: Result }
  | { kind: 'error' | 'limit'; key: string; text: string; time: number }

// the pictures a page may show from a transcript, which holds them as base64
const IMAGE = /^image\/(png|jpeg|gif|webp)$/
const image = (b: any) => (b?.type === 'image' && b.source?.type === 'base64' && IMAGE.test(b.source.media_type) && typeof b.source.data === 'string' ? `data:${b.source.media_type};base64,${b.source.data}` : undefined)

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
  if (text.startsWith('<command-name>')) return { kind: 'user', text: `${tag(text, 'command-name')} ${tag(text, 'command-args')}`.trim() }
  if (text.startsWith('<bash-input>')) return { kind: 'user', text: `! ${tag(text, 'bash-input')}` }
  if (text.startsWith('<local-command-stdout>')) return (text = tag(text, 'local-command-stdout')) ? { kind: 'note', text } : undefined
  if (text.startsWith('<bash-stdout>')) return (text = [tag(text, 'bash-stdout'), tag(text, 'bash-stderr')].filter(Boolean).join('\n')) ? { kind: 'note', text } : undefined
  if (text.startsWith('[Request interrupted by user')) return { kind: 'note', text: 'Interrupted.' }
  if (text.startsWith('<') || !text.trim()) return undefined
  return { kind: 'user', text }
}

const LIMIT = /^(You['’]ve hit your .*limit|Claude AI usage limit reached)/i

/** The conversation with the transcript lines in `text` added, as Claude Code writes them; `items` stays as it was. */
export function addLines(items: Item[], text: string): Item[] {
  let out = items
  const own = () => (out === items ? (out = [...items]) : out)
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
    if (o.type === 'user' && o.message?.role === 'user') {
      if (o.isCompactSummary) {
        own().push({ kind: 'note', key, text: 'The conversation was compacted.' })
        continue
      }
      const c = o.message.content
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type !== 'tool_result') continue
        const i = out.findLastIndex((x) => x.kind === 'tool' && x.id === b.tool_use_id)
        if (i >= 0) own()[i] = { ...(out[i] as Item & { kind: 'tool' }), result: { ...content(b.content), error: b.is_error === true } }
      }
      const { text, images } = content(c)
      const s = said(text)
      if (s?.kind === 'note') own().push({ kind: 'note', key, text: s.text })
      else if (s || images.length) own().push({ kind: 'user', key, text: s?.text ?? '', images })
    } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      const time = Date.parse(o.timestamp) || 0
      o.message.content.forEach((b: any, i: number) => {
        const k = `${key}:${i}`
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) own().push(o.isApiErrorMessage ? { kind: LIMIT.test(b.text) ? 'limit' : 'error', key: k, text: b.text, time } : { kind: 'text', key: k, text: b.text })
        else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) own().push({ kind: 'thinking', key: k, text: b.thinking })
        else if (b?.type === 'tool_use' && typeof b.id === 'string') own().push({ kind: 'tool', key: k, id: b.id, name: String(b.name ?? 'Tool'), input: b.input && typeof b.input === 'object' ? b.input : {} })
      })
    } else if (o.type === 'system' && o.subtype === 'compact_boundary') own().push({ kind: 'note', key, text: 'The conversation was compacted.' })
  }
  return out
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
  const opts = { hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' } as const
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

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g

// plain text with its web addresses as links
function linked(text: string) {
  const out: (string | JSX.Element)[] = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    out.push(text.slice(last, m.index), <a href={webUrl(m[0])} target="_blank" rel="noreferrer">{m[0]}</a>)
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out
}

// long text shows its start, and all of it on request
function Fold(p: { text: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false)
  if (p.text.length < 1500 && p.text.split('\n').length <= 12) return <>{p.children}</>
  return (
    <div class={`fold ${open ? 'open' : ''}`}>
      {p.children}
      <button class="fold-more" onClick={() => setOpen(!open)}>
        {open ? 'Show less' : 'Show more'}
      </button>
    </div>
  )
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const firstLine = (s: string) => s.trim().split('\n')[0]

/** The one line a tool call shows while folded. */
export function toolLine(name: string, i: Record<string, unknown>): string {
  const path = str(i.file_path) || str(i.notebook_path) || str(i.path)
  if (name === 'Bash') return firstLine(str(i.command))
  if (name === 'Task' || name === 'Agent') return str(i.description)
  if (name === 'TodoWrite') return 'Updated the to-do list'
  const first = [str(i.pattern), path, str(i.url), str(i.query), str(i.description), str(i.prompt)].find(Boolean) ?? Object.values(i).find((v) => typeof v === 'string')
  return firstLine(str(first))
}

// shortcut: a result longer than this shows its start only; page it if people need the rest here rather than in the terminal
const RESULT_MAX = 20000

function ToolBody({ t }: { t: Item & { kind: 'tool' } }) {
  const i = t.input
  const edits = t.name === 'MultiEdit' && Array.isArray(i.edits) ? i.edits : t.name === 'Edit' ? [i] : []
  const todos = t.name === 'TodoWrite' && Array.isArray(i.todos) ? i.todos : undefined
  const r = t.result
  return (
    <div class="tool-body">
      {edits.length > 0 ? (
        edits.map((e: any, n: number) => (
          <pre key={n} class="tool-diff">
            {str(e?.old_string)
              .split('\n')
              .map((l, k) => <div key={`o${k}`} class="del">{`- ${l}`}</div>)}
            {str(e?.new_string)
              .split('\n')
              .map((l, k) => <div key={`n${k}`} class="ins">{`+ ${l}`}</div>)}
          </pre>
        ))
      ) : todos ? (
        <ul class="todos">
          {todos.map((x: any, n: number) => (
            <li key={n} class={str(x?.status)}>
              <Icon name={x?.status === 'completed' ? 'pass-filled' : x?.status === 'in_progress' ? 'circle-large-filled' : 'circle-large'} />
              {str(x?.content)}
            </li>
          ))}
        </ul>
      ) : t.name === 'Write' ? (
        <pre>{str(i.content)}</pre>
      ) : t.name === 'Bash' ? (
        <pre>{str(i.command)}</pre>
      ) : (
        <pre>{JSON.stringify(i, null, 2)}</pre>
      )}
      {r && (r.text || r.images.length > 0) && (
        <div class={`tool-result ${r.error ? 'error' : ''}`}>
          {r.text && <pre>{r.text.length > RESULT_MAX ? `${r.text.slice(0, RESULT_MAX)}\n…` : r.text}</pre>}
          {r.images.map((src, n) => <img key={n} src={src} alt="" class="zoomable" />)}
        </div>
      )}
    </div>
  )
}

const Entry = memo(function Entry({ it }: { it: Item }) {
  const html = useMemo(() => (it.kind === 'text' ? markdown(it.text) : ''), [it])
  if (it.kind === 'user')
    return (
      <div class="msg user">
        {it.images.map((src, n) => <img key={n} src={src} alt="" class="zoomable" />)}
        {it.text && (
          <Fold text={it.text}>
            <div class="said">{linked(it.text)}</div>
          </Fold>
        )}
      </div>
    )
  if (it.kind === 'text') return <div class="msg md" dangerouslySetInnerHTML={{ __html: html }} />
  if (it.kind === 'note')
    return (
      <div class="msg note">
        <Fold text={it.text}>
          <pre>{it.text}</pre>
        </Fold>
      </div>
    )
  if (it.kind === 'thinking')
    return (
      <details class="msg tool thinking">
        <summary>
          <Icon name="lightbulb" />
          <b>Thinking</b>
        </summary>
        <div class="tool-body">
          <pre>{it.text}</pre>
        </div>
      </details>
    )
  if (it.kind === 'tool')
    return (
      <details class={`msg tool ${it.result?.error ? 'failed' : ''}`}>
        <summary>
          <Icon name={!it.result ? 'loading' : it.result.error ? 'error' : 'tools'} />
          <b>{it.name}</b>
          <span class="line">{toolLine(it.name, it.input)}</span>
        </summary>
        <ToolBody t={it} />
      </details>
    )
  return <div class="msg error">{linked(it.text)}</div>
})

// the end of a long transcript that the view starts from
const TAIL = 8 << 20
const timeOf = (t: number) => new Date(t).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

/**
 * A Claude Code tab as a conversation, read from the transcript Claude Code writes as it works; what is sent here is
 * typed into the tab's terminal. When it stops at a usage limit, it carries on once the limit resets.
 */
export function Chat(p: {
  be: Backend
  id: string
  shown: boolean
  focus: boolean
  busy: boolean
  /** text to put in the box, such as a prompt the app wrote */
  draft?: { id: number; text: string }
  /** types the text into Claude Code and presses Return; false when the terminal is not there yet */
  send: (text: string) => boolean
  /** presses Escape in Claude Code, which stops what it is doing */
  stop: () => void
  onTerminal: () => void
  onFocused: () => void
  onDrafted: () => void
}) {
  const [log, setLog] = useState<{ items: Item[]; cut: boolean }>({ items: [], cut: false })
  const [text, setText] = useState('')
  const [zoom, setZoom] = useState<string>()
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
          if (fresh || r.text) setLog((l) => ({ items: addLines(fresh ? [] : l.items, r.text), cut: fresh ? asked < 0 && r.size > TAIL : l.cut }))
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

  // follows the end unless the person scrolled up to read
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [log, p.shown])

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

  // A usage limit as the last thing said. It carries on after the reset (see `due`) if this tab saw the limit before then,
  // not for a conversation opened long after.
  const last = log.items[log.items.length - 1]
  const limit = last?.kind === 'limit' ? last : undefined
  const at = limit && resetAt(limit.text, limit.time)
  // the person's own choice for this limit, which overrides the default
  const [want, setWant] = useState<{ key: string; on: boolean }>()
  const tries = useRef({ key: '', early: false, n: 0, at: 0 })
  if (limit && tries.current.key !== limit.key) tries.current = { key: limit.key, early: at !== undefined && Date.now() < at, n: 0, at: 0 }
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

  const submit = () => {
    if (!text.trim() || !p.send(text)) return
    setText('')
    stick.current = true
  }

  const asking = !p.busy && last?.kind === 'tool' && !last.result

  return (
    <div class="chat" hidden={!p.shown}>
      <div
        class="chat-log"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
        onClick={(e) => {
          const img = (e.target as HTMLElement).closest('img.zoomable') as HTMLImageElement | null
          if (img) setZoom(img.src)
        }}
      >
        <div class="chat-inner">
          {log.cut && <div class="msg note">Older messages are not shown.</div>}
          {!log.items.length && <div class="chat-empty">Ask Claude Code something below. The terminal button above shows the same conversation as Claude Code draws it.</div>}
          {log.items.map((it) => (
            <Entry key={it.key} it={it} />
          ))}
          {p.busy && (
            <div class="chat-working">
              <Icon name="loading" /> Working…
            </div>
          )}
          {asking && (
            <div class="chat-banner">
              Claude Code may be asking you something in the terminal.
              <button class="secondary" onClick={p.onTerminal}>
                Answer in the terminal
              </button>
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
      <div class="chat-input">
        <textarea
          ref={box}
          rows={Math.min(8, Math.max(1, text.split('\n').length))}
          placeholder="Message Claude Code (Enter sends, Shift+Enter adds a line)"
          aria-label="Message Claude Code"
          value={text}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {p.busy ? (
          <button class="icon" title="Stop (Escape in Claude Code)" aria-label="Stop" onClick={p.stop}>
            <Icon name="debug-stop" />
          </button>
        ) : (
          <button class="icon" title="Send" aria-label="Send" disabled={!text.trim()} onClick={submit}>
            <Icon name="send" />
          </button>
        )}
      </div>
      {zoom && <Zoom src={zoom} alt="" onClose={() => setZoom(undefined)} />}
    </div>
  )
}
