import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { RefObject } from 'preact'
import type { Backend } from '../git/backend'
import { Icon, tokenCount } from './bits'

/** A command the box offers after /; `term` ones open a screen in the terminal when sent bare. */
export interface Slash {
  name: string
  description: string
  from?: string
  term?: boolean
}

// Claude Code's own commands that people reach for
export const BUILTIN: Slash[] = [
  { name: 'clear', description: 'Start a new conversation' },
  {
    name: 'compact',
    description: 'Summarise the conversation to free up context',
  },
  { name: 'model', description: 'Choose the model', term: true },
  { name: 'effort', description: 'Choose how hard Claude thinks', term: true },
  { name: 'usage', description: "Your plan's usage limits", term: true },
  { name: 'context', description: 'What fills the context' },
  { name: 'cost', description: 'What this conversation cost' },
  {
    name: 'resume',
    description: 'Go back to an earlier conversation',
    term: true,
  },
  {
    name: 'rewind',
    description: 'Go back to an earlier point in this one',
    term: true,
  },
  { name: 'review', description: 'Review a pull request' },
  { name: 'init', description: 'Write a CLAUDE.md for this folder' },
  { name: 'memory', description: "Edit Claude's memory files", term: true },
  { name: 'agents', description: 'Manage subagents', term: true },
  { name: 'mcp', description: 'Manage MCP servers', term: true },
  { name: 'plugin', description: 'Manage plugins', term: true },
  { name: 'permissions', description: 'Tool permissions', term: true },
  { name: 'hooks', description: 'Hooks', term: true },
  { name: 'config', description: 'Settings', term: true },
  { name: 'status', description: 'Version, model and account', term: true },
  { name: 'export', description: 'Save the conversation', term: true },
  { name: 'doctor', description: 'Check the installation', term: true },
  { name: 'help', description: 'Help', term: true },
]

/** The commands that match what follows the / : the one named exactly, then those starting with it, then the rest. */
export function slashMatches(all: Slash[], typed: string): Slash[] {
  const q = typed.toLowerCase()
  const seen = new Set<string>()
  const hits = all.filter((c) => !seen.has(c.name) && seen.add(c.name) && c.name.toLowerCase().includes(q))
  const rank = (c: Slash) => (c.name.toLowerCase() === q ? 0 : c.name.toLowerCase().startsWith(q) ? 1 : 2)
  return hits.sort((a, b) => rank(a) - rank(b))
}

/** The folder's files that match what follows an @: those whose name starts with it first, then any that hold it. */
export function fileMatches(files: string[], typed: string, max = 50): string[] {
  const q = typed.toLowerCase()
  const name = (f: string) => f.slice(f.lastIndexOf('/') + 1).toLowerCase()
  const first = files.filter((f) => name(f).startsWith(q))
  const rest = q ? files.filter((f) => !name(f).startsWith(q) && f.toLowerCase().includes(q)) : []
  return [...first, ...rest].slice(0, max)
}

export const MODELS = ['fable', 'opus', 'sonnet', 'haiku']
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
// shortcut: the window is taken as 200K unless the context is past it; read it from Claude Code if 1M models become usual
export const contextWindow = (ctx: number) => (ctx > 200_000 ? 1_000_000 : 200_000)

const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

// a button that opens a short list to choose from, as the model and effort pickers are
function Pick(p: { label: string; title: string; items: [string, string][]; value?: string; disabled: boolean; onPick: (v: string) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => ref.current?.contains(e.target as Node) || setOpen(false)
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])
  return (
    <div class="pick" ref={ref} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button class="cbtn wide" title={p.title} aria-haspopup="menu" aria-expanded={open} disabled={p.disabled} onClick={() => setOpen(!open)}>
        {p.label}
        <Icon name="chevron-down" />
      </button>
      {open && (
        <ul class="pick-menu" role="menu">
          {p.items.map(([v, label]) => (
            <li
              key={v}
              role="menuitemradio"
              aria-checked={v === p.value}
              class={v === p.value ? 'on' : ''}
              tabIndex={0}
              onClick={() => (setOpen(false), p.onPick(v))}
              onKeyDown={(e) => e.key === 'Enter' && (setOpen(false), p.onPick(v))}
            >
              {label}
              {v === p.value && <Icon name="check" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The box a Claude Code chat is typed into, as one card: the text, then attach, model and effort, and send or stop. / offers
 * commands and skills, @ the folder's files, and ↑ the earlier messages; what was sent while Claude Code works waits above.
 */
export function ChatInput(p: {
  be: Backend
  box: RefObject<HTMLTextAreaElement | null>
  text: string
  setText: (t: string) => void
  busy: boolean
  model?: string
  effort?: string
  context?: number
  cost?: number
  /** the folder's files, once read */
  files?: string[]
  loadFiles: () => void
  /** what was said before, oldest first, for ↑ */
  history: string[]
  queued: string[]
  onSendNow: () => void
  onEditQueued: () => void
  /** pictures pasted into Claude Code for the next message */
  images: number
  onSend: (text: string) => void
  onStop: () => void
  onModel: (m: string) => void
  onEffort: (e: string) => void
  onImage: () => void
  onUsage: () => void
}) {
  const { text, setText, box } = p
  const [caret, setCaret] = useState(0)
  const [cmds, setCmds] = useState<Slash[]>([])
  const [pick, setPick] = useState(0)
  const [menuOff, setMenuOff] = useState(false)
  const [back, setBack] = useState<number>()

  const slash = /^\/(\S*)$/.exec(text)?.[1]
  const at = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret))?.[1]
  const kind = menuOff ? undefined : slash !== undefined ? 'slash' : at !== undefined ? 'file' : undefined
  useEffect(() => {
    if (kind === 'slash')
      p.be
        .agentCommands?.()
        .then(setCmds)
        .catch(() => {})
    if (kind === 'file' && !p.files) p.loadFiles()
  }, [kind])
  const rows = useMemo(() => {
    if (kind === 'slash')
      return slashMatches([...BUILTIN, ...cmds], slash!)
        .slice(0, 50)
        .map((c) => ({
          key: c.name,
          name: `/${c.name}`,
          sub: c.description,
          badge: c.from ?? 'command',
          fill: `/${c.name} `,
        }))
    if (kind === 'file')
      return fileMatches(p.files ?? [], at!).map((f) => ({
        key: f,
        name: f.slice(f.lastIndexOf('/') + 1),
        sub: f,
        badge: '',
        fill: f,
      }))
    return []
  }, [kind, cmds, slash, at, p.files])
  const sel = Math.min(pick, rows.length - 1)
  const menu = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => menu.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }), [sel, rows])

  const put = (t: string, to = t.length) => {
    setText(t)
    setCaret(to)
    requestAnimationFrame(() => box.current?.setSelectionRange(to, to))
  }
  const complete = (fill: string) => {
    box.current?.focus()
    if (kind === 'slash') return put(fill)
    // the @word before the caret becomes @path
    const start = caret - at!.length - 1
    const head = `${text.slice(0, start)}@${fill} `
    put(head + text.slice(caret), head.length)
  }
  const submit = () => {
    if (!text.trim() && !p.images) return
    setBack(undefined)
    p.onSend(text)
  }
  const attach = () => {
    const head = `${text.slice(0, caret)}${caret && !/\s$/.test(text.slice(0, caret)) ? ' ' : ''}@`
    box.current?.focus()
    put(head + text.slice(caret), head.length)
    setMenuOff(false)
  }

  const family = MODELS.find((m) => p.model?.toLowerCase().startsWith(m))
  const size = contextWindow(p.context ?? 0)

  return (
    <div class="composer-wrap">
      {p.queued.length > 0 && (
        <div class="queue">
          {p.queued.map((q, n) => (
            <div key={n} class="queued" title="Claude Code reads it at its next step">
              <i class="queued-dot" />
              <span class="queued-label">Queued</span>
              <span class="queued-text">{q}</span>
              {n === p.queued.length - 1 && (
                <span class="queued-acts">
                  <button class="secondary" onClick={p.onEditQueued} title="Take it back into the box to change it">
                    Edit
                  </button>
                  <button class="primary" onClick={p.onSendNow} title="Stop the current step and send it now">
                    Send now
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      <div class="composer">
        {rows.length > 0 && (
          <div class="chat-menu">
            <div class="chat-menu-head">{kind === 'slash' ? 'Commands and skills' : 'Files'}</div>
            <ul role="listbox" aria-label={kind === 'slash' ? 'Commands' : 'Files'} ref={menu}>
              {rows.map((r, i) => (
                <li
                  key={r.key}
                  role="option"
                  aria-selected={i === sel}
                  class={i === sel ? 'on' : ''}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    complete(r.fill)
                  }}
                >
                  <div>
                    <b>{r.name}</b>
                    {r.badge && <em>{r.badge}</em>}
                  </div>
                  {r.sub && <span>{r.sub}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {p.images > 0 && (
          <div class="chips">
            <span class="chip">
              <Icon name="file-media" /> {p.images === 1 ? 'Pasted image' : `${p.images} pasted images`}
            </span>
          </div>
        )}
        <textarea
          ref={box}
          rows={1}
          placeholder="Type a message…"
          aria-label="Message Claude Code"
          aria-autocomplete="list"
          value={text}
          onInput={(e) => {
            const el = e.currentTarget
            setText(el.value)
            setCaret(el.selectionStart)
            setPick(0)
            setMenuOff(false)
            setBack(undefined)
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            // Claude Code takes a picture from the clipboard itself when it gets Ctrl+V, as in the terminal
            if (![...(e.clipboardData?.items ?? [])].some((i) => i.type.startsWith('image/'))) return
            e.preventDefault()
            p.onImage()
          }}
          onKeyDown={(e) => {
            const el = e.currentTarget
            if (rows.length && !e.isComposing) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                setPick((sel + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setMenuOff(true)
                return
              }
              // Tab, or Return on a name not typed in full, fills it in
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && (kind === 'file' || text !== rows[sel].fill.trim()))) {
                e.preventDefault()
                complete(rows[sel].fill)
                return
              }
            }
            // ↑ at the start brings back earlier messages, ↓ at the end goes forward again
            const h = p.history
            if (e.key === 'ArrowUp' && el.selectionStart === 0 && el.selectionEnd === 0 && h.length && (back !== undefined || !text)) {
              e.preventDefault()
              const i = back === undefined ? h.length - 1 : Math.max(0, back - 1)
              setBack(i)
              put(h[i], 0)
              return
            }
            if (e.key === 'ArrowDown' && back !== undefined && el.selectionStart === text.length) {
              e.preventDefault()
              const i = back + 1
              setBack(i < h.length ? i : undefined)
              put(i < h.length ? h[i] : '')
              return
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div class="composer-row">
          <button class="cbtn" title="Mention a file (@)" aria-label="Mention a file" onClick={attach}>
            <Icon name="add" />
          </button>
          <Pick
            label={p.model ?? 'Model'}
            title="The model Claude Code uses, typed in as /model"
            items={MODELS.map((m) => [m, m === family ? p.model! : cap(m)])}
            value={family}
            disabled={p.busy}
            onPick={p.onModel}
          />
          <Pick
            label={p.effort ? cap(p.effort) : 'Effort'}
            title="How hard Claude thinks, typed in as /effort"
            items={EFFORTS.map((x) => [x, cap(x)])}
            value={p.effort}
            disabled={p.busy}
            onPick={p.onEffort}
          />
          <span class="grow" />
          {p.busy && (
            <button class="stop" title="Stop (Escape in Claude Code)" aria-label="Stop" onClick={p.onStop}>
              <Icon name="primitive-square" />
            </button>
          )}
          {(!p.busy || text.trim()) && (
            <button class="send" title={p.busy ? 'Send (Claude Code reads it at its next step)' : 'Send'} aria-label="Send" disabled={!text.trim() && !p.images} onClick={submit}>
              <Icon name="arrow-up" />
            </button>
          )}
        </div>
      </div>
      <div class="composer-foot">
        <span class="grow" />
        {!!p.context && <span title={`${tokenCount(p.context)} of ${tokenCount(size)} tokens at the last reply`}>Context used {((p.context / size) * 100).toFixed(1)}%</span>}
        {p.cost !== undefined && p.cost >= 0.01 && <span title="What this conversation cost so far">${p.cost.toFixed(2)}</span>}
        <button onClick={p.onUsage}>Plan usage</button>
      </div>
    </div>
  )
}
