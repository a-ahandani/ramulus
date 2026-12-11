// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { NO_TALK, addLines, askKeys, inputIn, usageIn, blocks, promptIn, diffStat, doing, due, editLines, fileIn, mediaAt, mediaPaths, modelName, resetAt, span, stepsLine, todosIn, toolKind, toolLine, type Item } from './Chat'
import { fileMatches, slashMatches } from './ChatInput'

const lines = (...os: object[]) => os.map((o) => JSON.stringify(o)).join('\n') + '\n'
const user = (uuid: string, content: unknown, more = {}) => ({
  type: 'user',
  uuid,
  message: { role: 'user', content },
  ...more,
})
const reply = (uuid: string, content: unknown[], more = {}) => ({
  type: 'assistant',
  uuid,
  timestamp: '2026-11-27T19:34:17.664Z',
  message: { role: 'assistant', content },
  ...more,
})

describe('addLines', () => {
  it('reads what was said and done, and attaches each tool result to its call', () => {
    const png = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    }
    const talk = addLines(
      NO_TALK,
      lines(
        user('u1', [{ type: 'text', text: 'fix https://x.dev/a' }, png]),
        user('m1', 'context for the model', { isMeta: true }),
        reply('a1', [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: 'On it.' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'Bash',
            input: { command: 'npm test\nmore' },
          },
        ]),
        reply('s1', [{ type: 'text', text: 'a subagent' }], {
          isSidechain: true,
        }),
        user('u2', '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
        user('u3', '<local-command-caveat>Caveat</local-command-caveat>'),
      ) + '{"broken',
    )
    const items = talk.items
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ['user', 'u1'],
      ['text', 'a1:1'],
      ['tool', 'a1:2'],
      ['user', 'u2'],
    ])
    expect(items[0]).toMatchObject({
      text: 'fix https://x.dev/a',
      images: ['data:image/png;base64,AAAA'],
    })
    expect(items[3]).toMatchObject({ text: '/model opus' })
    expect(items[2]).not.toHaveProperty('result')

    const later = addLines(
      talk,
      lines(
        user('r1', [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: 'ok' }],
            is_error: true,
          },
        ]),
      ),
    )
    const next = later.items
    // the earlier list stays as it was, so a memoized row redraws only when it changed
    expect(items[2]).not.toHaveProperty('result')
    expect(next[2]).toMatchObject({
      kind: 'tool',
      result: { text: 'ok', images: [], error: true },
    })
    expect(next[0]).toBe(items[0])
    expect(addLines(later, '')).toBe(later)
  })

  it('shows a message Claude Code read mid-turn, but not its task notices or other sessions', () => {
    const queued = (uuid: string, attachment: object) => ({ type: 'attachment', uuid, attachment: { type: 'queued_command', ...attachment } })
    const { items } = addLines(
      NO_TALK,
      lines(
        queued('q1', { prompt: 'also do this', commandMode: 'prompt', origin: { kind: 'human' } }),
        queued('q2', { prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification' }),
        queued('q3', { prompt: 'from a peer', commandMode: 'prompt', origin: { kind: 'peer' } }),
      ),
    )
    expect(items).toMatchObject([{ kind: 'user', key: 'q1', text: 'also do this', images: [] }])
  })

  it('shows the slash commands Claude Code runs itself and what they print, without colors', () => {
    const sys = (uuid: string, content: string) => ({ type: 'system', subtype: 'local_command', uuid, content })
    const { items } = addLines(
      NO_TALK,
      lines(sys('c1', '<command-name>/context</command-name>\n<command-args></command-args>'), sys('c2', '<local-command-stdout> \x1b[1mContext usage\x1b[22m\n10k</local-command-stdout>')),
    )
    expect(items).toMatchObject([
      { kind: 'user', text: '/context' },
      { kind: 'note', text: 'Context usage\n10k' },
    ])
  })

  it('tells a usage limit from other errors', () => {
    const { items } = addLines(
      NO_TALK,
      lines(
        reply('e1', [{ type: 'text', text: 'API Error: 500' }], {
          isApiErrorMessage: true,
        }),
        reply(
          'e2',
          [
            {
              type: 'text',
              text: "You've hit your 5-hour limit · resets 4:50pm (America/Vancouver)",
            },
          ],
          { isApiErrorMessage: true },
        ),
        user('i1', [{ type: 'text', text: '[Request interrupted by user]' }]),
        { type: 'system', subtype: 'compact_boundary', uuid: 'c1' },
      ),
    )
    expect(items.map((i) => i.kind)).toEqual(['error', 'limit', 'note', 'note'])
    expect(items[1]).toMatchObject({
      at: Date.parse('2026-11-27T19:34:17.664Z'),
    })
  })

  it("keeps the latest reply's model, effort and context, a model picked since, and the cost so far", () => {
    const usage = {
      input_tokens: 10,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 3000,
      output_tokens: 99,
    }
    const talk = addLines(
      NO_TALK,
      lines(
        reply('a1', [{ type: 'text', text: 'hi' }], {
          effort: 'high',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-5',
            usage,
            content: [],
          },
        }),
        reply('e1', [{ type: 'text', text: 'API Error: 500' }], {
          isApiErrorMessage: true,
          message: { role: 'assistant', model: '<synthetic>', content: [] },
        }),
        reply('n1', [], {
          message: {
            role: 'assistant',
            model: '<synthetic>',
            usage: { input_tokens: 0 },
            content: [{ type: 'text', text: 'No response requested.' }],
          },
        }),
        { type: 'cost-state', totalCostUSD: 1.5 },
      ),
    )
    expect(talk).toMatchObject({
      model: 'Opus 5.5',
      effort: 'high',
      context: 3210,
      cost: 1.5,
      replies: 1,
    })
    const picked = addLines(talk, lines(user('n1', '<local-command-stdout>Set model to `Fable 5.2` and saved as your default for new sessions</local-command-stdout>')))
    expect(picked).toMatchObject({ model: 'Fable 5.2', replies: 1 })
  })
})

describe('modelName', () => {
  it('names models as people say them', () => {
    expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(modelName('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5')
    expect(modelName('claude-opus-4-20250514')).toBe('Opus 4')
    expect(modelName('gpt-9')).toBe('gpt-9')
  })
})

describe('mediaPaths', () => {
  it('finds pictures and videos by path, not in web addresses, and only a few', () => {
    expect(mediaPaths('Saved the chart to out/chart.png. The clip is at /tmp/run 1/x.mp4 and C:\\shots\\a.JPG, see https://x.dev/logo.png')).toEqual(['out/chart.png', '1/x.mp4', 'C:\\shots\\a.JPG'])
    expect(mediaPaths('`a.png` b.gif c.webp d.mov e.webm')).toEqual(['a.png', 'b.gif', 'c.webp', 'd.mov'])
    expect(mediaPaths('a.png a.png notes.txt image.pngx')).toEqual(['a.png'])
  })
})

describe('mediaAt', () => {
  it('shows each picture or video once, where it was named last, and nothing for a tool still running or failed', () => {
    const { items } = addLines(
      NO_TALK,
      lines(
        reply('a1', [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Bash',
            input: { command: 'plot --out a.png' },
          },
        ]),
        user('r1', [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'wrote a.png and b.mp4',
          },
        ]),
        reply('a2', [
          {
            type: 'tool_use',
            id: 't2',
            name: 'Bash',
            input: { command: 'plot --out c.png' },
          },
        ]),
        user('r2', [
          {
            type: 'tool_result',
            tool_use_id: 't2',
            content: 'no',
            is_error: true,
          },
        ]),
        reply('a3', [
          {
            type: 'tool_use',
            id: 't3',
            name: 'Bash',
            input: { command: 'plot --out d.png' },
          },
        ]),
        reply('a4', [{ type: 'text', text: 'Made `a.png`.' }]),
      ),
    )
    expect([...mediaAt(items)]).toEqual([
      ['a4:0', 'a.png'],
      ['a1:0', 'b.mp4'],
    ])
  })
})

describe('slashMatches', () => {
  it('puts names that start with what was typed first, once each', () => {
    const all = [
      { name: 'review', description: '' },
      { name: 'ponytail:ponytail-review', description: '' },
      { name: 'review', description: 'again' },
      { name: 'clear', description: '' },
    ]
    expect(slashMatches(all, 'rev').map((c) => c.name)).toEqual(['review', 'ponytail:ponytail-review'])
    expect(slashMatches(all, '').map((c) => c.name)).toEqual(['review', 'ponytail:ponytail-review', 'clear'])
    // the name typed in full comes first, so Return sends it
    expect(
      slashMatches(
        [
          { name: 'ship-it', description: '' },
          { name: 'ship', description: '' },
        ],
        'ship',
      ).map((c) => c.name),
    ).toEqual(['ship', 'ship-it'])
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
    expect(
      toolLine('Bash', {
        command: 'npm test\n--watch',
        description: 'Run tests',
      }),
    ).toBe('npm test')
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

describe('tool rows', () => {
  const tool = (name: string, input: Record<string, unknown>, at = 0, done?: number): Item => ({
    kind: 'tool',
    key: name + at,
    at,
    id: name,
    name,
    input,
    result: done === undefined ? undefined : { text: '', images: [], error: false, at: done },
  })

  it('sorts tools by kind', () => {
    expect(['Bash', 'Read', 'Edit', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'mcp__github__get', 'Task', 'TodoWrite', 'Skill'].map(toolKind)).toEqual([
      'shell',
      'file',
      'file',
      'search',
      'search',
      'web',
      'web',
      'mcp',
      'agent',
      'todo',
      'tool',
    ])
  })

  it('counts the lines an edit took out and put in, with a little around them', () => {
    expect(editLines('a\nb\nc\nd\ne', 'a\nb\nX\nY\nd\ne')).toEqual({
      before: ['a', 'b'],
      del: ['c'],
      ins: ['X', 'Y'],
      after: ['d', 'e'],
    })
    expect(
      diffStat(
        tool('MultiEdit', {
          edits: [
            { old_string: 'a', new_string: 'b' },
            { old_string: 'x\ny', new_string: 'x' },
          ],
        }) as any,
      ),
    ).toEqual({ add: 1, del: 2 })
    expect(diffStat(tool('Write', { content: 'one\ntwo' }) as any)).toEqual({
      add: 2,
      del: 0,
    })
  })

  it('says how long something took, from a second up', () => {
    expect([999, 4200, 12400, 59600, 185000].map(span)).toEqual(['', '4.2s', '12s', '1m 0s', '3m 5s'])
  })

  it('sums up a run of steps in a few words', () => {
    const steps = [
      tool('Edit', { file_path: '/a.ts' }),
      tool('Edit', { file_path: '/a.ts' }, 1),
      tool('Write', { file_path: '/b.ts' }, 2),
      tool('Bash', { command: 'ls' }, 3),
      tool('Grep', { pattern: 'x' }, 4),
    ]
    expect(stepsLine(steps)).toBe('5 steps · edited 2 files, ran a command, searched once')
  })

  it('reads the latest to-do list and what Claude Code is doing now', () => {
    const turn: Item[] = [
      { kind: 'user', key: 'u', at: 100, text: 'go', images: [] },
      tool(
        'TodoWrite',
        {
          todos: [
            { content: 'a', status: 'completed' },
            { content: 'b', status: 'in_progress' },
          ],
        },
        200,
        300,
      ),
      tool('Bash', { command: 'npm test' }, 400),
    ]
    expect(todosIn(turn)).toMatchObject({
      done: 1,
      todos: [{ content: 'a' }, { content: 'b' }],
    })
    expect(doing(turn)).toEqual({ label: 'Running a command', since: 400 })
    expect(doing(turn.slice(0, 2))).toEqual({ label: 'Working', since: 100 })
  })
})

describe('blocks', () => {
  const user = (k: string): Item => ({
    kind: 'user',
    key: k,
    at: 0,
    text: k,
    images: [],
  })
  const text = (k: string): Item => ({ kind: 'text', key: k, at: 0, text: k })
  const tool = (k: string, name = 'Bash', input = {}): Item => ({
    kind: 'tool',
    key: k,
    at: 0,
    id: k,
    name,
    input,
  })

  it('folds steps in a row, closes each finished turn, and leaves a question and the live turn open', () => {
    const items = [user('u1'), tool('t1'), tool('t2'), text('x'), tool('t3'), user('u2'), tool('t4'), tool('q', 'AskUserQuestion', { questions: [] })]
    expect(blocks(items, true).map((b) => (b.kind === 'item' ? b.it.key : b.key))).toEqual(['u1', 'steps t1', 'x', 't3', 'end u1', 'u2', 't4', 'q'])
    expect(blocks(items, false).at(-1)).toMatchObject({ kind: 'item' })
    expect(blocks(items.slice(0, -1), false).at(-1)).toMatchObject({ kind: 'end', key: 'end u2' })
  })
})

describe('fileIn', () => {
  it('finds the file a piece of inline code names, as it is or as a full path', () => {
    const files = new Set(['src/a.ts', 'README.md'])
    expect(['src/a.ts', './src/a.ts', 'src/a.ts:12', '/Users/x/repo/src/a.ts', 'README.md', 'b.ts', 'npm test'].map((c) => fileIn(files, c))).toEqual([
      'src/a.ts',
      'src/a.ts',
      'src/a.ts',
      'src/a.ts',
      'README.md',
      undefined,
      undefined,
    ])
  })
})

describe('fileMatches', () => {
  it('puts files whose name starts with what was typed first', () => {
    expect(fileMatches(['src/chat.ts', 'docs/achat.md', 'src/x.ts'], 'chat')).toEqual(['src/chat.ts', 'docs/achat.md'])
    expect(fileMatches(['a', 'b', 'c'], '', 2)).toEqual(['a', 'b'])
  })
})

// each sequence here answered a real Claude Code 2.1.340 menu by hand
describe('askKeys', () => {
  const one = { options: ['Red', 'Blue'] }
  const many = { options: ['Cheese', 'Ham', 'Olives'], multiSelect: true }
  const a = (picked: number[], other = '') => ({ picked, other })

  it('answers a lone question without a review tab', () => {
    expect(askKeys([one], [a([1])])).toEqual(['2'])
    expect(askKeys([one], [a([], 'Teal')])).toEqual(['3', 'Teal', '\r'])
    expect(askKeys([many], [a([0, 2])])).toEqual(['1', '3', '\x1b[C', '\r'])
    expect(askKeys([many], [a([], 'Pickles')])).toEqual(['4', 'Pickles', '\r', '\r'])
  })

  it('answers several questions, then submits on the review tab', () => {
    expect(askKeys([one, many], [a([], 'Green, but pale'), a([1])])).toEqual(['3', 'Green, but pale', '\r', '2', '\x1b[C', '1'])
    expect(askKeys([one, many], [a([0]), a([0, 2], 'Pickles')])).toEqual(['1', '1', '3', '4', 'Pickles', '\r', '\r', '1'])
  })

  it('keeps typed text from pressing keys of its own', () => {
    expect(askKeys([one], [a([], ' a\nb\x1b[C ')])).toEqual(['3', 'a b [C', '\r'])
  })
})

// screens copied from a real Claude Code 2.1.340
describe('promptIn', () => {
  it('reads the options it shows, which skip numbers when one is hidden', () => {
    const screen = [
      '⏺ Writing "hi" into perm-b.txt',
      ' Bash command',
      ' echo hi > perm-b.txt',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
      '   4. No',
      ' Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel',
      '',
    ]
    expect(promptIn(screen)).toEqual({
      question: 'Do you want to proceed?',
      options: [
        { key: '1', label: 'Yes' },
        { key: '3', label: 'Yes, and switch to auto mode · auto mode handles these prompts for you' },
        { key: '4', label: 'No' },
      ],
    })
  })

  it('joins a label the terminal wrapped', () => {
    const screen = [' Do you want to create perm-d.txt?', ' ❯ 1. Yes', '   2. Yes, and switch to accept edits (auto-approve file edits and', '      common file commands) for this session', '   3. No', ' Tab to amend']
    expect(promptIn(screen)?.options[1].label).toBe('Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session')
  })

  it('ignores a numbered list with no question just above it', () => {
    expect(promptIn(['⏺ Want a plan?', ...Array(12).fill(''), '  1. Read the code', '  2. Fix it'])).toBeUndefined()
    expect(promptIn(['❯ ', '  ⏵⏵ auto mode on'])).toBeUndefined()
  })
})

describe('the terminal screen', () => {
  const rule = '─'.repeat(40)
  it('sees the input box, but not an earlier prompt or a menu', () => {
    expect(inputIn(['❯ fix it', '', rule, '❯ ', rule])).toBe(true)
    expect(inputIn(['❯ fix it', '', '  Settings  Status   Usage', '  ❯ 1. Yes'])).toBe(false)
  })

  it('reads the limits on the /usage panel', () => {
    const screen = ['  Settings  Status   Config   Usage   Stats', '', '  Current session', '  █▌           3% used', '  Resets 2:50am (America/Vancouver)', '', '  Current week (all models)', '  ████         78% used', '', '  Usage credits']
    expect(usageIn(screen)).toEqual([
      { label: 'Current session', used: 3, resets: 'Resets 2:50am (America/Vancouver)' },
      { label: 'Current week (all models)', used: 78, resets: undefined },
    ])
    expect(usageIn(['Loading…'])).toEqual([])
  })
})
