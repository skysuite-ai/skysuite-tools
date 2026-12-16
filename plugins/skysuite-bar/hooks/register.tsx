import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AgentList, FeedItem, LoadedItem, LoadState, SkillList } from '../types'

// SkySuite in Claude, made visible.
// 1. SkySuite itself sends the company rules and newest notes when the connector connects (its MCP
//    instructions), so this plugin never repeats them in the prompt. A company rule says which rules
//    skill to open before an email, a meeting or a client setup change, so the plugin blocks nothing.
//    It reads the skill list only to show the bar.
// 2. While working: a grey tag under each SkySuite action, a pop-up on saves.
// 3. Agents: the Agents button lists the company's SkySuite agents. Picking one tints the bar in that
//    agent's colour, and each prompt then tells Claude to work as that agent (its playbook first) until
//    the person picks another or Auto.
// 4. Route note (Auto only): a prompt that reads like the work of one of the company's own SkySuite agents (from
//    list_agents: each agent's name, role and the skills it owns) gets a short note suggesting that agent's
//    playbook. A suggestion only, once per agent per session, and silent when no agent clearly fits.
// The bar above the prompt holds everything.
//
// Opt-in switch (environment variable), OFF unless the person turns it on, because the Anthropic
// Software Directory Policy (2.E) bars interfering with other software's tools unless the user asked
// for it: SKYSUITE_ROUTER=on turns on the route note (also shown to the person as a pop-up each time,
// so nothing is added to Claude's context unseen). Picking an agent in the bar is the person's own
// choice, so it needs no switch.

// Loading. At session start the connector is often still connecting, so the first load waits for it
// (backing off between tries) and only reports a failure once the wait is over.
const CONNECT_WAIT_MS = 60_000
const START_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000, 30_000]
const REAL_ERROR_TRIES = 3
// Each connector call gets a short timeout, so a hung connector cannot stall anything.
const CALL_TIMEOUT_MS = 10_000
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
// Tokens Claude read this session: each response's input added up (a running total, so a reload keeps it).
// The agent the person picked in the bar ('' = Auto: Claude decides, with the route note if it is on).
const chosen = atom({ plugin: 'skysuite-bar', key: 'chosen' } as const, '', { shape: 'chosen-1' })
const tokensRead = atom({ plugin: 'skysuite-bar', key: 'tokensRead' } as const, 0, { shape: 'tokensRead-1' })
// What loaded into Claude's context this session (display only: never fed back into the chat).
const loaded = atom({ plugin: 'skysuite-bar', key: 'loaded' } as const, [] as LoadedItem[], { shape: 'loaded-1' })

// The bar's icons: the SkySuite website's own (lucide) for Knowledge (Orbit), Deals (Briefcase) and To-dos
// (ListTodo); Activity (what this session opened, saved and was stopped from, plus how full the context is)
// takes lucide's History. Grey reads on light and dark.
const NAV_ICONS = {
  agents: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  activity: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  knowledge: '<circle cx="12" cy="12" r="3"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><path d="M10.4 21.9a10 10 0 0 0 9.941-15.416"/><path d="M13.5 2.1a10 10 0 0 0-9.841 15.416"/>',
  deals: '<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',
  todos: '<rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
}
const navIcon = (paths: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#8B8F98" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`

const ON = /^(on|1|true|yes)$/i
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
  const tried = [...plan.names, ...(tool === 'list_skills' ? plan.probe : [])]
  return { ok: false, error: `SkySuite connector not found (tried ${short(tried.join(', ') || 'none', 120)})`, real: false }
}

async function callSkySuite($: any, tool: string, args: Record<string, unknown>): Promise<any> {
  const a = await callOnce($, tool, args, () => true)
  if (!a.ok) throw new Error(a.error)
  try { return JSON.parse(a.body) } catch { return a.body }
}

// ---- What the bar and /skysuite-status show ---------------------------------------------------

const isPage = (label: string) => /^(Opened a page|Saved a page)/.test(label)

function connectionText(l: LoadState): string {
  if (l.status === 'ok') return `SkySuite connected: ${l.skills} ${l.skills === 1 ? 'skill' : 'skills'}`
  if (l.status === 'failed') return `SkySuite not reachable: ${l.error}`
  return 'SkySuite is still connecting'
}

// What the Activity sheet shows. Left: what loaded into the chat, at start and then per agent, each
// item marked as SkySuite's or Claude's own. Right: what Claude did (changes, then other steps).
// Everything is collapsed to one line per group until the person opens it.
type Item = { text: string; tone?: 'good' | 'bad' | 'dim' }
type Shown = Omit<LoadedItem, 'agent' | 'at'>
type LoadGroup = { key: string; name: string; color?: string; items: Shown[] }
type Sheet = { start: LoadGroup | null; agents: LoadGroup[]; changes: Item[]; steps: Item[]; split: { sky: number; claude: number; shared: number } | null }

const baseName = (p: unknown) => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''

// What Claude had before the first message, from the app's own /context breakdown.
function startItems(b: any): Shown[] {
  if (!b || !Array.isArray(b.categories)) return []
  const cat = (id: string) => Number(b.categories.find((c: any) => c?.id === id)?.tokens ?? 0)
  const out: Shown[] = []
  const add = (src: Shown['src'], kind: Shown['kind'], label: string, tokens: number) => { if (tokens > 0) out.push({ src, kind, label, tokens }) }
  add('claude', 'instructions', "Claude's system prompt", cat('system_prompt'))
  add('claude', 'tools', "Claude's built-in tools", cat('system_tools'))
  for (const f of (Array.isArray(b.memoryFiles) ? b.memoryFiles : [])) add('claude', 'instructions', `${baseName(f?.path)}${f?.type ? ` (${f.type})` : ''}`, Number(f?.tokens ?? 0))
  const servers = new Map<string, { n: number; tokens: number }>()
  for (const t of (Array.isArray(b.mcpTools) ? b.mcpTools : [])) {
    if (t?.isLoaded === false) continue // a deferred tool: its schema is not in the window
    const k = String(t?.serverName ?? '')
    const cur = servers.get(k) ?? { n: 0, tokens: 0 }
    servers.set(k, { n: cur.n + 1, tokens: cur.tokens + Number(t?.tokens ?? 0) })
  }
  for (const [server, v] of servers) {
    const sky = isSkySuiteServer(server) || server === learnedServer
    add(sky ? 'sky' : 'claude', 'tools', `${sky ? 'SkySuite' : prettyServer(server)} tools (${v.n})`, v.tokens)
  }
  add('shared', 'instructions', 'Connector instructions (SkySuite rules and notes, plus other connectors)', cat('mcp_instructions'))
  const total = Number(b.skills?.totalSkills ?? 0)
  add('claude', 'skill', `Skill list${total ? ` (${total})` : ''}`, cat('skills'))
  add('claude', 'tools', 'Agent list', cat('custom_agents'))
  return out
}

async function sheet($: any, breakdown: any, tokensNow: number | null): Promise<Sheet> {
  const f = await read($, feed)
  const l = await read($, loaded)
  const changes = [...f].reverse().filter(x => x.kind === 'save')
  const steps = [...f].reverse().filter(x => x.kind !== 'load' && x.kind !== 'save' && !isPage(x.label) && !/^Opened skill/.test(x.label))
  const st = startItems(breakdown)
  const groups = new Map<string, LoadGroup>()
  for (const x of l) {
    const key = x.agent ? `agent:${norm(x.agent)}` : 'agent:'
    const g = groups.get(key) ?? { key, name: x.agent || 'Auto', color: x.agent ? agentColor(x.agent).fg : undefined, items: [] }
    g.items.push({ src: x.src, kind: x.kind, label: x.label, tokens: x.tokens })
    groups.set(key, g)
  }
  const all = [...st, ...l]
  const sum = (src: Shown['src']) => all.filter(x => x.src === src).reduce((n, x) => n + (x.tokens || 0), 0)
  const used = Number(breakdown?.totalTokens ?? tokensNow ?? 0)
  const sky = sum('sky')
  const shared = sum('shared')
  const split = used > 0 ? { sky, shared, claude: Math.max(0, used - sky - shared) } : null
  return {
    start: st.length ? { key: 'start', name: 'At start', items: st } : null,
    agents: [...groups.values()],
    changes: changes.map(c => ({ text: c.label, tone: 'good' as const })),
    steps: steps.slice(0, 40).map(x => ({ text: x.kind === 'block' ? `Stopped: ${x.label}` : x.label, tone: x.kind === 'block' ? 'bad' as const : 'dim' as const })),
    split,
  }
}

const KIND_TAG: Record<LoadedItem['kind'], string> = {
  instructions: 'INSTRUCTIONS', skill: 'SKILL', page: 'PAGE', memory: 'MEMORY', data: 'DATA',
  file: 'FILE', web: 'WEB', connector: 'CONNECTOR', tools: 'TOOLS',
}
const SRC = {
  sky: { glyph: '☁', color: '#2E9BF0' },
  claude: { glyph: '✳', color: '#D97757' },
  shared: { glyph: '☁✳', color: '#8B8F98' },
} as const

// One line for a closed group: "☁ playbook, 3 skills, 2 pages · ✳ 4" (at start: counts and size).
function groupSummary(g: LoadGroup): string {
  const sky = g.items.filter(x => x.src === 'sky')
  const claude = g.items.filter(x => x.src === 'claude').length
  const count = (kind: Shown['kind'], one: string, many: string) => {
    const n = sky.filter(x => x.kind === kind && !/ playbook$/.test(x.label)).length
    return n ? (n === 1 ? `1 ${one}` : `${n} ${many}`) : ''
  }
  const parts = [
    sky.some(x => / playbook$/.test(x.label)) ? 'playbook' : '',
    count('instructions', 'instructions', 'instructions'), count('skill', 'skill', 'skills'), count('page', 'page', 'pages'),
    count('memory', 'search', 'searches'), count('data', 'read', 'reads'), count('tools', 'tool set', 'tool sets'),
  ].filter(Boolean)
  const tokens = g.items.reduce((n, x) => n + (x.tokens || 0), 0)
  return [parts.length ? `☁ ${parts.join(', ')}` : '', claude ? `✳ ${claude} from Claude` : '', tokens ? `~${kTokens(tokens)}` : '']
    .filter(Boolean).join('  ·  ')
}

// Rough tokens a tool result adds: its text over four.
function estTokens(ran: unknown): number {
  let chars = 0
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v == null) return
    if (typeof v === 'string') { chars += v.length; return }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return }
    if (typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(x => walk(x, depth + 1))
  }
  walk((ran as any)?.result ?? ran, 0)
  return Math.round(chars / 4)
}

const prettyServer = (server: string) => {
  const t = server.replace(/^claude_ai_/i, '').replace(/[_-]+/g, ' ').trim()
  return t ? t[0]!.toUpperCase() + t.slice(1) : 'Connector'
}
const sentence = (t: string) => (t ? t[0]!.toUpperCase() + t.slice(1) : t)

// What a tool call loaded into the chat, or null for one that loads nothing worth listing (edits,
// shell commands, searches of the code) and for SkySuite saves (those are changes).
function loadedFor(tool: string, input: Record<string, unknown>, ran: unknown, list: SkillList): Omit<Shown, 'tokens'> | null {
  const sky = skysuiteToolName(tool)
  if (sky != null) {
    if (SAVES[sky]) return null
    switch (sky) {
      case 'open_skill': case 'get_skill':
        return { src: 'sky', kind: 'skill', label: short(openedName(String(input.name ?? input.skill ?? ''), ran, list), 60) }
      case 'open_memory': {
        const t = openedPageTitle(ran) || pageTitles.get(String(input.id ?? '').trim()) || String(input.title ?? '')
        return { src: 'sky', kind: 'page', label: t ? short(t, 60) : 'A page' }
      }
      case 'read_memory': return { src: 'sky', kind: 'instructions', label: 'Rules and saved notes' }
      case 'get_started': return { src: 'sky', kind: 'instructions', label: 'Start here guide' }
      case 'list_agents': {
        const a = input.agent ?? input.name ?? input.agentName
        return { src: 'sky', kind: 'instructions', label: a ? `${short(a, 30)} playbook` : 'Agent list' }
      }
      case 'search_memory': return { src: 'sky', kind: 'memory', label: `Search: "${short(input.query, 40)}"` }
      default: {
        const d = input.name ?? input.deal ?? input.query ?? input.q ?? input.title
        return { src: 'sky', kind: 'data', label: `${sentence(sky.replace(/_/g, ' '))}${d ? `: ${short(d, 40)}` : ''}` }
      }
    }
  }
  if (ADMIN_TOOL.test(tool)) return null
  switch (tool) {
    case 'Read': return input.file_path ? { src: 'claude', kind: 'file', label: short(baseName(input.file_path), 60) } : null
    case 'WebFetch': {
      let host = ''
      try { host = new URL(String(input.url ?? '')).host } catch { /* not a URL */ }
      return { src: 'claude', kind: 'web', label: host || 'A web page' }
    }
    case 'WebSearch': return { src: 'claude', kind: 'web', label: `Search: "${short(input.query, 40)}"` }
    case 'Skill': return input.skill ? { src: 'claude', kind: 'skill', label: short(input.skill, 60) } : null
  }
  const m = tool.match(/^mcp__(.+?)__(.+)$/)
  if (m) return { src: 'claude', kind: 'connector', label: `${prettyServer(m[1]!)}: ${String(m[2]).replace(/_/g, ' ')}` }
  return null
}

async function noteLoaded($: any, tool: string, input: Record<string, unknown>, ran: unknown) {
  const what = loadedFor(tool, input, ran, await read($, skills))
  if (!what) return
  const agent = await read($, chosen)
  const tokens = estTokens(ran)
  const at = await $.clock.now()
  await update($, loaded, list => {
    const i = list.findIndex(x => x.src === what.src && x.kind === what.kind && x.label === what.label && norm(x.agent) === norm(agent))
    if (i >= 0) return list.map((x, j) => (j === i ? { ...x, tokens: x.tokens + tokens } : x))
    return [...list, { ...what, agent, tokens, at }].slice(-300)
  })
}

// Usage: the context meter (same figure as the app's own: the /context breakdown, compaction window)
// and the account's 5-hour and weekly limits, when on a subscription.
type Meter = { pct: number; label: string; detail: string }
type Usage = { context: Meter | null; fiveHour: Meter | null; weekly: Meter | null; tokensNow: number | null; window: number | null; breakdown?: any }

const kTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))
function resetText(iso?: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    const day = d.toLocaleDateString('en-US', { weekday: 'short' })
    const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    return `resets ${day} ${time}`
  } catch { return '' }
}

async function usage($: any): Promise<Usage> {
  const out: Usage = { context: null, fiveHour: null, weekly: null, tokensNow: null, window: null }
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const b = u?.context?.breakdown
    const c = u?.context
    out.breakdown = b
    const pct = b && typeof b.percentage === 'number' ? b.percentage
      : c?.tokens && c?.window ? (c.tokens / c.window) * 100
      : typeof c?.percent === 'number' ? c.percent : null
    out.tokensNow = typeof c?.tokens === 'number' ? c.tokens : null
    out.window = typeof c?.window === 'number' ? c.window : null
    if (pct != null) {
      const p = Math.round(pct)
      out.context = { pct: p, label: 'Context', detail: `Context ${p}% full${out.tokensNow && out.window ? ` (${kTokens(out.tokensNow)} of ${kTokens(out.window)})` : ''}` }
    }
    for (const r of (u?.rateLimits ?? []) as { kind: string; percentUsed: number; resetsAt?: string }[]) {
      const p = Math.round(r.percentUsed)
      const when = resetText(r.resetsAt)
      if (r.kind === 'seven_day') out.weekly = { pct: p, label: 'Weekly', detail: `Weekly limit ${p}% used${when ? `, ${when}` : ''}` }
      if (r.kind === 'five_hour') out.fiveHour = { pct: p, label: '5-hour', detail: `5-hour limit ${p}% used${when ? `, ${when}` : ''}` }
    }
  } catch { /* no figures: the bar shows none */ }
  return out
}

// Grey while there is room, amber from 60%, red from 80%.
const meterColor = (pct: number) => (pct >= 80 ? '#D64545' : pct >= 60 ? '#D99A00' : '#8B8F98')
const meterTone = (pct: number) => (pct >= 80 ? 'error' : pct >= 60 ? 'warning' : undefined)
// A ring that fills as the meter grows, a letter in the middle, and the exact figure on hover.
function ringSvg(m: Meter, letter: string): string {
  const r = 9, c = 2 * Math.PI * r, fill = Math.max(0, Math.min(100, m.pct)) / 100 * c
  const col = meterColor(m.pct)
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><title>${esc(m.detail)}</title>` +
    `<circle cx="12" cy="12" r="${r}" fill="none" stroke="#DADCE0" stroke-width="3"/>` +
    `<circle cx="12" cy="12" r="${r}" fill="none" stroke="${col}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${fill.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 12 12)"/>` +
    `<text x="12" y="15.5" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="9" font-weight="600" fill="${col}">${letter}</text></svg>`
}

let pluginVersion = ''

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

// Reads the company's skill list. namesOnly asks for names and ids in one small answer; a server
// without that option ignores it and pages as before. The first page doubles as the connection check: at session start it
// waits for a connector that is still connecting. A list that could not be read is kept as `failed`,
// not as an empty list.
async function loadSkills($: any, patient: boolean) {
  const started = await $.clock.now()
  let tries = 0
  let attempt: Attempt
  for (;;) {
    attempt = await callOnce($, 'list_skills', { page: 1, namesOnly: true }, b => parsePage(b) != null)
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
        const j = await callSkySuite($, 'list_skills', { page, namesOnly: true })
        const more = j && typeof j === 'object' && Array.isArray(j.skills) ? (j as SkillPage) : null
        if (!more) break
        take(more)
        p = more
      }
    } catch { /* keep the pages read so far */ }
    await update($, skills, () => ({ status: 'ok' as const, names, ids }))
    await update($, load, () => ({ status: 'ok' as const, skills: names.length, at: now }))
    // An earlier "not reachable" line is old news once it connects.
    await update($, feed, list => list.filter(x => !(x.kind === 'block' && /^SkySuite not reachable/.test(x.label))))
    await addFeed($, { id: `load-${now}`, kind: 'load', label: `Connected to SkySuite (${names.length} skills)`, at: now })
    failures = 0
    nextRetryAt = 0
    toldFailure = false
    void loadAgents($)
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
    $.ui.toast('SkySuite is not reachable. See the SkySuite bar.')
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

function routeNote(p: Pick): string {
  const who = p.agent.role ? `${p.agent.name} (${p.agent.role})` : p.agent.name
  const read = p.persona
    ? `open_skill "${p.persona}" in SkySuite`
    : `read its playbook with the SkySuite list_agents tool, agent "${p.agent.name}"`
  const fits = p.fits.length ? `, plus the skill that fits the job (${p.fits.map(f => `"${f}"`).join(', ')})` : ''
  return `[SkySuite route note, a suggestion only] This message looks like work for the company's ${who} agent. ` +
    `If it is, ${read} before answering${fits}, and work the way it says. ` +
    'If it clearly is not, ignore this note. The person may always choose differently.'
}

// The agent's own persona skill: the one it owns whose name holds the agent's name ("Sales agent (Sally)").
function personaOf(a: AgentList['list'][number]): string | null {
  const nameWords = words(a.name)
  return a.skills.find(sk => nameWords.length > 0 && nameWords.every(w => words(sk).includes(w))) ?? null
}

// What each prompt carries while the person has picked an agent in the bar.
function chosenNote(a: AgentList['list'][number]): string {
  const who = a.role ? `${a.name} (${a.role})` : a.name
  const persona = personaOf(a)
  const read = persona
    ? `open_skill "${persona}" in SkySuite (once per session)`
    : `read its playbook with the SkySuite list_agents tool, agent "${a.name}" (once per session)`
  return `[SkySuite agent picked by the person] The person chose to work with the company's ${who} agent in the SkySuite bar. ` +
    `Work as that agent: ${read} before answering, and follow it.`
}

// Agent colours: the bar tints to the picked agent's. The same agent keeps its colour.
const AGENT_COLORS = [
  { fg: '#C2410C', bg: '#FFF1E6' }, { fg: '#047857', bg: '#E7F7EF' }, { fg: '#6D28D9', bg: '#F1EBFE' },
  { fg: '#B91C1C', bg: '#FDECEC' }, { fg: '#0369A1', bg: '#E6F3FB' }, { fg: '#A16207', bg: '#FCF5DD' },
  { fg: '#BE185D', bg: '#FCEAF3' }, { fg: '#0F766E', bg: '#E4F6F4' },
]
function agentColor(name: string) {
  let h = 0
  for (const ch of norm(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return AGENT_COLORS[h % AGENT_COLORS.length]!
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
  const pick = await read($, chosen)
  if (pick) {
    const agent = a.list.find(x => norm(x.name) === norm(pick))
    if (agent) return chosenNote(agent)
  }
  if (await routerOff($)) return null
  const p = pickAgent(text, a.list)
  if (!p) return null
  const done = await read($, routed)
  if (done.some(n => norm(n) === norm(p.agent.name))) return null
  await update($, routed, list => [...list, p.agent.name])
  const now = await $.clock.now()
  const note = routeNote(p)
  await addFeed($, { id: `route-${now}`, kind: 'pull', label: `Note to Claude: ${note}`, at: now })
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
    try { pluginVersion = String(JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)).version ?? '') } catch { /* no version shown */ }
    await update($, load, l => (l.status === 'ok' ? l : { status: 'pending' as const, skills: 0 }))
    $.ui.status(undefined)
    void ensureLoaded($, true)
    return next(e)
  })

  // Each response's input tokens, added up: how much Claude has read this session.
  on('session.measure', async ($, e, next) => {
    const t = (e as any)?.context?.tokens
    if ((e as any)?.changed?.includes('context') && typeof t === 'number' && t > 0) await update($, tokensRead, n => n + t)
    return next(e)
  }).catch(($, e, next) => next(e))

  // After a failure, a prompt starts a retry in the background once the back-off is over. It never waits.
  // A prompt that reads like one agent's work gets a route note beside it (never shown to the person).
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

    const label = labelFor(tool, input)
    const ran = await next(e)
    const failed = ran.deny !== undefined || ran.isError === true
    if (!failed) { try { await noteLoaded($, tool, input, ran) } catch { /* the list is display only */ } }
    if (!label) return ran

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
  }).catch(($, e, next) => next(e))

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
  // in-chat screen on that tab); on the right the Activity button, then two small rings: how full the
  // context is (C) and how much of the weekly limit is used (W), each with its figure on hover.
  // Activity opens a sheet: usage on top, then what was opened beside what happened, and the version.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const l = await read($, load)
    const t = await read($, tab)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const u = await usage($)
    const show = (tool: string, what: string) => () => {
      void $.prompt.submit({ text: `Open the SkySuite ${what} view: call the SkySuite ${tool} tool now and add no commentary.` })
    }
    const toggle = () => update($, tab, cur => (cur.startsWith('Session') ? '' : 'Session'))
    const toggleAgents = () => update($, tab, cur => (cur === 'Agents' ? '' : 'Agents'))
    const open = t.startsWith('Session')
    const pickOpen = t === 'Agents'
    const agentList = await read($, agents)
    const pick = await read($, chosen)
    const picked = pick ? agentList.list.find(x => norm(x.name) === norm(pick)) ?? null : null
    const pc = picked ? agentColor(picked.name) : null
    const choose = (name: string) => async () => {
      await update($, chosen, () => name)
      await update($, tab, () => '')
      const now = await $.clock.now()
      await addFeed($, { id: `agent-${now}`, kind: 'pull', label: name ? `Working as ${name}` : 'Back to Auto: Claude picks the agent', at: now })
      $.ui.toast(name ? `SkySuite: talking to ${name}` : 'SkySuite: Auto (Claude picks the agent)')
    }
    const summary = l.status === 'failed' ? ' ✗ not reachable' : l.status === 'pending' ? ' · connecting…' : ''
    const tone = (x: Item) => (x.tone === 'good' ? 'success' : x.tone === 'bad' ? 'error' : undefined)
    // Each button with the website's own icon for that section, where the surface draws pictures (not the terminal).
    // The icon sits inside the button: a plain (chromeless) card whose own grey Box is the button, so the
    // desktop does not wrap it in its taller native button and the bar keeps its one-line height.
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    // Rounded corners where the surface draws boxes (not the terminal, where a border costs two rows).
    // The border takes the box's own fill, so it reads as a rounded shape rather than an outline.
    const roundOk = !!Svg && (e as any).surface !== 'terminal'
    const round = (fill?: string) => (roundOk && fill ? { borderStyle: 'round', borderColor: fill } : {})
    const nav = (key: string, label: string, icon: string, onPress: () => void, dim?: boolean, color?: string) =>
      Svg ? (
        <Button key={key} label={label} plain onPress={onPress}>
          <Box key={`${key}-pill`} flexDirection="row" alignItems="center" gap={1} paddingX={1} backgroundColor={pc ? pc.bg : '#EBEBEB'} {...round(pc ? pc.bg : '#EBEBEB')} hover={{ backgroundColor: pc ? '#FFFFFF' : '#E0E0E0', ...(roundOk ? { borderColor: pc ? '#FFFFFF' : '#E0E0E0' } : {}) }}>
            <Svg source={navIcon(icon)} alt={label} width={12} height={12} />
            <Text dimColor={dim} color={color}>{label}</Text>
          </Box>
        </Button>
      ) : (
        <Button key={key} label={label} dimColor={dim} color={color} onPress={onPress} />
      )
    // A ring where pictures draw; a colour-coded figure in the terminal (which draws no pictures).
    const ring = (key: string, m: Meter | null, letter: string) =>
      !m ? null : Svg && (e as any).surface !== 'terminal' ? (
        <Svg key={key} source={ringSvg(m, letter)} alt={m.detail} width={18} height={18} isInteractive />
      ) : (
        <Text key={key} color={meterTone(m.pct)} dimColor={m.pct < 60}>{`${letter} ${m.pct}%`}</Text>
      )
    const s = open ? await sheet($, u.breakdown, u.tokensNow) : null
    // Which groups are open rides in the same tab value as the sheet itself ("Session|start,agent:otto"),
    // so a press redraws the sheet at once.
    const ex = open ? (t.split('|')[1] ?? '').split(',').filter(Boolean) : []
    const isEx = (k: string) => ex.includes(k.replace(/[|,]/g, ' '))
    const flip = (key: string) => () => update($, tab, cur => {
      const k = key.replace(/[|,]/g, ' ')
      const list = (cur.split('|')[1] ?? '').split(',').filter(Boolean)
      const keys = list.includes(k) ? list.filter(x => x !== k) : [...list, k]
      return keys.length ? `Session|${keys.join(",")}` : "Session"
    })
    const keyOf = (k: string) => `sky-x-${k.replace(/[^a-z0-9]+/gi, '-') || 'auto'}`
    const total = open ? await read($, tokensRead) : 0
    const facts = open ? [
      u.context?.detail,
      total ? `${kTokens(total)} tokens read this session` : null,
      u.fiveHour?.detail,
      u.weekly?.detail,
    ].filter((x): x is string => !!x) : []
    // A line that opens or closes a group: a plain card where pictures draw, a text button in the terminal.
    const link = (key: string, children: any, label: string, onPress: () => void) =>
      Svg ? (
        <Button key={key} label={label} plain onPress={onPress}>
          <Box key={`${key}-row`} flexDirection="row" gap={1} alignItems="center">{children}</Box>
        </Button>
      ) : (
        <Button key={key} label={label} dimColor onPress={onPress} />
      )
    const loadRow = (key: string, x: Shown) => (
      <Box key={key} flexDirection="row" gap={1}>
        <Text key={`${key}-s`} color={SRC[x.src].color} bold>{SRC[x.src].glyph}</Text>
        <Text key={`${key}-k`} dimColor size="footnote" weight="semibold">{KIND_TAG[x.kind]}</Text>
        <Text key={`${key}-l`} wrap="truncate-end">{short(x.label, 70)}</Text>
        {x.tokens >= 100 ? <Text key={`${key}-t`} dimColor size="footnote">{`~${kTokens(x.tokens)}`}</Text> : null}
      </Box>
    )
    const loadGroup = (g: LoadGroup) => {
      const k = g.key
      const shut = !isEx(k)
      const sum = groupSummary(g)
      const label = `${shut ? '▸' : '▾'} ${g.name}${sum ? `  ${sum}` : ''}`
      return (
        <Box key={`${keyOf(k)}-g`} flexDirection="column">
          {link(keyOf(k), [
            <Text key={`${keyOf(k)}-a`} dimColor>{shut ? '▸' : '▾'}</Text>,
            <Text key={`${keyOf(k)}-n`} bold color={g.color}>{`${g.color ? '● ' : ''}${g.name}`}</Text>,
            sum ? <Text key={`${keyOf(k)}-m`} dimColor wrap="truncate-end">{sum}</Text> : null,
          ], label, flip(k))}
          {!shut && g.items.map((x, i) => loadRow(`${keyOf(k)}-${i}`, x))}
        </Box>
      )
    }
    const doneList = (k: 'changes' | 'steps', title: string, items: Item[]) => {
      const shut = !isEx(k)
      const shown = shut ? items.slice(0, 3) : items
      return (
        <Box key={`sky-${k}`} flexDirection="column">
          <Box key={`sky-${k}-h`} flexDirection="row" gap={1}>
            <Text key={`sky-${k}-t`} dimColor size="footnote" weight="semibold">{`${title} ${items.length}`.toUpperCase()}</Text>
            {!items.length ? <Text key={`sky-${k}-0`} dimColor size="footnote">none yet</Text> : null}
          </Box>
          {shown.map((x, i) => (
            <Text key={`sky-${k}-${i}`} dimColor={x.tone === 'dim'} color={tone(x)} wrap="truncate-end">{short(x.text, 90)}</Text>
          ))}
          {items.length > 3 ? link(`sky-x-${k}`, [<Text key={`sky-x-${k}-t`} color="#2E9BF0" size="footnote">{shut ? `+${items.length - 3} more` : 'show less'}</Text>], shut ? `+${items.length - 3} more` : 'show less', flip(k)) : null}
        </Box>
      )
    }
    return (
      <Box flexDirection="column" padding={pc ? 'xs' : 0} backgroundColor={pc?.bg} {...round(pc?.bg)}>
        <Box flexDirection="row" gap={1} alignItems="center">
          <Text color="#2E9BF0" bold>☁ SkySuite</Text>
          {nav('sky-pipe', 'Deals', NAV_ICONS.deals, show('list_pipeline', 'Deals'))}
          {nav('sky-todos', 'To-dos', NAV_ICONS.todos, show('show_todos', 'To-dos'))}
          {nav('sky-know', 'Knowledge', NAV_ICONS.knowledge, show('show_knowledge', 'Knowledge'))}
          <Box flexGrow={1} />
          {picked && pc ? (
            <Button key="sky-agents" label={`Talking to ${picked.name}`} plain onPress={toggleAgents}>
              <Box key="sky-agents-pill" flexDirection="row" alignItems="center" paddingX={1} backgroundColor={pc.fg} {...round(pc.fg)}>
                <Text color="#FFFFFF" bold>{`● ${picked.name}${pickOpen ? ' ▾' : ' ▸'}`}</Text>
              </Box>
            </Button>
          ) : (
            nav('sky-agents', `${pickOpen ? '▾' : '▸'} Agents`, NAV_ICONS.agents, toggleAgents)
          )}
          {nav('sky-activity', `${open ? '▾' : '▸'} Activity${summary}`, NAV_ICONS.activity, toggle, l.status !== 'failed', l.status === 'failed' ? 'error' : undefined)}
          {ring('sky-ctx', u.context, 'C')}
          {ring('sky-week', u.weekly, 'W')}
        </Box>
        {pickOpen && (
          <Box flexDirection="column" marginTop={1} paddingX={1} gap={1}>
            <Text bold>Work with an agent</Text>
            {agentList.status !== 'ok' || !agentList.list.length ? (
              <Text dimColor>{agentList.status === 'ok' ? 'This company has no SkySuite agents yet.' : 'Loading the agents from SkySuite…'}</Text>
            ) : (
              <Box flexDirection="row" flexWrap="wrap" gap={1}>
                <Button key="sky-agent-auto" label={`${pick ? '' : '✓ '}Auto (Claude picks)`} dimColor={!!pick} onPress={choose('')} />
                {agentList.list.map((a, i) => {
                  const c = agentColor(a.name)
                  const isOn = !!picked && norm(picked.name) === norm(a.name)
                  return Svg ? (
                    <Button key={`sky-agent-${i}`} label={a.name} plain onPress={choose(a.name)}>
                      <Box key={`sky-agent-${i}-pill`} flexDirection="row" alignItems="center" gap={1} paddingX={1} backgroundColor={isOn ? c.fg : c.bg} {...round(isOn ? c.fg : c.bg)}>
                        <Text color={isOn ? '#FFFFFF' : c.fg} bold>{`${isOn ? '✓ ' : ''}${a.name}`}</Text>
                        {a.role ? <Text color={isOn ? '#FFFFFF' : undefined} dimColor={!isOn}>{short(a.role, 30)}</Text> : null}
                      </Box>
                    </Button>
                  ) : (
                    <Button key={`sky-agent-${i}`} label={`${isOn ? '✓ ' : ''}${a.name}${a.role ? ` · ${short(a.role, 30)}` : ''}`} color={c.fg} onPress={choose(a.name)} />
                  )
                })}
              </Box>
            )}
            <Text dimColor size="footnote">{picked ? `Claude works as ${picked.name} until you pick another agent or Auto.` : 'Auto: Claude decides which agent fits each request.'}</Text>
          </Box>
        )}
        {s && (
          <Box flexDirection="column" marginTop="xs" paddingX={1} gap="sm">
            <Box flexDirection="column">
              <Text color={l.status === 'ok' ? 'success' : l.status === 'failed' ? 'error' : undefined} dimColor={l.status === 'pending'}>{short(connectionText(l), 160)}</Text>
              {facts.length > 0 && <Text dimColor>{facts.join('  ·  ')}</Text>}
            </Box>
            <Box flexDirection="row" gap="xl">
              <Box key="sky-col-loaded" flexDirection="column" width="55%" flexShrink={0}>
                <Text key="sky-col-loaded-h" bold>Loaded into this chat</Text>
                {s.split ? (
                  <Box key="sky-split" flexDirection="row" gap={1}>
                    <Text key="sky-split-s" color={SRC.sky.color}>{`☁ SkySuite ~${kTokens(s.split.sky)}`}</Text>
                    <Text key="sky-split-c" color={SRC.claude.color}>{`✳ Claude ~${kTokens(s.split.claude)}`}</Text>
                  </Box>
                ) : null}
                {s.start ? loadGroup(s.start) : null}
                {s.agents.map(loadGroup)}
                {!s.start && !s.agents.length ? <Text key="sky-loaded-0" dimColor>Nothing loaded yet</Text> : null}
              </Box>
              <Box key="sky-col-done" flexDirection="column" width="40%" flexShrink={0}>
                <Text key="sky-col-done-h" bold>What Claude did</Text>
                {doneList('changes', 'Changes', s.changes)}
                {doneList('steps', 'Steps', s.steps)}
              </Box>
            </Box>
            {pluginVersion && (
              <Box flexDirection="row" justifyContent="flex-end">
                <Text dimColor size="caption">{`SkySuite plugin v${pluginVersion}`}</Text>
              </Box>
            )}
          </Box>
        )}
      </Box>
    )
  })

  on('command.run', { command: 'skysuite-status' }, async $ => {
    const l = await read($, load)
    const o = await read($, opened)
    const lines = [`${connectionText(l)}.`]
    const pick = await read($, chosen)
    lines.push(pick ? `Working as: ${pick}.` : 'Agent: Auto (Claude picks).')
    lines.push(`Skills open: ${o.length ? o.join(', ') : 'none yet'}.`)
    return { text: lines.join('\n') }
  })
}
