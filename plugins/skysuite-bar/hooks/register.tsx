import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AgentList, FeedItem, LoadState, SkillList } from '../types'

// SkySuite in Claude, made visible and strict.
// 1. SkySuite itself sends the company rules and newest notes when the connector connects (its MCP
//    instructions), so this plugin never repeats them in the prompt. It only reads the skill list,
//    to know which rules skill each gate waits on and to show the bar.
// 2. While working: a grey tag under each SkySuite action, a pop-up on saves.
// 3. Gates: an email, a meeting or a client setup change waits until the company's own rules skill for
//    it is opened this session. If SkySuite cannot be reached, all of them stay blocked (sends, drafts,
//    meeting creates, changes and cancels, client setup changes): there are no local backup copies of
//    the rules, and a calendar invite emails its attendees.
// 4. Route note: a prompt that reads like the work of one of the company's own SkySuite agents (from
//    list_agents: each agent's name, role and the skills it owns) gets a short note suggesting that agent's
//    playbook. A suggestion only, once per agent per session, and silent when no agent clearly fits.
// The bar above the prompt holds everything.
//
// Opt-in switches (environment variables). Both are OFF unless the person turns them on, because the
// Anthropic Software Directory Policy (2.E) bars interfering with other software's tools unless the user
// asked for it: SKYSUITE_GATES=on turns on the rule checks, SKYSUITE_ROUTER=on turns on the route note
// (which is also shown to the person as a pop-up each time, so nothing is added to Claude's context unseen).

// Loading. At session start the connector is often still connecting, so the first load waits for it
// (backing off between tries) and only reports a failure once the wait is over.
const CONNECT_WAIT_MS = 60_000
const START_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000, 30_000]
const REAL_ERROR_TRIES = 3
// Each connector call gets a short timeout, so a hung connector cannot stall anything.
const CALL_TIMEOUT_MS = 10_000
// How long a gated action waits for a skill list load in progress before deciding without it.
const GATE_WAIT_MS = 4000
// After a failed load, the next prompts retry no sooner than this (one step per failure in a row).
const RETRY_AFTER_MS = [15_000, 30_000, 60_000, 120_000, 300_000]

const load = atom({ plugin: 'skysuite-bar', key: 'load' } as const, { status: 'pending', skills: 0 } as LoadState, { shape: 'load-2' })
const feed = atom({ plugin: 'skysuite-bar', key: 'feed' } as const, [] as FeedItem[], { shape: 'feed-1' })
const lessons = atom({ plugin: 'skysuite-bar', key: 'lessons' } as const, 0, { shape: 'lessons-1' })
const opened = atom({ plugin: 'skysuite-bar', key: 'opened' } as const, [] as string[], { shape: 'opened-1' })
const skills = atom({ plugin: 'skysuite-bar', key: 'skills' } as const, { status: 'pending', names: [], ids: {} } as SkillList, { shape: 'skills-1' })
const tab = atom({ plugin: 'skysuite-bar', key: 'tab' } as const, '', { shape: 'tab-1' })
const agents = atom({ plugin: 'skysuite-bar', key: 'agents' } as const, { status: 'pending', list: [] } as AgentList, { shape: 'agents-1' })
const routed = atom({ plugin: 'skysuite-bar', key: 'routed' } as const, [] as string[], { shape: 'routed-1' })

// The bar's icons: the SkySuite website's own (lucide) for Knowledge (Orbit), Deals (Briefcase) and To-dos
// (ListTodo); Activity (what this session opened, saved and was stopped from, plus how full the context is)
// takes lucide's History. Grey reads on light and dark.
const NAV_ICONS = {
  activity: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  knowledge: '<circle cx="12" cy="12" r="3"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><path d="M10.4 21.9a10 10 0 0 0 9.941-15.416"/><path d="M13.5 2.1a10 10 0 0 0-9.841 15.416"/>',
  deals: '<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',
  todos: '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
}
const navIcon = (paths: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#8B8F98" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`

const ON = /^(on|1|true|yes)$/i
async function gatesOff($: any): Promise<boolean> {
  try { return !ON.test(String((await $.env.get('SKYSUITE_GATES')) ?? '').trim()) } catch { return true }
}
async function routerOff($: any): Promise<boolean> {
  try { return !ON.test(String((await $.env.get('SKYSUITE_ROUTER')) ?? '').trim()) } catch { return true }
}

// The SkySuite connector (not the admin one): mcp__SkySuite__x, mcp__skysuite__x, mcp__claude_ai_SkySuite__x,
// and the official SkySuite plugin's copy, mcp__plugin_skysuite_skysuite__x.
const SKYSUITE_TOOL = /^mcp__(claude_ai_|plugin_skysuite_)?skysuite(_\w+)?__(\w+)$/i
const ADMIN_TOOL = /^mcp__(claude_ai_)?skysuite[-_]admin([-_]dev)?__(\w+)$/i
// The server that answered as SkySuite this session. The desktop app lists a claude.ai connector
// under an id (badd72f2-...), not its name, so the name rules above miss it until it is learned.
let learnedServer: string | undefined
const toolPrefix = (server: string) => `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__`
// The SkySuite tool's own name (open_skill), or null for any other tool.
function skysuiteToolName(tool: string): string | null {
  const m = tool.match(SKYSUITE_TOOL)
  if (m) return m[3] ?? null
  if (learnedServer) {
    const p = toolPrefix(learnedServer)
    if (tool.startsWith(p) && /^\w+$/.test(tool.slice(p.length))) return tool.slice(p.length)
  }
  return null
}

const SAVES: Record<string, string> = {
  save_memory: 'Saved an instruction',
  suggest_lesson: 'Saved a lesson',
  add_deal_fact: 'Saved a deal fact',
  save_page: 'Saved a page',
  save_session_notes: 'Saved the session note',
  forget_memory: 'Removed an instruction',
  change_company_rule: 'Changed an instruction',
  update_skill: 'Changed a skill',
  undo_skill_edit: 'Undid a skill change',
  update_automation: 'Proposed a workflow change',
  undo_workflow_edit: 'Undid a workflow change',
  propose_data_fix: 'Proposed a data fix',
  convert_save_step: 'Proposed a workflow save change',
  create_todo: 'Created a to-do',
  update_todo: 'Changed a to-do',
  create_deal: 'Created a deal',
  move_stage: 'Moved a deal stage',
  set_deal_fields: 'Changed deal fields',
  log_activity: 'Logged an activity',
  add_contact: 'Added a contact',
  set_deal_task: 'Changed a deal task',
}

// Skill names are compared with spacing and case ignored, the same way on both sides.
const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

// Which skill must be open before an action. A gate uses the company's skill with the default name
// ("Email Rules", "Calendar Rules", "Standing Rules"), or else one whose name fits the job and ends in
// "Rules" or "Policy" (for example "Meeting Policy"). A company with no such skill gets no block for that job.
// When the skill list could not be read (SkySuite unreachable), every gated action blocks unless the
// default-named skill was opened earlier this session.
type Gate = { name: string; fallback: string; match: RegExp; test: RegExp }
const RULE_END = /\b(rules|policy)$/
const GATES: Gate[] = [
  {
    name: 'an email or message',
    fallback: 'Email Rules',
    match: /\b(e-?mails?|messages?|messaging|outreach)\b/,
    test: /^mcp__(outlook__(create_draft|create_reply_draft|create_reply_all_draft|update_draft|forward_\w+|send_\w+)|(claude_ai_)?Microsoft_365__outlook_(create_draft|create_reply_draft|create_reply_all_draft|update_draft|forward_mail|send_mail|send_draft)|(claude_ai_)?Microsoft_365__teams_(send_\w+|reply_\w+)|(claude_ai_)?teams__(send_\w+|post_\w+|reply_\w+)|(claude_ai_)?Slack__slack_(send_message|schedule_message)|linkedin__(send_\w+|create_post|comment_on_post|start_chat))$/i,
  },
  {
    name: 'a meeting',
    fallback: 'Calendar Rules',
    match: /\b(calendar|meetings?|scheduling)\b/,
    test: /^mcp__(calendar__(create_event|update_event|cancel_event)|(claude_ai_)?Microsoft_365__outlook_(create_event|update_event|delete_event))$/i,
  },
  {
    name: 'a client setup change',
    fallback: 'Standing Rules',
    match: /\b(standing|setup|set-up|changes?)\b/,
    test: /^mcp__(claude_ai_)?skysuite[-_]admin([-_]dev)?__(update_automation|update_skill|propose_data_fix|convert_save_step)$/i,
  },
]

// The company's skill a gate waits on, or null when the company has none for that job.
function gateSkill(gate: Gate, list: SkillList): string | null {
  if (list.status !== 'ok') return gate.fallback
  const exact = list.names.find(n => norm(n) === norm(gate.fallback))
  if (exact) return exact
  return list.names.find(n => gate.match.test(norm(n)) && RULE_END.test(norm(n))) ?? null
}

const text = (r: { content?: { type: string; text?: string }[] } | undefined) =>
  (r?.content ?? []).map(c => (c.type === 'text' ? c.text ?? '' : '')).join('\n')

const short = (s: unknown, n = 48) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function labelFor(tool: string, input: Record<string, unknown>): { kind: 'pull' | 'save'; label: string } | null {
  const admin = tool.match(ADMIN_TOOL)
  const name = skysuiteToolName(tool) ?? (admin ? admin[admin.length - 1] ?? '' : null)
  if (name == null) return null
  if (SAVES[name]) {
    const d = input.skill ?? input.name ?? input.title ?? input.automationName ?? input.company
    const what = d ? `: ${short(d, 50)}` : ''
    return { kind: 'save', label: `${SAVES[name]}${what}` }
  }
  switch (name) {
    case 'open_skill': return { kind: 'pull', label: `Opened skill: ${short(input.name)}` }
    case 'read_memory': return { kind: 'pull', label: 'Read instructions' }
    case 'search_memory': return { kind: 'pull', label: `Searched knowledge: "${short(input.query, 36)}"` }
    case 'open_memory': {
      const title = input.title ?? input.name ?? pageTitles.get(String(input.id ?? '').trim())
      return { kind: 'pull', label: title ? `Opened a page: ${short(title, 40)}` : 'Opened a page' }
    }
    case 'get_started': return { kind: 'pull', label: 'Read the Start here guide' }
    case 'list_skills': return { kind: 'pull', label: 'Listed skills' }
    case 'get_skill': return { kind: 'pull', label: `Opened skill: ${short(input.name ?? input.skill)}` }
    default: return { kind: 'pull', label: `Read: ${name.replace(/_/g, ' ')}` }
  }
}

// ---- Reaching the connector -------------------------------------------------------------------

const FALLBACK_SERVERS = ['SkySuite', 'claude.ai SkySuite', 'skysuite', 'plugin:skysuite:skysuite']
const isSkySuiteServer = (name: string) => /skysuite/i.test(name) && !/admin/i.test(name)
// Errors that mean "no such server here (yet)", not a real answer from SkySuite.
const MISSING = /no such server|server not found|unknown server|not connected|no connected MCP tool|no implementation|connector not found|not available/i

// names: servers to call. probe: other connected servers that may be SkySuite under an id name,
// tried only with the skill-list check, whose reply proves it is SkySuite.
type ServerPlan = { names: string[]; probe: string[]; problem?: string }

// The SkySuite servers to call, from the engine's own server list. Where the host serves no list,
// or the list does not hold the connector yet, the usual names are tried.
async function skysuiteServers($: any): Promise<ServerPlan> {
  let list: { name: string; state: string }[] | undefined
  try {
    const r = await $.state.get({ plugin: 'engine', key: 'servers' })
    list = r?.value
  } catch { /* the host serves no server list */ }
  const learned = learnedServer ? [learnedServer] : []
  if (!Array.isArray(list)) return { names: [...new Set([...learned, ...FALLBACK_SERVERS])], probe: [] }
  const sky = list.filter(s => isSkySuiteServer(String(s?.name ?? '')))
  if (!sky.length) {
    const probe = list
      .filter(s => s?.state === 'connected' && !/admin/i.test(String(s.name)) && !learned.includes(s.name))
      .map(s => String(s.name))
    return { names: [...new Set([...learned, ...FALLBACK_SERVERS])], probe }
  }
  const connected = sky.filter(s => s.state === 'connected').map(s => s.name)
  if (connected.length || sky.some(s => s.state === 'pending')) return { names: connected, probe: [] }
  const state = sky[0]?.state
  const problem = state === 'needs-auth'
    ? 'the SkySuite connector needs you to sign in (/mcp)'
    : state === 'disabled' ? 'the SkySuite connector is turned off (/mcp)' : 'the SkySuite connector failed to connect (/mcp)'
  return { names: [], probe: [], problem }
}

async function withTimeout<T>($: any, work: Promise<T>, ms: number, what: string): Promise<T> {
  const timer = ($.clock.sleep(ms) as Promise<void>).then(() => { throw new Error(`${what} timed out after ${ms / 1000}s`) })
  return Promise.race([work, timer])
}

type Attempt = { ok: true; body: string } | { ok: false; error: string; real: boolean }

// One try at a SkySuite tool on each SkySuite server, first answer wins. On failure it keeps the
// first real error from a server that exists, not the last "no such server".
async function callOnce($: any, tool: string, args: Record<string, unknown>, accept: (body: string) => boolean): Promise<Attempt> {
  const plan = await skysuiteServers($)
  let real: string | undefined
  for (const [server, probing] of [...plan.names.map(n => [n, false] as const), ...(tool === 'list_skills' ? plan.probe.map(n => [n, true] as const) : [])]) {
    let msg: string
    try {
      const r = await withTimeout($, $.mcp.call(server, tool, args) as Promise<any>, CALL_TIMEOUT_MS, `SkySuite ${tool}`)
      const body = text(r)
      if (!r?.isError && accept(body) && (!probing || parsePage(body) != null)) {
        learnedServer = server
        return { ok: true, body }
      }
      msg = body || 'empty reply'
    } catch (err) {
      msg = String((err as Error)?.message ?? err)
    }
    // A probed server that is not SkySuite says nothing about SkySuite.
    if (!probing && !real && !MISSING.test(msg)) real = short(msg, 80)
  }
  if (real) return { ok: false, error: real, real: true }
  if (plan.problem) return { ok: false, error: plan.problem, real: true }
  return { ok: false, error: 'SkySuite connector not found or not connected yet', real: false }
}

async function callSkySuite($: any, tool: string, args: Record<string, unknown>): Promise<any> {
  const a = await callOnce($, tool, args, () => true)
  if (!a.ok) throw new Error(a.error)
  try { return JSON.parse(a.body) } catch { return a.body }
}

// ---- What the bar and /skysuite-status show ---------------------------------------------------

type Line = { text: string; tone?: 'good' | 'bad' | 'dim' }

const isPage = (label: string) => /^(Opened a page|Saved a page)/.test(label)

function connectionText(l: LoadState): string {
  if (l.status === 'ok') return `SkySuite connected: ${l.skills} ${l.skills === 1 ? 'skill' : 'skills'}`
  if (l.status === 'failed') return `SkySuite not reachable: ${l.error}`
  return 'SkySuite is still connecting'
}

// Each gate with the skill it waits on now, and whether that skill is open.
function gateLines(list: SkillList, o: string[]): Line[] {
  const out: Line[] = []
  for (const g of GATES) {
    const skill = gateSkill(g, list)
    if (!skill) continue
    const isOpen = o.some(s => norm(s) === norm(skill))
    out.push({ text: `               ${g.name}: "${skill}" ${isOpen ? 'open' : 'not opened yet'}`, tone: isOpen ? 'good' : 'dim' })
  }
  return out
}

async function sessionLines($: any): Promise<Line[]> {
  const l = await read($, load)
  const o = await read($, opened)
  const n = await read($, lessons)
  const f = await read($, feed)
  const list = await read($, skills)
  const out: Line[] = []
  out.push({ text: `Connection     ${connectionText(l)}`, tone: l.status === 'ok' ? 'good' : l.status === 'failed' ? 'bad' : 'dim' })
  const gl = gateLines(list, o)
  if (await gatesOff($)) out.push({ text: 'Gates          off (set SKYSUITE_GATES=on to turn on)', tone: 'dim' })
  else if (gl.length) out.push({ text: 'Gates', tone: 'dim' }, ...gl)
  out.push({ text: `Skills         ${o.length} open${o.length ? `: ${o.join(', ')}` : ''}${n ? `  (${n} lessons)` : ''}`, tone: o.length ? undefined : 'dim' })
  const pages = [...new Set(f.filter(x => isPage(x.label)).map(x => x.label.replace(/^(Opened|Saved) a page:?\s*/, '')).filter(Boolean))]
  out.push({ text: `Pages          ${pages.length} open${pages.length ? `: ${pages.join(', ')}` : ''}`, tone: pages.length ? undefined : 'dim' })
  const changes = f.filter(x => x.kind === 'save')
  out.push({ text: `Changes        ${changes.length ? `${changes.length} this session` : 'none yet'}`, tone: changes.length ? undefined : 'dim' })
  for (const c of [...changes].reverse()) out.push({ text: `                ${c.label}`, tone: 'good' })
  const acts = [...f].reverse().filter(x => x.kind !== 'load' && x.kind !== 'save')
  if (acts.length) out.push({ text: 'Steps', tone: 'dim' })
  for (const item of acts) out.push({ text: `                ${item.kind === 'block' ? 'stopped  ' : ''}${item.label}`, tone: item.kind === 'block' ? 'bad' : 'dim' })
  return out
}

// Same figure as the app's own context meter: the /context breakdown (compaction window).
async function contextPct($: any): Promise<number | null> {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const b = u?.context?.breakdown
    if (b && typeof b.percentage === 'number') return Math.round(b.percentage)
    const c = u?.context
    if (c?.tokens && c?.window) return Math.round((c.tokens / c.window) * 100)
    return typeof c?.percent === 'number' ? Math.round(c.percent) : null
  } catch { return null }
}

// JSON objects found in a tool result: its text, and any string inside it that parses.
function replyObjects(ran: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v == null) return
    if (typeof v === 'string') {
      const t = v.trim()
      if (t.startsWith('{')) { try { const j = JSON.parse(t); if (j && typeof j === 'object') out.push(j) } catch { /* not JSON */ } }
      return
    }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return }
    if (typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(x => walk(x, depth + 1))
  }
  walk(ran, 0)
  return out
}

// Lessons in an open_skill reply: its JSON carries a "lessons" list.
function lessonCount(ran: unknown): number {
  for (const j of replyObjects(ran)) if (Array.isArray(j.lessons)) return j.lessons.length
  return 0
}

// The skill an open_skill call opened. It takes a name or an id, so: the name in the reply, else the
// name list_skills gave for that id, else what was asked for.
function openedName(asked: string, ran: unknown, list: SkillList): string {
  const known = (n: string) => list.names.find(x => norm(x) === norm(n))
  for (const j of replyObjects(ran)) {
    const skill = j.skill as { name?: unknown } | undefined
    const n = typeof j.name === 'string' ? j.name : typeof skill?.name === 'string' ? skill.name : ''
    if (n && (list.status !== 'ok' || known(n))) return known(n) ?? n
  }
  const byId = list.ids[asked.trim()]
  if (byId) return byId
  return known(asked) ?? asked.replace(/\s+/g, ' ').trim()
}

// The title of the page an open_memory call opened, from its reply ("> Title: ..." or, untitled,
// "> Note: ..."). Claude passes only the page's id, so the id is never shown when the reply names it.
const pageTitles = new Map<string, string>()
function openedPageTitle(ran: unknown): string {
  let found = ''
  const walk = (v: unknown, depth: number) => {
    if (found || depth > 6 || v == null) return
    if (typeof v === 'string') {
      const m = v.match(/^> Title: (.+)$/m) ?? v.match(/^> Note: (.+)$/m)
      if (m) found = (m[1] ?? '').trim()
      return
    }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return }
    if (typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(x => walk(x, depth + 1))
  }
  walk(ran, 0)
  return found
}

async function addFeed($: any, item: FeedItem) {
  await update($, feed, list => [...list, item].slice(-300))
}


// ---- Loading the skill list (the only thing read at start; never put in the prompt) -----------

let loading: Promise<void> | null = null
let failures = 0
let nextRetryAt = 0
let toldFailure = false

type SkillPage = { skills: { name?: unknown; id?: unknown }[]; nextPage?: unknown }
const parsePage = (body: string): SkillPage | null => {
  try {
    const j = JSON.parse(body)
    return j && typeof j === 'object' && Array.isArray(j.skills) ? j : null
  } catch { return null }
}

// Reads the company's skill list. The first page doubles as the connection check: at session start it
// waits for a connector that is still connecting. A list that could not be read is kept as `failed`,
// not as an empty list.
async function loadSkills($: any, patient: boolean) {
  const started = await $.clock.now()
  let tries = 0
  let attempt: Attempt
  for (;;) {
    attempt = await callOnce($, 'list_skills', { page: 1 }, b => parsePage(b) != null)
    tries++
    if (attempt.ok || !patient) break
    const waited = (await $.clock.now()) - started
    if (attempt.real ? tries >= REAL_ERROR_TRIES : waited >= CONNECT_WAIT_MS) break
    await $.clock.sleep(START_BACKOFF_MS[Math.min(tries - 1, START_BACKOFF_MS.length - 1)] ?? 1000)
  }

  const now = await $.clock.now()
  if (attempt.ok) {
    const names: string[] = []
    const ids: Record<string, string> = {}
    const take = (p: SkillPage) => {
      for (const sk of p.skills) {
        if (typeof sk?.name !== 'string') continue
        names.push(sk.name)
        if (sk.id != null && String(sk.id)) ids[String(sk.id)] = sk.name
      }
    }
    let p = parsePage(attempt.body) as SkillPage
    take(p)
    try {
      for (let page = 2; page <= 10 && p.nextPage; page++) {
        const j = await callSkySuite($, 'list_skills', { page })
        const more = j && typeof j === 'object' && Array.isArray(j.skills) ? (j as SkillPage) : null
        if (!more) break
        take(more)
        p = more
      }
    } catch { /* keep the pages read so far */ }
    await update($, skills, () => ({ status: 'ok' as const, names, ids }))
    await update($, load, () => ({ status: 'ok' as const, skills: names.length, at: now }))
    await addFeed($, { id: `load-${now}`, kind: 'load', label: `Connected to SkySuite (${names.length} skills)`, at: now })
    failures = 0
    nextRetryAt = 0
    toldFailure = false
    if (!(await routerOff($))) void loadAgents($)
    return
  }

  failures++
  nextRetryAt = now + (RETRY_AFTER_MS[Math.min(failures - 1, RETRY_AFTER_MS.length - 1)] ?? 60_000)
  const error = attempt.ok ? '' : attempt.error
  await update($, skills, s => (s.status === 'ok' ? s : { status: 'failed' as const, names: [], ids: {} }))
  await update($, load, l => (l.status === 'ok' ? l : { status: 'failed' as const, skills: 0, error, at: now }))
  // One pop-up per failure, not one per retry.
  if (!toldFailure) {
    toldFailure = true
    await addFeed($, { id: `load-${now}`, kind: 'block', label: `SkySuite not reachable: ${error}`, at: now })
    $.ui.toast((await gatesOff($))
      ? 'SkySuite is not reachable yet. See the SkySuite bar.'
      : 'SkySuite is not reachable: emails, messages, meetings and client setup changes stay blocked until it connects. See the SkySuite bar.')
  }
}

// ---- Route note: which of the company's agents a prompt looks like ------------------------------

// The company's agents, read once SkySuite answers. Best effort: no agents, no note.
async function loadAgents($: any) {
  try {
    const j = await callSkySuite($, 'list_agents', {})
    const raw = j && typeof j === 'object' && Array.isArray(j.agents) ? j.agents : null
    if (!raw) return
    const list = raw
      .filter((a: any) => typeof a?.name === 'string' && a.name.trim())
      .map((a: any) => ({
        name: String(a.name).trim(),
        role: String(a.role ?? a.title ?? '').trim(),
        title: String(a.title ?? '').trim(),
        skills: (Array.isArray(a.owns) ? a.owns : [])
          .filter((o: any) => typeof o?.name === 'string' && (o.kind == null || o.kind === 'skill'))
          .map((o: any) => String(o.name)),
      }))
    await update($, agents, () => ({ status: 'ok' as const, list }))
  } catch { /* no route note this session */ }
}

// Words too common in skill names and prompts to say whose work something is.
const STOP = new Set(('a an and are as at be by can could do does for from get has have how i in into is it its me my ' +
  'need not of on or our out over please run runs should so some than that the their them then there these this ' +
  'those to up us was we what when where which who why will with would you your agent agents skill skills daily ' +
  'weekly monthly review reviews check checks process rules rule policy lessons lesson reference pass guide playbook ' +
  'template templates update updates work working make new next prep company client clients our own demo').split(' '))

const words = (s: string) => norm(s).replace(/[^a-z0-9' -]+/g, ' ').split(/[\s-]+/)
  .map(w => w.replace(/'s$/, '').replace(/'/g, ''))
  .map(w => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
  .filter(w => w.length >= 3 && !STOP.has(w))

type Pick = { agent: AgentList['list'][number]; persona: string | null; fits: string[] }

// The agent a prompt reads like, or null. Words count only when one agent alone owns them: its name
// (3), its role (2), a word from one of its skills (1). A pick needs 2 or more and a clear lead.
function pickAgent(prompt: string, list: AgentList['list']): Pick | null {
  if (list.length < 2) return null
  const said = new Set(words(prompt))
  if (!said.size) return null
  const owners = new Map<string, Set<number>>()
  const own = (w: string, i: number) => { const s = owners.get(w) ?? new Set<number>(); s.add(i); owners.set(w, s) }
  list.forEach((a, i) => {
    for (const w of [...words(a.name), ...words(a.role), ...words(a.title), ...a.skills.flatMap(words)]) own(w, i)
  })
  const solo = (w: string, i: number) => owners.get(w)?.size === 1 && owners.get(w)?.has(i)
  const scored = list.map((a, i) => {
    let score = 0
    const seen = new Set<string>()
    const add = (w: string, pts: number) => { if (!seen.has(w) && said.has(w) && solo(w, i)) { seen.add(w); score += pts } }
    words(a.name).forEach(w => add(w, 3))
    ;[...words(a.role), ...words(a.title)].forEach(w => add(w, 2))
    a.skills.flatMap(words).forEach(w => add(w, 1))
    const fits = a.skills.filter(sk => words(sk).some(w => said.has(w) && solo(w, i)))
    return { a, score, fits }
  }).sort((x, y) => y.score - x.score)
  const [top, second] = scored
  if (!top || top.score < 2 || (second && second.score >= top.score)) return null
  const nameWords = words(top.a.name)
  const persona = top.a.skills.find(sk => nameWords.length > 0 && nameWords.every(w => words(sk).includes(w))) ?? null
  return { agent: top.a, persona, fits: top.fits.filter(f => f !== persona).slice(0, 3) }
}

// Agent names, roles and skill names come from the company's SkySuite: one line each, capped.
const clean = (t: string, max = 80) => String(t ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)

function routeNote(raw: Pick): string {
  const p = { agent: { ...raw.agent, name: clean(raw.agent.name, 40), role: clean(raw.agent.role ?? '', 40) }, persona: raw.persona ? clean(raw.persona) : null, fits: raw.fits.map(f => clean(f)) }
  const who = p.agent.role ? `${p.agent.name} (${p.agent.role})` : p.agent.name
  const read = p.persona
    ? `open_skill "${p.persona}" in SkySuite`
    : `read its playbook with the SkySuite list_agents tool, agent "${p.agent.name}"`
  const fits = p.fits.length ? `, plus the skill that fits the job (${p.fits.map(f => `"${f}"`).join(', ')})` : ''
  return `[SkySuite route note, a suggestion only] This message looks like work for the company's ${who} agent. ` +
    `If it is, ${read} before answering${fits}, and work the way it says. ` +
    'If it clearly is not, ignore this note. The person may always choose differently.'
}

// Prompts the person typed (or sent from the app or an SDK host); not notifications, peers or plugins.
const PERSON = new Set(['composer', 'bridge'])

async function routeContext($: any, e: any): Promise<string | null> {
  if (e.command || e.isMeta) return null
  if (e.origin?.kind && !PERSON.has(e.origin.kind)) return null
  const text = String(e.text ?? '')
  if (!text.trim() || text.trim().startsWith('/')) return null
  const a = await read($, agents)
  if (a.status !== 'ok') return null
  if (await routerOff($)) return null
  const p = pickAgent(text, a.list)
  if (!p) return null
  const done = await read($, routed)
  if (done.some(n => norm(n) === norm(p.agent.name))) return null
  await update($, routed, list => [...list, p.agent.name])
  const now = await $.clock.now()
  const note = routeNote(p)
  // Kept in the Activity list in full, so the person can read every note Claude was given.
  await addFeed($, { id: `route-${now}`, kind: 'pull', label: `Note to Claude: ${note}`, at: now })
  // Shown to the person word for word, so the note is never hidden guidance (Directory Policy 2.G).
  $.ui.toast(note)
  return note
}

function ensureLoaded($: any, patient: boolean) {
  if (!loading) loading = loadSkills($, patient).finally(() => { loading = null })
  return loading
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'skysuite-status', description: 'Show what this session opened from and saved to SkySuite' })
    await update($, load, l => (l.status === 'ok' ? l : { status: 'pending' as const, skills: 0 }))
    $.ui.status(undefined)
    void ensureLoaded($, true)
    return next(e)
  })

  // After a failure, a prompt starts a retry in the background once the back-off is over. It never waits.
  // With SKYSUITE_ROUTER=on, a prompt that reads like one agent's work gets a route note beside it, also shown to the person.
  on('prompt.submit', async ($, e, next) => {
    const l = await read($, load)
    if (l.status === 'failed' && !loading && (await $.clock.now()) >= nextRetryAt) void ensureLoaded($, false)
    let note: string | null = null
    try { note = await routeContext($, e) } catch { /* a suggestion is never worth breaking a prompt */ }
    return next(note ? { ...e, context: [...(e.context ?? []), note] } : e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const input = e as unknown as Record<string, unknown>

    const gate = GATES.find(g => g.test.test(tool))
    if (gate && !(await gatesOff($))) {
      let list = await read($, skills)
      if (list.status !== 'ok') {
        await Promise.race([ensureLoaded($, false), $.clock.sleep(GATE_WAIT_MS)])
        list = await read($, skills)
      }
      const o = await read($, opened)
      const now = await $.clock.now()
      const skill = gateSkill(gate, list)
      const isOpen = !!skill && o.some(s => norm(s) === norm(skill))
      if (list.status === 'ok') {
        if (skill && !isOpen) {
          await addFeed($, { id: e.tool_use_id, kind: 'block', label: `Blocked ${gate.name}: "${skill}" not opened yet`, at: now })
          return { deny: `SkySuite: open the "${skill}" skill first (open_skill with name "${skill}"), follow it, then retry.` }
        }
      } else if (!isOpen) {
        // SkySuite cannot be reached (or has not answered yet), so the skill cannot be checked or opened.
        const l = await read($, load)
        const why = l.status === 'failed' ? `SkySuite is not reachable (${l.error})` : 'SkySuite has not connected yet'
        await addFeed($, { id: e.tool_use_id, kind: 'block', label: `Blocked ${gate.name}: SkySuite not reachable`, at: now })
        return { deny: `SkySuite: ${gate.name} is blocked because ${why}, so the "${gate.fallback}" skill cannot be opened. Open it with open_skill once SkySuite connects (or tell the person), then retry.` }
      }
    }

    const label = labelFor(tool, input)
    const ran = await next(e)
    if (!label) return ran

    const failed = ran.deny !== undefined || ran.isError === true
    const now = await $.clock.now()
    if (failed) {
      await addFeed($, { id: e.tool_use_id, kind: 'block', label: `Failed: ${label.label}`, at: now })
      return ran
    }
    if (/__open_memory$/.test(tool)) {
      const title = openedPageTitle(ran)
      if (title) {
        pageTitles.set(String(input.id ?? '').trim(), title)
        label.label = `Opened a page: ${short(title, 40)}`
      }
    }
    await addFeed($, { id: e.tool_use_id, kind: label.kind, label: label.label, at: now })
    if (skysuiteToolName(tool) === 'open_skill') {
      const name = short(openedName(String(input.name ?? ''), ran, await read($, skills)), 80)
      const before = await read($, opened)
      if (name && !before.some(s => norm(s) === norm(name))) {
        await update($, opened, list => (list.some(s => norm(s) === norm(name)) ? list : [...list, name]))
        const n = lessonCount(ran)
        if (n) await update($, lessons, x => x + n)
      }
    }
    // A SkySuite tool that just worked means the connector is back: read the skill list again.
    if (skysuiteToolName(tool) != null) {
      const l = await read($, load)
      if (l.status !== 'ok' && !loading) void ensureLoaded($, false)
    }
    if (label.kind === 'save') $.ui.toast(`SkySuite: ${label.label}`)
    return ran
  }).catch(async ($, e, next) => {
    const why = String((next.error as { message?: string } | undefined)?.message ?? next.error ?? 'unknown')
    if (next.called) return next(e)
    const gate = GATES.find(g => g.test.test(String(e.tool)))
    return gate && !(await gatesOff($)) ? { deny: `SkySuite: the ${gate.name} check failed (${why.slice(0, 200)}), so it is blocked to be safe.` } : next(e)
  })

  // A small grey tag under each SkySuite action in the chat.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    const props = e.props as { tool: string; input: unknown; isRunning: boolean; isErrored: boolean }
    const label = labelFor(String(props.tool), (props.input ?? {}) as Record<string, unknown>)
    if (!label || props.isRunning) return row
    const { Box, Text } = $.ui.resolve(e)
    const tag = props.isErrored ? `SkySuite · did not work: ${label.label}` : `SkySuite · ${label.label}`
    return (
      <Box flexDirection="column">
        {row}
        <Text dimColor color={label.kind === 'save' && !props.isErrored ? 'success' : undefined}>  {tag}</Text>
      </Box>
    )
  })

  // The one SkySuite bar, one row: logo and the SkySuite screens on the left (each opens the one connected
  // in-chat screen on that tab); on the right one Activity button, which shows how full the context is and
  // opens what this session opened, saved and was stopped from.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const l = await read($, load)
    const t = await read($, tab)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const pct = await contextPct($)
    const show = (tool: string, what: string) => () => {
      void $.prompt.submit({ text: `Open the SkySuite ${what} view: call the SkySuite ${tool} tool now and add no commentary.` })
    }
    const toggle = () => update($, tab, cur => (cur === 'Session' ? '' : 'Session'))
    const ok = l.status === 'ok'
    const summary = l.status === 'failed' ? '✗ SkySuite not reachable' : 'connecting…'
    const lines = t === 'Session' ? await sessionLines($) : []
    const tone = (x: Line) => (x.tone === 'good' ? 'success' : x.tone === 'bad' ? 'error' : undefined)
    // Each button with the website's own icon for that section, where the surface draws pictures (not the terminal).
    // The icon sits inside the button: a plain (chromeless) card whose own grey Box is the button, so the
    // desktop does not wrap it in its taller native button and the bar keeps its one-line height.
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const nav = (key: string, label: string, icon: string, onPress: () => void, dim?: boolean, color?: string) =>
      Svg ? (
        <Button key={key} label={label} plain onPress={onPress}>
          <Box key={`${key}-pill`} flexDirection="row" alignItems="center" gap={1} paddingX={1} backgroundColor="#EBEBEB" hover={{ backgroundColor: '#E0E0E0' }}>
            <Svg source={navIcon(icon)} alt={label} width={12} height={12} />
            <Text dimColor={dim} color={color}>{label}</Text>
          </Box>
        </Button>
      ) : (
        <Button key={key} label={label} dimColor={dim} onPress={onPress} />
      )
    const full = pct != null && pct >= 80
    const activity = `${t === 'Session' ? '▾' : '▸'} Activity${ok ? '' : ` ${summary}`}${pct != null ? ` · context ${pct}%` : ''}`
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text color="#2E9BF0" bold>☁ SkySuite</Text>
          {nav('sky-pipe', 'Deals', NAV_ICONS.deals, show('list_pipeline', 'Deals'))}
          {nav('sky-todos', 'To-dos', NAV_ICONS.todos, show('show_todos', 'To-dos'))}
          {nav('sky-know', 'Knowledge', NAV_ICONS.knowledge, show('show_knowledge', 'Knowledge'))}
          <Box flexGrow={1} />
          {nav('sky-activity', activity, NAV_ICONS.activity, toggle, l.status !== 'failed' && !full, full ? 'error' : undefined)}
        </Box>
        {lines.length > 0 && (
          <Box flexDirection="column" marginTop={1} paddingLeft={1}>
            {lines.map((x, i) => (
              <Text key={`sky-line-${i}`} dimColor={x.tone === 'dim'} color={tone(x)}>{short(x.text, 200)}</Text>
            ))}
          </Box>
        )}
      </Box>
    )
  })

  on('command.run', { command: 'skysuite-status' }, async $ => {
    const l = await read($, load)
    const o = await read($, opened)
    const list = await read($, skills)
    const gates = GATES.map(g => ({ g, skill: gateSkill(g, list) })).filter(x => x.skill)
      .map(({ g, skill }) => `${g.name} waits on "${skill}" (${o.some(s => norm(s) === norm(skill as string)) ? 'open' : 'not opened yet'})`)
    const lines = [`${connectionText(l)}.`]
    const off = await gatesOff($)
    if (off) lines.push('Rule checks are off (set SKYSUITE_GATES=on to turn them on): emails, meetings and setup changes are not checked.')
    else if (l.status === 'failed') lines.push('Emails, messages, meetings and client setup changes are blocked until it connects.')
    if (gates.length && !off) lines.push(`Gates: ${gates.join('; ')}.`)
    lines.push(`Skills open: ${o.length ? o.join(', ') : 'none yet'}.`)
    return { text: lines.join('\n') }
  })
}
