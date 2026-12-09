import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { agentCommands, agentLog, agentMedia, agentSessions } from '../lib/sessions.js'
import { claudeBusy, createTerminals } from '../lib/term.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ramulus-sessions-')))
after(() => rmSync(root, { recursive: true, force: true }))

const repo = join(root, 'my.repo')
const bin = join(root, 'bin')
const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex') }
const none = { ids: new Set(), since: new Map() }
const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'
const X1 = '019f0000-0000-7000-8000-000000000001'
const X2 = '019f0000-0000-7000-8000-000000000002'

const file = (path, lines, at) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  utimesSync(path, at, at)
}
const stub = (name, script) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}`)
  chmodSync(join(bin, name), 0o755)
}

describe('agent sessions', { skip: process.platform === 'win32' }, () => {
  mkdirSync(repo, { recursive: true })
  mkdirSync(bin, { recursive: true })
  stub('claude', 'echo "args:$*"\ncat\n')
  stub('codex', 'echo "args:$*"\ncat\n')
  stub('opencode', `if [ "$1" = session ]; then echo '${JSON.stringify([
    { id: 'ses_abc', title: 'Tidy the docs', updated: 5000_000, created: 4000_000, directory: repo },
    { id: 'ses_other', title: 'Elsewhere', updated: 6000_000, created: 1, directory: join(root, 'other') },
  ])}'; exit 0; fi\necho "args:$*"\ncat\n`)

  const claudeDir = join(root, 'claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(join(root, 'claude', 'sessions'), { recursive: true })
  const user = (content, extra) => ({ type: 'user', cwd: repo, message: { role: 'user', content }, ...extra })
  const reply = (usage, extra) => ({ type: 'assistant', message: { role: 'assistant', usage }, ...extra })
  file(
    join(claudeDir, `${C1}.jsonl`),
    [
      { type: 'mode' },
      user('fix the\nlogin'),
      { type: 'ai-title', aiTitle: 'Old name' },
      reply({ input_tokens: 9, cache_read_input_tokens: 9 }),
      { type: 'cost-state', totalCostUSD: 0.5 },
      reply({ input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 162000, output_tokens: 500 }),
      // a subagent's request is not what the conversation carries
      reply({ input_tokens: 7 }, { isSidechain: true }),
      { type: 'cost-state', totalCostUSD: 19.41 },
      { type: 'ai-title', aiTitle: 'Login fix' },
    ],
    9000,
  )
  file(join(claudeDir, `${C2}.jsonl`), [user('<command-name>/login</command-name>'), user([{ type: 'text', text: 'add  tests\tplease' }])], 8000)
  // another folder whose name turns into the same directory name, and a conversation with nothing asked
  file(join(claudeDir, '33333333-3333-4333-8333-333333333333.jsonl'), [{ ...user('elsewhere'), cwd: join(root, 'my-repo') }], 9500)
  file(join(claudeDir, '44444444-4444-4444-8444-444444444444.jsonl'), [user('<command-name>/login</command-name>'), user('ignored', { isMeta: true })], 9600)
  // one running in a terminal outside Ramulus, and one whose process is gone
  file(join(claudeDir, '55555555-5555-4555-8555-555555555555.jsonl'), [user('still going')], 9700)
  writeFileSync(join(root, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: '55555555-5555-4555-8555-555555555555' }))
  writeFileSync(join(root, 'claude', 'sessions', '999999.json'), JSON.stringify({ pid: 999999, sessionId: C1 }))

  const codexDay = join(root, 'codex', 'sessions', '2026', '11', '05')
  const meta = (id, extra) => ({ type: 'session_meta', payload: { id, cwd: repo, source: 'cli', timestamp: '2026-11-05T10:00:00Z', ...extra } })
  const asked = (message) => ({ type: 'event_msg', payload: { type: 'user_message', message } })
  const counted = (input, total) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input }, model_context_window: 258400 } } })
  file(
    join(codexDay, `rollout-a-${X1}.jsonl`),
    [meta(X1), asked('# Context from my IDE setup:\n\n## Open tabs:\n- a.ts\n## My request for Codex:\nRename the button'), counted(5000, 6000), counted(117032, 2809339), { type: 'event_msg', payload: { type: 'token_count', info: null } }],
    7000,
  )
  file(join(codexDay, `rollout-b-${X2}.jsonl`), [meta(X2, { source: 'vscode' }), asked('first try')], 6000)
  file(join(codexDay, 'rollout-c-x3.jsonl'), [meta('x3', { source: 'exec' }), asked('a script ran this')], 9900)
  file(join(codexDay, 'rollout-d-x4.jsonl'), [meta('x4', { source: { subagent: 'review' } }), asked('a helper ran this')], 9900)
  writeFileSync(join(root, 'codex', 'session_index.jsonl'), `${JSON.stringify({ id: X2, thread_name: 'Old' })}\n${JSON.stringify({ id: X2, thread_name: 'Named thread' })}\n`)

  it('lists the conversations held in a folder, newest first', async () => {
    assert.deepEqual(await agentSessions(repo, none, env), [
      { agent: 'claude', id: C1, title: 'Login fix', time: 9000_000, context: 163002, cost: 19.41 },
      { agent: 'claude', id: C2, title: 'add tests please', time: 8000_000 },
      { agent: 'codex', id: X1, title: 'Rename the button', time: 7000_000, context: 117032, window: 258400, tokens: 2809339 },
      { agent: 'codex', id: X2, title: 'Named thread', time: 6000_000 },
      { agent: 'opencode', id: 'ses_abc', title: 'Tidy the docs', time: 5000_000 },
    ])
  })

  it('leaves out what open tabs hold, and the agents that are not installed', async () => {
    // a new Codex tab started between the two Codex conversations, so the later one is its own
    const held = { ids: new Set([C1, 'ses_abc']), since: new Map([['codex', 6500_000]]) }
    assert.deepEqual((await agentSessions(repo, held, env)).map((s) => s.id), [C2, X2])
    assert.deepEqual(await agentSessions(repo, none, { ...env, PATH: '/nonexistent' }), [])
  })

  it('reads from its title whether Claude Code is working', () => {
    assert.deepEqual(['◐ Fix the login', '✳ Fix the login', 'Claude Code', '✳', undefined].map(claudeBusy), [true, false, false, false, false])
  })

  it('resumes a conversation in a new tab and counts it as held', async () => {
    const terms = createTerminals()
    const seen = (id) => {
      let out = ''
      terms.attach(repo, id, (msg) => (out += JSON.stringify(msg)))
      return async (text) => {
        for (let i = 0; i < 100 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 50))
        assert.ok(out.includes(text), `never saw ${text}; saw ${out}`)
      }
    }
    await terms.start(repo, 'a', 'agent', 'claude', 80, 24, env, C2)
    await seen('a')(`args:--resume ${C2}`)
    await terms.start(repo, 'b', 'agent', 'codex', 80, 24, env, X1)
    await seen('b')(`args:resume ${X1}`)
    await terms.start(repo, 'c', 'agent', 'opencode', 80, 24, env, 'ses_abc')
    await seen('c')('args:--session ses_abc')
    await terms.start(repo, 'd', 'agent', 'codex', 80, 24, env)
    const held = terms.held(repo)
    assert.deepEqual([...held.ids].sort(), [C2, X1, 'ses_abc'].sort())
    assert.deepEqual([...held.since.keys()], ['codex'])
    // the others just printed, so they count as working for a minute; this Claude Code tab never showed its spinner
    assert.equal(terms.working(), true)
    assert.equal(terms.working(Date.now() + 61000), false)
    await assert.rejects(terms.start(repo, 'e', 'agent', 'codex', 80, 24, env, 'a&calc'), /cannot be resumed/)
    await assert.rejects(terms.start(repo, 'e', 'agent', 'claude', 80, 24, env, 'not-a-uuid'), /cannot be resumed/)
    terms.stopAll()
  })
})

describe('agentLog', () => {
  const at = join(root, 'log.repo')
  const dir = join(env.CLAUDE_CONFIG_DIR, 'projects', at.replace(/[^a-zA-Z0-9]/g, '-'))

  it('reads whole new lines of a transcript, its tail, and again after a rewrite', () => {
    const path = join(dir, `${C1}.jsonl`)
    assert.deepEqual(agentLog(at, C1, 0, env), { id: C1, size: 0, next: 0, text: '' })
    mkdirSync(dir, { recursive: true })
    // a line still being written waits for its end
    writeFileSync(path, '{"a":1}\n{"b":"é"}\n{"c"')
    assert.deepEqual(agentLog(at, C1, 0, env), { id: C1, size: 23, next: 19, text: '{"a":1}\n{"b":"é"}\n' })
    assert.deepEqual(agentLog(at, C1, 19, env), { id: C1, size: 23, next: 19, text: '' })
    // the last bytes start inside a line, which is left out
    assert.deepEqual(agentLog(at, C1, -16, env), { id: C1, size: 23, next: 19, text: '{"b":"é"}\n' })
    assert.deepEqual(agentLog(at, C1, -100, env), { id: C1, size: 23, next: 19, text: '{"a":1}\n{"b":"é"}\n' })
    writeFileSync(path, '{"d":1}\n')
    assert.deepEqual(agentLog(at, C1, 19, env), { id: C1, size: 8, next: 8, text: '{"d":1}\n' })
  })

  it('follows the running program to the conversation /clear moved it to, if its file is its own', () => {
    mkdirSync(join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true })
    writeFileSync(join(dir, `${C2}.jsonl`), '{"e":1}\n')
    const note = (pid, cwd) => writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'sessions', '4242.json'), JSON.stringify({ pid, sessionId: C2, cwd }))
    note(4242, at)
    assert.deepEqual(agentLog(at, C1, 0, env, 4242), { id: C2, size: 8, next: 8, text: '{"e":1}\n' })
    assert.equal(agentLog(at, C1, 0, env).id, C1)
    // left behind by another process, or for another folder
    note(4243, at)
    assert.equal(agentLog(at, C1, 0, env, 4242).id, C1)
    note(4242, join(root, 'other'))
    assert.equal(agentLog(at, C1, 0, env, 4242).id, C1)
  })
})

describe('agentCommands', () => {
  it("lists the folder's, the person's and turned-on plugins' skills and commands, with their descriptions", () => {
    const base = join(root, 'cmds')
    const at = join(base, 'repo')
    const e = { CLAUDE_CONFIG_DIR: join(base, 'claude') }
    const put = (path, text) => {
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, text)
    }
    put(join(at, '.claude', 'commands', 'ship.md'), "---\ndescription: 'Ship it'\n---\nbody")
    put(join(e.CLAUDE_CONFIG_DIR, 'skills', 'b', 'SKILL.md'), '---\nname: b-skill\ndescription: >\n  Folded\n  text\nother: 1\n---\n')
    put(join(e.CLAUDE_CONFIG_DIR, 'skills', 'a', 'SKILL.md'), 'no front matter')
    put(join(e.CLAUDE_CONFIG_DIR, 'commands', 'fix.md'), '---\r\ndescription: "Fix it"\r\n---\r\n')
    put(join(e.CLAUDE_CONFIG_DIR, 'commands', 'notes.txt'), '')
    put(join(e.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'zed@m': true, 'off@m': false, 'pony@m': true } }))
    const plugin = (name) => ({ installPath: join(base, name) })
    put(join(e.CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'pony@m': [plugin('pony')], 'off@m': [plugin('off')] } }))
    put(join(base, 'pony', 'skills', 'review', 'SKILL.md'), '---\nname: pony-review\ndescription: Review\n---\n')
    put(join(base, 'off', 'skills', 'x', 'SKILL.md'), '---\nname: x\n---\n')
    put(join(base, 'pony', 'SKILL.md'), 'one skill')
    assert.deepEqual(agentCommands(at, e), [
      { name: 'ship', description: 'Ship it', from: 'project' },
      { name: 'a', description: '', from: 'user' },
      { name: 'b-skill', description: 'Folded text', from: 'user' },
      { name: 'fix', description: 'Fix it', from: 'user' },
      { name: 'pony:pony-review', description: 'Review', from: 'plugin' },
      { name: 'pony:pony', description: '', from: 'plugin' },
    ])
  })
})

describe('agentMedia', () => {
  it('gives pictures and videos in the folder or at a full path, and nothing else', () => {
    const at = join(root, 'media')
    mkdirSync(join(at, 'out'), { recursive: true })
    writeFileSync(join(at, 'out', 'chart.PNG'), 'png')
    writeFileSync(join(root, 'clip.mp4'), 'mp4')
    writeFileSync(join(at, 'notes.txt'), 'txt')
    assert.deepEqual(agentMedia(at, 'out/chart.PNG'), ['image/png', Buffer.from('png')])
    assert.deepEqual(agentMedia(at, join(root, 'clip.mp4')), ['video/mp4', Buffer.from('mp4')])
    assert.equal(agentMedia(at, 'notes.txt'), undefined)
    assert.equal(agentMedia(at, 'gone.png'), undefined)
    assert.equal(agentMedia(at, 'out.png'), undefined)
  })
})
