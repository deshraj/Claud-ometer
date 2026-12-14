import fs from 'fs';
import path from 'path';
import os from 'os';
import { calculateCostAllModes, getModelDisplayName, DEFAULT_COST_MODE } from '@/config/pricing';
import { getActiveDataSource, getImportDir } from './data-source';
import type {
  StatsCache,
  ProjectInfo,
  SessionInfo,
  SessionDetail,
  SessionMessageDisplay,
  DashboardStats,
  DailyActivity,
  DailyModelTokens,
  TokenUsage,
  SessionMessage,
  CostEstimates,
} from './types';

function zeroCosts(): CostEstimates {
  return { api: 0, conservative: 0, subscription: 0 };
}

function addCosts(a: CostEstimates, b: CostEstimates): CostEstimates {
  return {
    api: a.api + b.api,
    conservative: a.conservative + b.conservative,
    subscription: a.subscription + b.subscription,
  };
}

/**
 * Claude Code writes one JSONL line per content block, each repeating the same
 * message.id and usage. Only the first line of a response keeps its usage;
 * later ones are flagged isContinuation so tokens/costs/counts aren't multiplied.
 * '<synthetic>' lines are Claude Code's own placeholders (errors, interrupts), not model output.
 */
// Whole-file read + split is ~7x faster than readline here: some JSONL lines are megabytes long.
// ponytail: holds one file in memory (largest seen ~200 MB); stream in chunks if files near V8's 512 MB string cap.
const readText = (filePath: string) => fs.promises.readFile(filePath, 'utf-8');

async function forEachJsonlLine(filePath: string, callback: (msg: SessionMessage) => void): Promise<void> {
  const seenIds = new Set<string>();
  for (const line of (await readText(filePath)).split('\n')) {
    if (!line.trim()) continue;
    let msg: SessionMessage;
    try { msg = JSON.parse(line); } catch { continue; /* skip malformed line */ }
    if (msg.type === 'assistant' && msg.message) {
      if (msg.message.model === '<synthetic>') continue;
      const id = msg.message.id;
      if (id && seenIds.has(id)) {
        msg.isContinuation = true;
        msg.duplicateUsage = msg.message.usage;
        delete msg.message.usage;
      } else if (id) seenIds.add(id);
    }
    callback(msg);
  }
}

/** A prompt the user actually typed — not a tool result, meta/system injection, or compact summary */
function isUserPrompt(msg: SessionMessage): boolean {
  if (msg.type !== 'user' || msg.message?.role !== 'user' || msg.isMeta || msg.isCompactSummary) return false;
  const content = msg.message.content;
  if (typeof content === 'string') return !content.startsWith('<local-command-stdout>');
  return Array.isArray(content) && content.some(c => c?.type === 'text' || c?.type === 'image');
}

/** One API response, counted once regardless of how many content-block lines it spans */
const isAssistantResponse = (msg: SessionMessage) => msg.type === 'assistant' && !msg.isContinuation;

function getClaudeDir(): string {
  if (getActiveDataSource() === 'imported') {
    return path.join(getImportDir(), 'claude-data');
  }
  return path.join(os.homedir(), '.claude');
}

function getProjectsDir(): string {
  return path.join(getClaudeDir(), 'projects');
}

function projectIdToName(id: string): string {
  // Dashes are ambiguous (path separator vs. real dash), so keep everything after the home dir
  return id.replace(/^-(Users|home)-[^-]+-/, '').replace(/^-/, '') || id;
}

function projectIdToFullPath(id: string): string {
  return id.replace(/^-/, '/').replace(/-/g, '/');
}

// --- Project resolution: worktrees (git, Superset, Claude Code, spares) fold into their parent repo ---

type ResolvedProject = { name: string; fullPath: string; orphanWorktree?: boolean };
const resolveCache = new Map<string, ResolvedProject>();

function resolveProject(cwd: string): ResolvedProject {
  const cached = resolveCache.get(cwd);
  if (cached) return cached;
  let result: ResolvedProject | null = null;
  // A live git worktree has a .git *file*: "gitdir: <repo>/.git/worktrees/<name>"
  try {
    const gitFile = fs.readFileSync(path.join(cwd, '.git'), 'utf-8');
    const m = gitFile.match(/gitdir:\s*(.+?)\/\.git\/worktrees\//);
    if (m) result = { name: path.basename(m[1]), fullPath: m[1] };
  } catch { /* not a worktree, or deleted */ }
  if (!result) {
    let m = cwd.match(/^.*\/\.superset\/worktrees\/([^/]+)/);
    if (m) result = { name: m[1], fullPath: m[0], orphanWorktree: true };
    else if ((m = cwd.match(/^(.*)\/\.claude\/worktrees\//))) result = { name: path.basename(m[1]), fullPath: m[1] };
    else if ((m = cwd.match(/^.*\/\.claude\/spares/))) result = { name: 'claude-spares', fullPath: m[0] };
    else result = { name: path.basename(cwd), fullPath: cwd };
  }
  resolveCache.set(cwd, result);
  return result;
}

// --- Per-file summaries: each session is parsed once, then cached by mtime+size (memory + disk) ---

type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number };
const zeroUsage = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const usageSum = (u: UsageTotals) => u.input + u.output + u.cacheRead + u.cacheWrite;
function addUsageTo(t: UsageTotals, u: TokenUsage) {
  t.input += u.input_tokens || 0;
  t.output += u.output_tokens || 0;
  t.cacheRead += u.cache_read_input_tokens || 0;
  t.cacheWrite += u.cache_creation_input_tokens || 0;
}
const usageCosts = (model: string, u: UsageTotals) => calculateCostAllModes(model, u.input, u.output, u.cacheWrite, u.cacheRead);

interface DaySummary {
  prompts: number;
  toolCalls: number;
  /** u = deduped usage; raw = with streamed duplicates (matches stats-cache.json counting) */
  models: Record<string, { u: UsageTotals; raw: UsageTotals }>;
}

type SessionCore = Omit<SessionInfo, 'projectId' | 'projectName' | 'estimatedCost' | 'estimatedCosts' | 'models'> & { rawModels: string[] };

interface FileSummary {
  sig: string;
  mtimeMs: number;
  session: SessionCore;
  responses: number;
  firstDate: string;
  hours: Record<string, number>;
  days: Record<string, DaySummary>;
}

const CACHE_VERSION = 2;
const g = globalThis as unknown as { __claudometer?: { summaries: Map<string, FileSummary>; loaded: boolean; dirty: boolean } };
const store = g.__claudometer ??= { summaries: new Map(), loaded: false, dirty: false };
const cacheFile = () => path.join(process.cwd(), '.next', 'cache', 'claud-ometer-summaries.json');

function loadDiskCache() {
  if (store.loaded) return;
  store.loaded = true;
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile(), 'utf-8'));
    if (data.version === CACHE_VERSION) for (const [k, v] of Object.entries(data.summaries)) store.summaries.set(k, v as FileSummary);
  } catch { /* no cache yet */ }
}

function saveDiskCache() {
  if (!store.dirty) return;
  store.dirty = false;
  try {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    const tmp = cacheFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, summaries: Object.fromEntries(store.summaries) }));
    fs.renameSync(tmp, cacheFile());
  } catch { /* cache is optional */ }
}

function subagentFiles(sessionPath: string): string[] {
  const dir = path.join(sessionPath.slice(0, -'.jsonl'.length), 'subagents');
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
  } catch { return []; }
}

async function summarizeFile(filePath: string, subFiles: string[], sig: string, mtimeMs: number): Promise<FileSummary> {
  let firstTimestamp = '';
  let lastTimestamp = '';
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let toolCallCount = 0;
  const totals = zeroUsage();
  let gitBranch = '';
  let cwd = '';
  let version = '';
  const modelsSet = new Set<string>();
  const toolsUsed: Record<string, number> = {};
  const hours: Record<string, number> = {};
  const days: Record<string, DaySummary> = {};
  let compactions = 0;
  let microcompactions = 0;
  let totalTokensSaved = 0;
  const compactionTimestamps: string[] = [];

  const onLine = (sidechain: boolean) => (msg: SessionMessage) => {
    if (!sidechain && msg.timestamp) {
      if (!firstTimestamp) firstTimestamp = msg.timestamp;
      lastTimestamp = msg.timestamp;
    }
    if (!sidechain) {
      if (msg.gitBranch && !gitBranch) gitBranch = msg.gitBranch;
      if (msg.cwd && !cwd) cwd = msg.cwd;
      if (msg.version && !version) version = msg.version;
      if (msg.compactMetadata) {
        compactions++;
        if (msg.timestamp) compactionTimestamps.push(msg.timestamp);
      }
      if (msg.microcompactMetadata) {
        microcompactions++;
        totalTokensSaved += msg.microcompactMetadata.tokensSaved || 0;
        if (msg.timestamp) compactionTimestamps.push(msg.timestamp);
      }
    }
    const date = msg.timestamp?.slice(0, 10) || '';
    const day = date ? (days[date] ??= { prompts: 0, toolCalls: 0, models: {} }) : null;

    // Subagent transcripts start with the parent's task prompt — not something the user typed
    if (!sidechain && isUserPrompt(msg)) {
      userMessageCount++;
      if (day) {
        day.prompts++;
        const hour = msg.timestamp.slice(11, 13);
        hours[hour] = (hours[hour] || 0) + 1;
      }
    }
    if (msg.type !== 'assistant') return;
    if (isAssistantResponse(msg)) assistantMessageCount++;
    const model = msg.message?.model || '';
    if (model) modelsSet.add(model);
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c && typeof c === 'object' && 'type' in c && c.type === 'tool_use') {
          toolCallCount++;
          if (day) day.toolCalls++;
          const name = ('name' in c ? c.name : 'unknown') as string;
          toolsUsed[name] = (toolsUsed[name] || 0) + 1;
        }
      }
    }
    const usage = msg.message?.usage;
    if (usage) addUsageTo(totals, usage);
    if (day && model) {
      const dm = day.models[model] ??= { u: zeroUsage(), raw: zeroUsage() };
      if (usage) addUsageTo(dm.u, usage);
      const rawU = usage || msg.duplicateUsage;
      if (rawU) addUsageTo(dm.raw, rawU);
    }
  };

  await forEachJsonlLine(filePath, onLine(false));
  for (const f of subFiles) await forEachJsonlLine(f, onLine(true));

  const responses = assistantMessageCount;
  return {
    sig,
    mtimeMs,
    responses,
    firstDate: firstTimestamp.slice(0, 10),
    hours,
    days,
    session: {
      id: path.basename(filePath, '.jsonl'),
      timestamp: firstTimestamp || new Date(mtimeMs).toISOString(),
      duration: firstTimestamp && lastTimestamp ? new Date(lastTimestamp).getTime() - new Date(firstTimestamp).getTime() : 0,
      messageCount: userMessageCount,
      userMessageCount,
      assistantMessageCount,
      toolCallCount,
      totalInputTokens: totals.input,
      totalOutputTokens: totals.output,
      totalCacheReadTokens: totals.cacheRead,
      totalCacheWriteTokens: totals.cacheWrite,
      model: Array.from(modelsSet)[0] || 'unknown',
      rawModels: Array.from(modelsSet),
      gitBranch,
      cwd,
      version,
      toolsUsed,
      compaction: { compactions, microcompactions, totalTokensSaved, compactionTimestamps },
    },
  };
}

function summaryCosts(s: FileSummary): CostEstimates {
  let costs = zeroCosts();
  for (const day of Object.values(s.days)) {
    for (const [model, { u }] of Object.entries(day.models)) costs = addCosts(costs, usageCosts(model, u));
  }
  return costs;
}

interface Entry { filePath: string; dirId: string; summary: FileSummary; project: ResolvedProject }
interface Scan { entries: Entry[]; ts: number; key: string }

let lastScan: Scan | null = null;
let inflight: Promise<Scan> | null = null;
const SCAN_REUSE_MS = 3_000;

/** Stat every session file, re-parse only new/changed ones, resolve projects. Concurrent callers share one scan. */
function scanAll(): Promise<Scan> {
  const key = getActiveDataSource();
  if (lastScan && lastScan.key === key && Date.now() - lastScan.ts < SCAN_REUSE_MS) return Promise.resolve(lastScan);
  if (inflight) return inflight;
  inflight = (async () => {
    loadDiskCache();
    const projectsDir = getProjectsDir();
    const files: { filePath: string; dirId: string; subs: string[]; sig: string; mtimeMs: number }[] = [];
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(projectsDir); } catch { /* no data */ }
    for (const dirId of dirs) {
      const dir = path.join(projectsDir, dirId);
      let names: string[];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const f of names) {
        if (!f.endsWith('.jsonl')) continue;
        const filePath = path.join(dir, f);
        try {
          const st = fs.statSync(filePath);
          const subs = subagentFiles(filePath);
          const sig = [st, ...subs.map(s => fs.statSync(s))].map(x => `${x.mtimeMs}:${x.size}`).join('|');
          files.push({ filePath, dirId, subs, sig, mtimeMs: st.mtimeMs });
        } catch { /* file vanished mid-scan */ }
      }
    }

    const live = new Set(files.map(f => f.filePath));
    for (const k of store.summaries.keys()) {
      if (k.startsWith(projectsDir + path.sep) && !live.has(k)) { store.summaries.delete(k); store.dirty = true; }
    }

    // Parse changed files a few at a time
    const todo = files.filter(f => store.summaries.get(f.filePath)?.sig !== f.sig);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
      while (i < todo.length) {
        const f = todo[i++];
        try {
          store.summaries.set(f.filePath, await summarizeFile(f.filePath, f.subs, f.sig, f.mtimeMs));
          store.dirty = true;
        } catch { /* unreadable file: skip */ }
      }
    }));
    saveDiskCache();

    // One project per directory: prefer the cwd Claude Code named the directory after
    // (sessions can start elsewhere or the folder can be renamed), else the first cwd seen
    const dirCwd = new Map<string, string>();
    for (const f of files) {
      const cwd = store.summaries.get(f.filePath)?.session.cwd;
      if (!cwd) continue;
      if (cwd.replace(/[^a-zA-Z0-9]/g, '-') === f.dirId) dirCwd.set(f.dirId, cwd);
      else if (!dirCwd.has(f.dirId)) dirCwd.set(f.dirId, cwd);
    }
    const dirProject = new Map<string, ResolvedProject>();
    for (const [dirId, cwd] of dirCwd) dirProject.set(dirId, resolveProject(cwd));
    // Deleted Superset worktrees: attach to the main checkout of the same name if we know it
    const byName = new Map<string, ResolvedProject>();
    for (const p of dirProject.values()) if (!p.orphanWorktree && !byName.has(p.name)) byName.set(p.name, p);
    for (const [dirId, p] of dirProject) {
      if (p.orphanWorktree && byName.has(p.name)) dirProject.set(dirId, byName.get(p.name)!);
    }

    const entries: Entry[] = [];
    for (const f of files) {
      const summary = store.summaries.get(f.filePath);
      if (!summary) continue;
      const project = dirProject.get(f.dirId) || { name: projectIdToName(f.dirId), fullPath: projectIdToFullPath(f.dirId) };
      entries.push({ filePath: f.filePath, dirId: f.dirId, summary, project });
    }
    return (lastScan = { entries, ts: Date.now(), key });
  })().finally(() => { inflight = null; });
  return inflight;
}

function toSessionInfo(e: Entry): SessionInfo {
  const { rawModels, ...core } = e.summary.session;
  const estimatedCosts = summaryCosts(e.summary);
  return {
    ...core,
    projectId: e.dirId,
    projectName: e.project.name,
    estimatedCost: estimatedCosts[DEFAULT_COST_MODE],
    estimatedCosts,
    models: rawModels.map(getModelDisplayName),
  };
}

// duration = first-to-last message span, so start + duration = last activity
const lastUsed = (s: SessionInfo) => new Date(s.timestamp).getTime() + (s.duration || 0);
const sortSessions = (list: SessionInfo[]) => list.sort((a, b) => lastUsed(b) - lastUsed(a));

export async function getProjects(): Promise<ProjectInfo[]> {
  const { entries } = await scanAll();
  const merged = new Map<string, ProjectInfo & { modelSet: Set<string> }>();
  for (const e of entries) {
    const s = e.summary;
    let p = merged.get(e.project.fullPath);
    if (!p) {
      p = {
        id: e.dirId, name: e.project.name, path: e.project.fullPath,
        sessionCount: 0, totalMessages: 0, totalTokens: 0, estimatedCost: 0,
        estimatedCosts: zeroCosts(), lastActive: '', models: [], modelSet: new Set(),
      };
      merged.set(e.project.fullPath, p);
    }
    p.sessionCount++;
    p.totalMessages += s.session.userMessageCount;
    p.totalTokens += s.session.totalInputTokens + s.session.totalOutputTokens + s.session.totalCacheReadTokens + s.session.totalCacheWriteTokens;
    p.estimatedCosts = addCosts(p.estimatedCosts, summaryCosts(s));
    const mtime = new Date(s.mtimeMs).toISOString();
    if (mtime > p.lastActive) p.lastActive = mtime;
    s.session.rawModels.forEach(m => p!.modelSet.add(m));
  }
  return Array.from(merged.values())
    .map(({ modelSet, ...p }) => ({ ...p, estimatedCost: p.estimatedCosts[DEFAULT_COST_MODE], models: Array.from(new Set(Array.from(modelSet).map(getModelDisplayName))) }))
    .sort((a, b) => b.lastActive.localeCompare(a.lastActive));
}

export async function getProjectSessions(projectId: string): Promise<SessionInfo[]> {
  const { entries } = await scanAll();
  const target = entries.find(e => e.dirId === projectId)?.project.fullPath;
  if (!target) return [];
  return sortSessions(entries.filter(e => e.project.fullPath === target).map(toSessionInfo));
}

export async function getSessions(limit = 50, offset = 0): Promise<SessionInfo[]> {
  const { entries } = await scanAll();
  return sortSessions(entries.map(toSessionInfo)).slice(offset, offset + limit);
}

export async function getSessionDetail(sessionId: string): Promise<SessionDetail | null> {
  const { entries } = await scanAll();
  const entry = entries.find(e => e.summary.session.id === sessionId);
  if (!entry) return null;
  const sessionInfo = toSessionInfo(entry);
  const messages: SessionMessageDisplay[] = [];

  await forEachJsonlLine(entry.filePath, (msg) => {
    if (isUserPrompt(msg) && msg.message) {
      const content = msg.message.content;
      let text = '';
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        text = content
          .map((c: Record<string, unknown>) => {
            if (c.type === 'text') return c.text as string;
            if (c.type === 'tool_result') return '[Tool Result]';
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }
      if (text && !text.startsWith('[Tool Result]')) {
        messages.push({ role: 'user', content: text, timestamp: msg.timestamp });
      }
    }
    if (msg.type === 'assistant' && msg.message?.content) {
      const content = msg.message.content;
      const toolCalls: { name: string; id: string }[] = [];
      let text = '';
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c && typeof c === 'object') {
            if ('type' in c && c.type === 'text' && 'text' in c) text += (c.text as string) + '\n';
            if ('type' in c && c.type === 'tool_use' && 'name' in c) {
              toolCalls.push({ name: c.name as string, id: (c.id as string) || '' });
            }
          }
        }
      }
      if (text.trim() || toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: text.trim() || `[Used ${toolCalls.length} tool(s): ${toolCalls.map(t => t.name).join(', ')}]`,
          timestamp: msg.timestamp,
          model: msg.message.model,
          usage: msg.message.usage as TokenUsage | undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });
      }
    }
  });

  return { ...sessionInfo, messages };
}

const textBlocksMatch = (content: unknown, q: string) =>
  typeof content === 'string'
    ? content.toLowerCase().includes(q)
    : Array.isArray(content) && content.some(c => c?.type === 'text' && typeof c.text === 'string' && c.text.toLowerCase().includes(q));

async function fileMentions(filePath: string, q: string): Promise<boolean> {
  // Raw-text regex prefilter skips JSON.parse for lines that can't match (only safe when q has no JSON-escaped chars)
  const re = /^[\w\s.,:/@#-]*$/.test(q) ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const text = await readText(filePath);
  if (re && !re.test(text)) return false;
  for (const line of text.split('\n')) {
    if (re && !re.test(line)) continue;
    let msg: SessionMessage;
    try { msg = JSON.parse(line); } catch { continue; }
    if ((msg.type === 'user' && msg.message?.role === 'user') || msg.type === 'assistant') {
      if (textBlocksMatch(msg.message?.content, q)) return true;
    }
  }
  return false;
}

export async function searchSessions(query: string, limit = 50): Promise<SessionInfo[]> {
  if (!query.trim()) return getSessions(limit, 0);
  const q = query.toLowerCase();
  const { entries } = await scanAll();
  const matches: Entry[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < entries.length) {
      const e = entries[i++];
      const meta = [e.project.name, e.project.fullPath, e.summary.session.id, e.summary.session.gitBranch];
      if (meta.some(s => s?.toLowerCase().includes(q)) || await fileMentions(e.filePath, q)) matches.push(e);
    }
  }));
  return sortSessions(matches.map(toSessionInfo)).slice(0, limit);
}

// --- Dashboard stats, aggregated from the cached per-file summaries ---
// stats-cache.json is only used for sessions Claude Code has since deleted from disk:
// its message counts include every tool result and streamed chunk (~40x inflated).

function getStatsCache(): StatsCache | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(getClaudeDir(), 'stats-cache.json'), 'utf-8'));
  } catch { return null; }
}

let statsMemo: { scan: Scan; data: DashboardStats } | null = null;

export async function getDashboardStats(): Promise<DashboardStats> {
  const scan = await scanAll();
  if (statsMemo?.scan === scan) return statsMemo.data;
  const { entries } = scan;

  const dailyMap = new Map<string, DailyActivity>();
  const dailyModelMap = new Map<string, DailyModelTokens>();
  const modelUsage: DashboardStats['modelUsage'] = {};
  const hourCounts: Record<string, number> = {};
  let totalMessages = 0;
  let totalResponses = 0;
  let totalTokens = 0;
  let estimatedCosts = zeroCosts();
  const cache = getStatsCache();
  const cacheDate = cache?.lastComputedDate || '';
  // Usage on disk up to the cache date: raw (with streamed duplicates, like the cache counts) and deduped
  const rawByModel: Record<string, UsageTotals> = {};
  const dedupByModel: Record<string, UsageTotals> = {};

  const getDay = (date: string) => {
    let day = dailyMap.get(date);
    if (!day) {
      day = { date, messageCount: 0, sessionCount: 0, toolCallCount: 0, tokens: 0, costs: zeroCosts() };
      dailyMap.set(date, day);
    }
    return day;
  };
  const addModel = (date: string, model: string, input: number, output: number, cacheRead: number, cacheWrite: number, costs: CostEstimates) => {
    const tokens = input + output + cacheRead + cacheWrite;
    totalTokens += tokens;
    estimatedCosts = addCosts(estimatedCosts, costs);
    const day = getDay(date);
    day.tokens! += tokens;
    day.costs = addCosts(day.costs!, costs);
    const mu = modelUsage[model] ??= {
      inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0, contextWindow: 0, maxOutputTokens: 0, webSearchRequests: 0,
      estimatedCost: 0, estimatedCosts: zeroCosts(),
    };
    mu.inputTokens += input;
    mu.outputTokens += output;
    mu.cacheReadInputTokens += cacheRead;
    mu.cacheCreationInputTokens += cacheWrite;
    mu.estimatedCosts = addCosts(mu.estimatedCosts, costs);
    mu.estimatedCost = mu.estimatedCosts[DEFAULT_COST_MODE];
    let dm = dailyModelMap.get(date);
    if (!dm) {
      dm = { date, tokensByModel: {}, costsByModel: {} };
      dailyModelMap.set(date, dm);
    }
    dm.tokensByModel[model] = (dm.tokensByModel[model] || 0) + tokens;
    dm.costsByModel![model] = addCosts(dm.costsByModel![model] || zeroCosts(), costs);
  };

  for (const { summary: s } of entries) {
    if (s.firstDate) getDay(s.firstDate).sessionCount++;
    totalResponses += s.responses;
    for (const [h, n] of Object.entries(s.hours)) hourCounts[h] = (hourCounts[h] || 0) + n;
    for (const [date, d] of Object.entries(s.days)) {
      const day = getDay(date);
      day.messageCount += d.prompts;
      day.toolCallCount += d.toolCalls;
      totalMessages += d.prompts;
      for (const [model, { u, raw }] of Object.entries(d.models)) {
        if (date <= cacheDate) {
          const r = rawByModel[model] ??= zeroUsage();
          const dd = dedupByModel[model] ??= zeroUsage();
          r.input += raw.input; r.output += raw.output; r.cacheRead += raw.cacheRead; r.cacheWrite += raw.cacheWrite;
          dd.input += u.input; dd.output += u.output; dd.cacheRead += u.cacheRead; dd.cacheWrite += u.cacheWrite;
        }
        if (usageSum(u) > 0) addModel(date, model, u.input, u.output, u.cacheRead, u.cacheWrite, usageCosts(model, u));
      }
    }
  }

  // --- Deleted sessions: whatever the cache counted beyond what's still on disk ---
  // ponytail: cache only keeps per-model totals, so archived tokens are deduped with the
  // model's on-disk duplicate ratio and spread over the missing days by their activity.
  let archivedSessions = 0;
  const missingDays = (cache?.dailyActivity || []).filter(d => !dailyMap.has(d.date));
  const missingWeight = missingDays.reduce((sum, d) => sum + d.messageCount, 0);
  if (cache && missingDays.length && missingWeight > 0) {
    const allRaw = Object.values(rawByModel).reduce((sum, u) => sum + usageSum(u), 0);
    const allDedup = Object.values(dedupByModel).reduce((sum, u) => sum + usageSum(u), 0);
    for (const [model, cu] of Object.entries(cache.modelUsage || {})) {
      const raw = rawByModel[model] || zeroUsage();
      const dedup = dedupByModel[model];
      const ratio = dedup && usageSum(raw) ? usageSum(dedup) / usageSum(raw) : allRaw ? allDedup / allRaw : 1;
      const input = Math.max(0, cu.inputTokens - raw.input) * ratio;
      const output = Math.max(0, cu.outputTokens - raw.output) * ratio;
      const cacheRead = Math.max(0, cu.cacheReadInputTokens - raw.cacheRead) * ratio;
      const cacheWrite = Math.max(0, cu.cacheCreationInputTokens - raw.cacheWrite) * ratio;
      if (input + output + cacheRead + cacheWrite < 1) continue;
      const costs = calculateCostAllModes(model, input, output, cacheWrite, cacheRead);
      for (const d of missingDays) {
        const share = d.messageCount / missingWeight;
        addModel(d.date, model, input * share, output * share, cacheRead * share, cacheWrite * share,
          { api: costs.api * share, conservative: costs.conservative * share, subscription: costs.subscription * share });
      }
    }
    // Real prompt counts for these days are unknowable (cache counts every line), so messages stay 0
    for (const d of missingDays) {
      const day = getDay(d.date);
      day.sessionCount += d.sessionCount;
      day.toolCallCount += d.toolCallCount;
      archivedSessions += d.sessionCount;
    }
  }

  const byDate = (a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date);
  const data: DashboardStats = {
    totalSessions: entries.length + archivedSessions,
    totalMessages,
    totalResponses,
    totalTokens,
    estimatedCost: estimatedCosts[DEFAULT_COST_MODE],
    estimatedCosts,
    dailyActivity: Array.from(dailyMap.values()).sort(byDate),
    dailyModelTokens: Array.from(dailyModelMap.values()).sort(byDate),
    modelUsage,
    hourCounts,
    projectCount: new Set(entries.map(e => e.project.fullPath)).size,
    recentSessions: sortSessions(entries.map(toSessionInfo)).slice(0, 10),
  };
  statsMemo = { scan, data };
  return data;
}
