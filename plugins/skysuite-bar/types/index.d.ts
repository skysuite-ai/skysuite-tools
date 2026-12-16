/** Whether SkySuite answered this session. The skill list read is the connection check; nothing from it goes in the prompt. */
export type LoadState = {
  status: 'pending' | 'ok' | 'failed'
  /** How many skills the company has. */
  skills: number
  error?: string
  at?: number
}
/** Something loaded into Claude's context this session, and where it came from: SkySuite ('sky') or Claude's own tools ('claude'). */
export type LoadedItem = {
  src: 'sky' | 'claude' | 'shared'
  kind: 'instructions' | 'skill' | 'page' | 'memory' | 'data' | 'file' | 'web' | 'connector' | 'tools'
  label: string
  /** The agent picked in the bar when it loaded ('' = Auto). */
  agent: string
  /** Estimated tokens it added. */
  tokens: number
  at: number
}
export type FeedItem = { id: string; kind: 'pull' | 'save' | 'block' | 'load'; label: string; at: number }
/** The company's skills from list_skills. `failed` (the list could not be read) is not the same as an empty list. */
export type SkillList = {
  status: 'pending' | 'ok' | 'failed'
  names: string[]
  /** Skill id to skill name, so opening a skill by its id counts as opening it by name. */
  ids: Record<string, string>
}
/** The company's SkySuite agents from list_agents, for the route note: each one's name, role and the skills it owns. */
export type AgentList = {
  status: 'pending' | 'ok'
  list: { name: string; role: string; title: string; skills: string[] }[]
}

declare module 'claude-code' {
  interface PluginState {
    'skysuite-bar': {
      load: Shaped<LoadState>
      feed: Shaped<FeedItem[]>
      opened: Shaped<string[]>
      skills: Shaped<SkillList>
      lessons: Shaped<number>
      tab: Shaped<string>
      agents: Shaped<AgentList>
      /** Agents a route note already suggested this session (one note per agent). */
      routed: Shaped<string[]>
      /** Tokens Claude read this session: each response's input added up. */
      tokensRead: Shaped<number>
      /** The agent the person picked in the bar ('' = Auto). */
      chosen: Shaped<string>
      /** What loaded into Claude's context this session, SkySuite's and Claude's own. */
      loaded: Shaped<LoadedItem[]>
      /** Which Activity sheet groups the person opened ('start', 'agent:Name', 'changes', 'steps'). */
      expanded: Shaped<string[]>
    }
  }
}
