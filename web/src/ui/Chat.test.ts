// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { addLines, due, resetAt, toolLine } from './Chat'

const lines = (...os: object[]) => os.map((o) => JSON.stringify(o)).join('\n') + '\n'
const user = (uuid: string, content: unknown, more = {}) => ({ type: 'user', uuid, message: { role: 'user', content }, ...more })
const reply = (uuid: string, content: unknown[], more = {}) => ({ type: 'assistant', uuid, timestamp: '2026-11-27T19:34:17.664Z', message: { role: 'assistant', content }, ...more })

describe('addLines', () => {
  it('reads what was said and done, and attaches each tool result to its call', () => {
    const png = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
    const items = addLines(
      [],
      lines(
        user('u1', [{ type: 'text', text: 'fix https://x.dev/a' }, png]),
        user('m1', 'context for the model', { isMeta: true }),
        reply('a1', [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'On it.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test\nmore' } }]),
        reply('s1', [{ type: 'text', text: 'a subagent' }], { isSidechain: true }),
        user('u2', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
        user('u3', '<local-command-caveat>Caveat</local-command-caveat>'),
      ) + '{"broken',
    )
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ['user', 'u1'],
      ['text', 'a1:1'],
      ['tool', 'a1:2'],
      ['user', 'u2'],
    ])
    expect(items[0]).toMatchObject({ text: 'fix https://x.dev/a', images: ['data:image/png;base64,AAAA'] })
    expect(items[3]).toMatchObject({ text: '/model opus' })
    expect(items[2]).not.toHaveProperty('result')

    const next = addLines(items, lines(user('r1', [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }], is_error: true }])))
    // the earlier list stays as it was, so a memoized row redraws only when it changed
    expect(items[2]).not.toHaveProperty('result')
    expect(next[2]).toMatchObject({ kind: 'tool', result: { text: 'ok', images: [], error: true } })
    expect(next[0]).toBe(items[0])
    expect(addLines(next, '')).toBe(next)
  })

  it('tells a usage limit from other errors', () => {
    const items = addLines(
      [],
      lines(
        reply('e1', [{ type: 'text', text: 'API Error: 500' }], { isApiErrorMessage: true }),
        reply('e2', [{ type: 'text', text: "You've hit your 5-hour limit · resets 4:50pm (America/Vancouver)" }], { isApiErrorMessage: true }),
        user('i1', [{ type: 'text', text: '[Request interrupted by user]' }]),
        { type: 'system', subtype: 'compact_boundary', uuid: 'c1' },
      ),
    )
    expect(items.map((i) => i.kind)).toEqual(['error', 'limit', 'note', 'note'])
    expect(items[1]).toMatchObject({ time: Date.parse('2026-11-27T19:34:17.664Z') })
  })
})

describe('resetAt', () => {
  const sent = Date.parse('2026-11-27T19:34:17Z') // 14:34 in New York

  it('reads the time on the clock of the zone it names, the next time it comes', () => {
    expect(resetAt("You've hit your 5-hour limit · resets 4:50pm (America/New_York) · out of usage credits", sent)).toBe(Date.parse('2026-11-27T21:50:00Z'))
    expect(resetAt("You've hit your 5-hour limit · resets 12:40am (America/New_York)", sent)).toBe(Date.parse('2026-11-28T05:40:00Z'))
    expect(resetAt("You've hit your weekly limit · resets Nov 29 at 7pm (America/New_York)", sent)).toBe(Date.parse('2026-11-30T00:00:00Z'))
    expect(resetAt('You’ve hit your 5-hour limit · resets 9am (Asia/Tehran)', sent)).toBe(Date.parse('2026-11-28T05:30:00Z'))
  })

  it('crosses a year and a change to summer time', () => {
    expect(resetAt("You've hit your weekly limit · resets Jan 2 at 7pm (America/New_York)", Date.parse('2026-12-30T12:00:00Z'))).toBe(Date.parse('2027-01-03T00:00:00Z'))
    // 8 March 2026 starts daylight saving time in New York, so 7pm there is 23:00 UTC, not midnight
    expect(resetAt("You've hit your weekly limit · resets Mar 8 at 7pm (America/New_York)", Date.parse('2026-03-07T20:00:00Z'))).toBe(Date.parse('2026-03-08T23:00:00Z'))
  })

  it('reads the older form and gives up on what it cannot read', () => {
    expect(resetAt('Claude AI usage limit reached|1764370800', sent)).toBe(1764370800000)
    expect(resetAt("You've hit your limit", sent)).toBeUndefined()
    expect(resetAt('resets Foo 3 at 7pm', sent)).toBeUndefined()
  })
})

describe('toolLine', () => {
  it('names what each tool works on', () => {
    expect(toolLine('Bash', { command: 'npm test\n--watch', description: 'Run tests' })).toBe('npm test')
    expect(toolLine('Edit', { file_path: '/a/b.ts', old_string: 'x' })).toBe('/a/b.ts')
    expect(toolLine('Grep', { pattern: 'foo', path: '/a' })).toBe('foo')
    expect(toolLine('Task', { description: 'Find callers', prompt: 'long' })).toBe('Find callers')
    expect(toolLine('mcp__x__y', { thing: 'z' })).toBe('z')
  })
})

describe('due', () => {
  const at = Date.parse('2026-11-27T21:50:00Z')
  const fresh = { n: 0, at: 0 }

  it('waits a minute past the reset, then tries three times 20 seconds apart', () => {
    expect(due(fresh, at, at + 59_000)).toBe(false)
    expect(due(fresh, at, at + 60_000)).toBe(true)
    expect(due({ n: 1, at: at + 60_000 }, at, at + 70_000)).toBe(false)
    expect(due({ n: 1, at: at + 60_000 }, at, at + 80_000)).toBe(true)
    expect(due({ n: 3, at: at + 100_000 }, at, at + 999_000)).toBe(false)
  })
})
