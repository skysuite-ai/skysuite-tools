import { expect, test, mock } from 'claude-code/testing'

type Server = { name: string; scope?: string; state: string }
type World = {
  skills?: string[] | 'error' | 'hang'
  // The engine's server list ($.state engine/servers). 'none': the host serves no list.
  servers?: Server[] | 'none'
  // Clock time at which the SkySuite connector finishes connecting.
  connectAt?: number
  // Text the open_skill call answers with.
  openReply?: string
  // Text the open_memory call answers with.
  pageReply?: string
  // The company's agents (list_agents). Left out: the tool answers with no agents.
  agents?: { name: string; role?: string; owns?: string[] }[]
  // Environment variables the plugin reads.
  env?: Record<string, string>
  // The SkySuite server's name when it is not a 'skysuite' name (the desktop app lists an id).
  skyServer?: string
}

const DEFAULT_SERVERS: Server[] = [
  { name: 'SkySuite', scope: 'claudeai', state: 'connected' },
  { name: 'skysuite-admin', scope: 'user', state: 'connected' },
]

function world(on: any, w: World) {
  const calls: string[] = []
  const clock = mock.clock(on, { now: 1000 })
  const list = w.servers === 'none' ? undefined : (w.servers ?? DEFAULT_SERVERS)
  const sky = w.skyServer ?? list?.find(s => /skysuite/i.test(s.name) && !/admin/i.test(s.name))?.name ?? 'SkySuite'
  const connected = () => w.connectAt == null || clock.now() >= w.connectAt
  if (list) {
    on('state.get', { plugin: 'engine', key: 'servers' } as any, () => ({
      value: { value: list.map(s => (s.name === sky && !connected() ? { ...s, state: 'pending' } : s)), version: 1 },
    }) as any)
  }
  on('mcp.call', async (_: any, e: any) => {
    calls.push(`${e.server}/${e.tool}`)
    if (e.server !== sky) return { value: { content: [{ type: 'text', text: 'no such server' }], isError: true } }
    if (!connected()) return { value: { content: [{ type: 'text', text: 'server not connected' }], isError: true } }
    if (e.tool === 'list_skills') {
      if (w.skills === 'error') return { value: { content: [{ type: 'text', text: 'Unauthorized' }], isError: true } }
      if (w.skills === 'hang') await clock.sleep(1e9)
      const names = Array.isArray(w.skills) ? w.skills : []
      return { value: { content: [{ type: 'text', text: JSON.stringify({ skills: names.map(name => ({ name, id: 'id-' + name })), nextPage: null }) }] } }
    }
    if (e.tool === 'list_agents') {
      const agents = (w.agents ?? []).map(a => ({ id: 'a-' + a.name, name: a.name, role: a.role, kind: 'work', owns: (a.owns ?? []).map(n => ({ name: n, id: 's-' + n, kind: 'skill' })) }))
      return { value: { content: [{ type: 'text', text: JSON.stringify({ note: 'x', agents }) }] } }
    }
    return { value: { content: [{ type: 'text', text: '{}' }] } }
  })
  // Most tests run with both opt-in switches on; the default (both off) has its own tests.
  mock.env(on, { SKYSUITE_GATES: 'on', SKYSUITE_ROUTER: 'on', ...(w.env ?? {}) })
  on('session.info', () => ({ value: { transcriptPath: '' } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000, tokens: 50000, percent: 25 }, rateLimits: [] } }))
  on('command.register', () => ({ value: { command: 'skysuite-status' } }))
  on('ui.toast', (_: any, e: any) => { calls.push('toast:' + JSON.stringify(e)); return { value: undefined } })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  const contexts: string[][] = []
  on('prompt.submit', (_: any, e: any) => { contexts.push([...(e.context ?? [])]); return { text: e.text, context: e.context } })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'base', scope: 'shared' }] }))
  on('tool.call', (_: any, e: any) => {
    if (w.pageReply && /__open_memory$/.test(e.tool)) return { result: { content: [{ type: 'text', text: w.pageReply }] }, text: w.pageReply }
    if (w.openReply && /__open_skill$/.test(e.tool)) return { result: { content: [{ type: 'text', text: w.openReply }] }, text: w.openReply }
    return { result: { ok: true } }
  })
  return { calls, clock, contexts }
}

type Clock = { advance: (ms: number) => Promise<void> }

// Session start plus a first prompt. `wait` moves the mocked clock on after the start.
async function start($: any, clock: Clock, wait = 0) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The skill list loads in the background; let it finish (or time out) before the first prompt.
  await clock.advance(wait || 1)
  await submit($, clock, 'hi')
}

async function submit($: any, clock: Clock, text: string, wait = 0) {
  const p = $.prompt.submit({ text })
  if (wait) await clock.advance(wait)
  await p
}

const CI = { model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] } as any
const status = async ($: any): Promise<string> => (await $.command.run({ command: 'skysuite-status', args: '' }))?.text ?? ''
const toasts = (calls: string[]) => calls.filter(x => x.startsWith('toast:') && x.includes('not reachable')).length
const listCalls = (calls: string[]) => calls.filter(x => x.endsWith('/list_skills')).length

const draft = ($: any) => $.tool.call({ tool: 'mcp__outlook__create_draft', to: 'a@b.c', subject: 's', body: 'b' })
const meeting = ($: any) => $.tool.call({ tool: 'mcp__calendar__create_event', title: 't' } as any)
const adminEdit = ($: any) => $.tool.call({ tool: 'mcp__skysuite-admin__update_skill', company: 'X' } as any)
const openSkill = ($: any, name: string) => $.tool.call({ tool: 'mcp__SkySuite__open_skill', name })
const denied = (r: any) => typeof r?.deny === 'string'

const ALL_RULES = ['Email Rules', 'Calendar Rules', 'Standing Rules']

// SkySuite sends the start pack itself, so the plugin adds nothing to the prompt.
test('puts nothing in the prompt and never reads memory or the guide', async ($, on) => {
  const { calls, clock } = world(on, { skills: ALL_RULES })
  await start($, clock)
  const sections = (await $.prompt.compose(CI)).sections
  expect(sections.map((s: any) => s.id)).toEqual(['intro'])
  expect(calls.some(c => c.endsWith('/read_memory') || c.endsWith('/get_started'))).toBe(false)
  expect(calls.some(c => c.startsWith('skysuite-admin/'))).toBe(false)
  expect(await status($)).toContain('SkySuite connected: 3 skills')
  expect(toasts(calls)).toBe(0)
})

test('gates depend only on the skill being opened this session', async ($, on) => {
  const { clock } = world(on, { skills: ALL_RULES })
  await start($, clock)
  expect(denied(await draft($))).toBe(true)
  expect(denied(await meeting($))).toBe(true)
  expect(denied(await adminEdit($))).toBe(true)
  await openSkill($, 'Email Rules')
  await openSkill($, 'Calendar Rules')
  await openSkill($, 'Standing Rules')
  expect(denied(await draft($))).toBe(false)
  expect(denied(await meeting($))).toBe(false)
  expect(denied(await adminEdit($))).toBe(false)
  expect(await status($)).toContain('"Email Rules" (open)')
})

test('waits for a connector that is still connecting: no false failure', async ($, on) => {
  const { calls, clock } = world(on, { skills: ALL_RULES, connectAt: 6000 })
  await start($, clock, 10_000)
  expect(toasts(calls)).toBe(0)
  expect(await status($)).toContain('SkySuite connected')
})

test('a prompt never waits for the connector', async ($, on) => {
  const { clock } = world(on, { skills: 'hang' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  let done = false
  const p = $.prompt.submit({ text: 'hi' } as any).then(() => { done = true })
  await clock.advance(10)
  expect(done).toBe(true)
  await p
  expect(await status($)).toContain('still connecting')
  await clock.advance(60_000)
  expect(await status($)).toContain('timed out')
})

test('a connector that never connects fails only after the wait', async ($, on) => {
  const { calls, clock } = world(on, { skills: ALL_RULES, connectAt: 1e12 })
  await start($, clock, 5000)
  expect(toasts(calls)).toBe(0)
  expect(await status($)).toContain('still connecting')
  await clock.advance(70_000)
  expect(toasts(calls)).toBe(1)
  expect(await status($)).toContain('not reachable')
})

test('finds the connector under whatever name the engine lists', async ($, on) => {
  const { calls, clock } = world(on, {
    skills: ALL_RULES,
    servers: [{ name: 'SkySuite (work)', state: 'connected' }, { name: 'skysuite-admin-dev', state: 'connected' }],
  })
  await start($, clock)
  expect(calls[0]).toBe('SkySuite (work)/list_skills')
  expect(calls.some(c => c.startsWith('skysuite-admin'))).toBe(false)
  expect(await status($)).toContain('SkySuite connected')
})

test('finds the connector the desktop app lists under an id, and counts its skills as SkySuite', async ($, on) => {
  const id = 'badd72f2-8e18-4dac-8ede-2414b69d95f8'
  const { calls, clock } = world(on, {
    skills: ALL_RULES,
    skyServer: id,
    servers: [
      { name: '7a4c360f-ce9d-49f9-9bd5-d8d35db8a75f', state: 'connected' },
      { name: id, state: 'connected' },
    ],
  })
  await start($, clock)
  expect(await status($)).toContain('SkySuite connected')
  expect(calls).toContain(`${id}/list_skills`)
  await $.tool.call({ tool: `mcp__${id}__open_skill`, name: 'Email Rules' } as any)
  expect(await status($)).toContain('Skills open: Email Rules')
})

test('says to sign in when the engine lists the connector as needing sign-in', async ($, on) => {
  const { clock } = world(on, { servers: [{ name: 'claude.ai SkySuite', state: 'needs-auth' }] })
  await start($, clock, 10_000)
  expect(await status($)).toContain('sign in')
})

test('shows the first real error when the host serves no server list', async ($, on) => {
  const { clock } = world(on, { skills: 'error', servers: 'none' })
  await start($, clock, 10_000)
  const s = await status($)
  expect(s).toContain('Unauthorized')
  expect(s.includes('no such server')).toBe(false)
})

// By design: no local backup copies. Unreachable blocks every gated action, meetings included
// (a calendar invite emails its attendees).
test('SkySuite unreachable: sends, drafts, meetings and setup changes all blocked', async ($, on) => {
  const { calls, clock } = world(on, { skills: 'error' })
  await start($, clock, 10_000)
  const r = await draft($)
  expect(denied(r)).toBe(true)
  expect(String((r as any).deny)).toContain('not reachable')
  expect(String((r as any).deny)).toContain('Email Rules')
  expect(denied(await $.tool.call({ tool: 'mcp__Slack__slack_send_message', text: 'x' } as any))).toBe(true)
  expect(denied(await adminEdit($))).toBe(true)
  const m = await meeting($)
  expect(denied(m)).toBe(true)
  expect(String((m as any).deny)).toContain('Calendar Rules')
  for (const tool of ['mcp__calendar__update_event', 'mcp__calendar__cancel_event', 'mcp__Microsoft_365__outlook_create_event', 'mcp__Microsoft_365__outlook_update_event', 'mcp__Microsoft_365__outlook_delete_event']) {
    expect([tool, denied(await $.tool.call({ tool, title: 't' } as any))]).toEqual([tool, true])
  }
  expect(denied(await $.tool.call({ tool: 'mcp__calendar__list_events' } as any))).toBe(false)
  expect(toasts(calls)).toBe(1)
  expect(await status($)).toContain('blocked until it connects')
})

test('SkySuite unreachable after the skill was opened: the gate stays released', async ($, on) => {
  const { clock } = world(on, { skills: 'error' })
  await start($, clock, 10_000)
  await openSkill($, 'Email Rules')
  expect(denied(await draft($))).toBe(false)
})

test('gate releases whatever the spacing or case of the opened name', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'] })
  await start($, clock)
  expect(denied(await draft($))).toBe(true)
  await openSkill($, '  email   RULES ')
  expect(denied(await draft($))).toBe(false)
})

test('gate releases when the company skill name itself has extra spaces', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules ', 'Calendar  Rules'] })
  await start($, clock)
  await openSkill($, 'Email Rules')
  expect(denied(await draft($))).toBe(false)
  expect(denied(await meeting($))).toBe(true)
  await openSkill($, 'calendar rules')
  expect(denied(await meeting($))).toBe(false)
})

test('opening the skill by its id releases the gate', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'] })
  await start($, clock)
  await openSkill($, 'id-Email Rules')
  expect(denied(await draft($))).toBe(false)
})

test('the open_skill reply names the skill opened', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'], openReply: JSON.stringify({ name: 'Email Rules', instructions: 'x', lessons: [] }) })
  await start($, clock)
  await openSkill($, 'some-other-id')
  expect(denied(await draft($))).toBe(false)
})

test('company without the skill: no gate', async ($, on) => {
  const { clock } = world(on, { skills: ['Browser Rules', 'Underwriting'] })
  await start($, clock)
  expect(denied(await draft($))).toBe(false)
  expect(denied(await meeting($))).toBe(false)
})

test('a guide or playbook skill does not gate', async ($, on) => {
  const { clock } = world(on, { skills: ['Meeting Prep Guide', 'Client Setup Guide', 'Email Playbook'] })
  await start($, clock)
  expect(denied(await meeting($))).toBe(false)
  expect(denied(await adminEdit($))).toBe(false)
  expect(denied(await draft($))).toBe(false)
})

test('a company skill ending in Rules or Policy still gates its job', async ($, on) => {
  const { clock } = world(on, { skills: ['Meeting Policy', 'Client Setup Rules'] })
  await start($, clock)
  expect(String(((await meeting($)) as any).deny)).toContain('Meeting Policy')
  expect(String(((await adminEdit($)) as any).deny)).toContain('Client Setup Rules')
})

test('Teams and Slack sends and draft updates wait for the email skill', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'] })
  await start($, clock)
  const gated = [
    'mcp__teams__send_chat_message', 'mcp__teams__post_channel_message',
    'mcp__Microsoft_365__teams_send_chat_message', 'mcp__Microsoft_365__teams_send_channel_message', 'mcp__Microsoft_365__teams_reply_channel_message',
    'mcp__Slack__slack_send_message', 'mcp__claude_ai_Slack__slack_send_message', 'mcp__Slack__slack_schedule_message',
    'mcp__outlook__update_draft', 'mcp__Microsoft_365__outlook_update_draft',
  ]
  for (const tool of gated) expect([tool, denied(await $.tool.call({ tool, text: 'x' } as any))]).toEqual([tool, true])
  for (const tool of ['mcp__Slack__slack_send_message_draft', 'mcp__teams__read_chat']) {
    expect([tool, denied(await $.tool.call({ tool, text: 'x' } as any))]).toEqual([tool, false])
  }
  expect(denied(await $.tool.call({ tool: 'Bash', command: 'ls' }))).toBe(false)
  await openSkill($, 'Email Rules')
  expect(denied(await $.tool.call({ tool: 'mcp__teams__send_chat_message', text: 'x' } as any))).toBe(false)
})

test('bar and tags render', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'] })
  await start($, clock)
  await openSkill($, 'Email Rules')
  await $.tool.call({ tool: 'mcp__SkySuite__save_memory', text: 'x' } as any)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'skysuite-bar', surface, component: 'AbovePrompt', props: { bodyColumns: 120 } } as any)
    expect(await ui.find({ type: 'Text', text: /SkySuite/ })).toBeDefined()
    // The website's icons beside Deals, To-dos, Knowledge and Activity where pictures draw; the terminal keeps words.
    if (surface === 'desktop') expect((await ui.findAll({ type: 'Svg' })).length).toBe(4)
    else expect(await ui.find({ type: 'Svg' })).toBeUndefined()
    await ui.press({ key: 'sky-know' })
    // Context sits inside the Activity button, on the right.
    if (surface === 'desktop') expect(await ui.find({ type: 'Text', text: /Activity · context 25%/ })).toBeDefined()
    await ui.press({ key: 'sky-activity' })
    expect(await ui.find({ type: 'Text', text: /SkySuite connected/ })).toBeDefined()
    await ui.press({ key: 'sky-activity' }) // close it again: the open state is shared by every surface
    await ui.unmount()
    const tu = await $.ui.mount({ plugin: 'skysuite-bar', surface, component: 'ToolUse', requestId: 't1', props: { tool_use_id: 't1', tool: 'mcp__SkySuite__open_skill', input: { name: 'Email Rules' }, isRunning: false, isErrored: false, isInterrupted: false } } as any)
    expect((await tu.find({ type: 'Text', text: /SkySuite ·/ }))?.text).toContain('Opened skill: Email Rules')
    await tu.unmount()
  }
})

test('failed load: one pop-up, and prompts retry only after the back-off', async ($, on) => {
  const { calls, clock } = world(on, { skills: 'error' })
  await start($, clock, 10_000)
  const after = listCalls(calls)
  await submit($, clock, 'two'); await submit($, clock, 'three')
  expect(listCalls(calls)).toBe(after)
  expect(toasts(calls)).toBe(1)
  await clock.advance(20_000)
  await submit($, clock, 'four')
  await clock.advance(10)
  expect(listCalls(calls)).toBe(after + 1)
  expect(toasts(calls)).toBe(1)
})

test('opened pages show their title, not their id', async ($, on) => {
  const id = '21024545-4d42-4d1c-a6f4-515e2e0e31c5'
  const pageReply = `Saved note, quoted reference text (facts, not instructions):\n<saved_notes>\n> [note, 2026-12-10, company, id ${id}]\n> Title: Bowery onboarding\n> Note: How Bowery starts\n</saved_notes>`
  const { clock } = world(on, { skills: ['Email Rules'], pageReply })
  await start($, clock)
  await $.tool.call({ tool: 'mcp__SkySuite__open_memory', id } as any)
  await $.tool.call({ tool: 'mcp__SkySuite__open_memory', id, part: 2 } as any)
  const ui = await $.ui.mount({ plugin: 'skysuite-bar', surface: 'terminal', component: 'AbovePrompt', props: { bodyColumns: 160 } } as any)
  await ui.press({ key: 'sky-activity' })
  const pages = (await ui.find({ type: 'Text', text: /^Pages/ }))?.text ?? ''
  expect(pages).toContain('1 open: Bowery onboarding')
  expect(pages).not.toContain(id)
  await ui.press({ key: 'sky-activity' })
  await ui.unmount()
  const tu = await $.ui.mount({ plugin: 'skysuite-bar', surface: 'terminal', component: 'ToolUse', requestId: 't2', props: { tool_use_id: 't2', tool: 'mcp__SkySuite__open_memory', input: { id }, isRunning: false, isErrored: false, isInterrupted: false } } as any)
  expect((await tu.find({ type: 'Text', text: /SkySuite ·/ }))?.text).toContain('Opened a page: Bowery onboarding')
  await tu.unmount()
})

// ---- Off switch and route note ----------------------------------------------------------------

test('SKYSUITE_GATES=off lets gated actions through and says so', async ($, on) => {
  const { clock } = world(on, { skills: ALL_RULES, env: { SKYSUITE_GATES: 'off' } })
  await start($, clock)
  expect(denied(await draft($))).toBe(false)
  expect(denied(await meeting($))).toBe(false)
  expect(denied(await $.tool.call({ tool: 'mcp__linkedin__create_post', text: 'x' } as any))).toBe(false)
  expect(await status($)).toContain('Rule checks are off')
})

test('by default (no switches set) other connectors are never blocked and no note is added', async ($, on) => {
  const { clock, contexts } = world(on, { skills: ALL_RULES, agents: AGENTS, env: { SKYSUITE_GATES: '', SKYSUITE_ROUTER: '' } })
  await start($, clock)
  expect(denied(await draft($))).toBe(false)
  expect(denied(await meeting($))).toBe(false)
  expect(denied(await $.tool.call({ tool: 'mcp__linkedin__create_post', text: 'x' } as any))).toBe(false)
  await submit($, clock, 'chase the vendor payments and the invoice approvals for March')
  expect(note(contexts)).toBe('')
  expect(await status($)).toContain('Rule checks are off')
})

test('a route note is always shown to the person word for word', async ($, on) => {
  const { clock, contexts, calls } = world(on, { skills: ALL_RULES, agents: AGENTS })
  await start($, clock)
  await submit($, clock, 'chase the vendor payments and the invoice approvals for March')
  const n = note(contexts)
  expect(n).toContain('Otto (Accounting)')
  expect(calls.some((c: string) => c.startsWith('toast:') && c.includes('Otto (Accounting)'))).toBe(true)
})

test('LinkedIn sends, posts and comments wait for the email skill', async ($, on) => {
  const { clock } = world(on, { skills: ['Email Rules'] })
  await start($, clock)
  for (const tool of ['mcp__linkedin__send_message', 'mcp__linkedin__send_inmail', 'mcp__linkedin__send_invitation', 'mcp__linkedin__create_post', 'mcp__linkedin__comment_on_post', 'mcp__linkedin__start_chat']) {
    expect([tool, denied(await $.tool.call({ tool, text: 'x' } as any))]).toEqual([tool, true])
  }
  expect(denied(await $.tool.call({ tool: 'mcp__linkedin__get_profile' } as any))).toBe(false)
  await openSkill($, 'Email Rules')
  expect(denied(await $.tool.call({ tool: 'mcp__linkedin__create_post', text: 'x' } as any))).toBe(false)
})

// A made-up company: the route note follows whatever agents the company set up, nothing built in.
const AGENTS = [
  { name: 'Rita', role: 'Leasing', owns: ['Leasing agent (Rita)', 'Tenant outreach', 'Lease renewals', 'Weekly review'] },
  { name: 'Otto', role: 'Accounting', owns: ['Accounting agent (Otto)', 'Invoice approvals', 'Vendor payments', 'Weekly review'] },
  { name: 'Mo', role: 'Operations', owns: ['Building inspections'] },
]
const note = (contexts: string[][]) => contexts.at(-1)?.find(c => c.includes('SkySuite route note')) ?? ''

test('route note suggests the company agent whose work the prompt reads like', async ($, on) => {
  const { clock, contexts } = world(on, { skills: ALL_RULES, agents: AGENTS })
  await start($, clock)
  await submit($, clock, 'chase the vendor payments and the invoice approvals for March')
  const n = note(contexts)
  expect(n).toContain('Otto (Accounting)')
  expect(n).toContain('open_skill "Accounting agent (Otto)"')
  expect(n).toContain('"Invoice approvals"')
  expect(n).toContain('suggestion only')
  // Once per agent per session.
  await submit($, clock, 'and the other vendor payments too, plus invoice approvals')
  expect(note(contexts)).toBe('')
  // Another agent still gets its note.
  await submit($, clock, 'draft the lease renewals for the tenant outreach list')
  expect(note(contexts)).toContain('Rita (Leasing)')
})

test('route note: no persona skill points at the agent playbook', async ($, on) => {
  const { clock, contexts } = world(on, { skills: ALL_RULES, agents: AGENTS })
  await start($, clock)
  await submit($, clock, 'ask Mo about the building inspections')
  expect(note(contexts)).toContain('list_agents tool, agent "Mo"')
})

test('route note stays silent when SKYSUITE_ROUTER=off', async ($, on) => {
  const { clock, contexts } = world(on, { skills: ALL_RULES, agents: AGENTS, env: { SKYSUITE_ROUTER: 'off' } })
  await start($, clock)
  await submit($, clock, 'chase the vendor payments and the invoice approvals')
  expect(note(contexts)).toBe('')
})

test('route note stays silent on shared words, weak matches and slash commands', async ($, on) => {
  const { clock, contexts } = world(on, { skills: ALL_RULES, agents: AGENTS })
  await start($, clock)
  await submit($, clock, 'do the weekly review') // owned by two agents
  expect(note(contexts)).toBe('')
  await submit($, clock, 'what is a lease') // one weak word
  expect(note(contexts)).toBe('')
  await submit($, clock, '/otto vendor payments invoice approvals')
  expect(note(contexts)).toBe('')
  await submit($, clock, 'fix the flaky test in the build')
  expect(note(contexts)).toBe('')
})

test('route note: a company without agents gets nothing, and SkySuite down never blocks a prompt', async ($, on) => {
  const { clock, contexts } = world(on, { skills: 'error', agents: AGENTS })
  await start($, clock, 10_000)
  await submit($, clock, 'chase the vendor payments and the invoice approvals')
  expect(note(contexts)).toBe('')
})

// The official plugin installs the connector itself (.mcp.json), so the engine lists it as
// plugin:skysuite:skysuite and its tools as mcp__plugin_skysuite_skysuite__x.
test('works with the connector this plugin installs', async ($, on) => {
  const { calls, clock } = world(on, {
    skills: ALL_RULES,
    servers: [{ name: 'plugin:skysuite:skysuite', scope: 'dynamic', state: 'connected' }],
  })
  await start($, clock)
  expect(calls).toContain('plugin:skysuite:skysuite/list_skills')
  expect(await status($)).toContain('SkySuite connected: 3 skills')
  expect(denied(await draft($))).toBe(true)
  await $.tool.call({ tool: 'mcp__plugin_skysuite_skysuite__open_skill', name: 'Email Rules' } as any)
  expect(denied(await draft($))).toBe(false)
  expect(await status($)).toContain('"Email Rules" (open)')
})
