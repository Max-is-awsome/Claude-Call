import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export type SessionChoice = { id: string; title: string; cwd: string };
export const effortLevels = { low: 'low', medium: 'medium', high: 'high', 'extra high': 'xhigh', max: 'max' } as const;
export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

type CatalogModel = { model: string; displayName: string };
// Aliases always point at the newest model in each family. A version number pins a specific model.
export const modelFamilies: CatalogModel[] = [
  { model: 'fable', displayName: 'Fable' }, { model: 'opus', displayName: 'Opus' },
  { model: 'sonnet', displayName: 'Sonnet' }, { model: 'haiku', displayName: 'Haiku' },
];
const modelWords = (name: string) => name.toLowerCase().match(/[a-z]+|\d+(?:\.\d+)*/g)?.filter(word => word !== 'claude') ?? [];

export function matchModel(input: string, catalog = modelFamilies): CatalogModel | undefined {
  const trimmed = input.trim();
  if (/^claude-[a-z]+(?:-\d+){1,2}(?:-\d{8})?$/i.test(trimmed)) return { model: trimmed.toLowerCase(), displayName: trimmed.toLowerCase() };
  const words = modelWords(trimmed);
  const families = words.filter(word => /^[a-z]+$/.test(word));
  const versions = words.filter(word => /^\d/.test(word));
  if (families.length !== 1 || versions.length > 1) return;
  const family = catalog.find(entry => entry.model === families[0]);
  if (!family) return;
  if (!versions.length) return family;
  const version = versions[0];
  if (!/^\d+(?:\.\d+)?$/.test(version)) return;
  return { model: `claude-${family.model}-${version.replace('.', '-')}`, displayName: `${family.displayName} ${version}` };
}

/** Claude Code only registers voice_bridge as a channel when it was started with the channel flag. */
export function launchedAsChannel(args: string) {
  return /--(?:dangerously-load-development-channels|channels)(?:=|\s+)(?:\S+\s+)*?server:voice_bridge\b/.test(args);
}

export class DeliveryError extends Error {
  constructor(public uncertain: boolean) { super(uncertain ? 'Delivery is uncertain' : 'Chat is unavailable'); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Settings = Record<string, { model?: string; effort?: string }>;

function promptText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return;
  if (content.some(block => block?.type === 'tool_result')) return;
  const text = content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join(' ');
  return text || undefined;
}
const cleanTitle = (text: string) => text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);

async function readRange(file: string, start: number, length: number) {
  const fd = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await fd.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await fd.close(); }
}

export async function describeTranscript(file: string): Promise<SessionChoice | undefined> {
  const id = basename(file, '.jsonl');
  if (!uuid.test(id)) return;
  const { size } = await stat(file);
  const head = await readRange(file, 0, Math.min(size, 128 * 1024));
  const tail = size > 128 * 1024 ? await readRange(file, size - 64 * 1024, 64 * 1024) : '';
  let cwd: string | undefined, prompt: string | undefined, title: string | undefined, summary: string | undefined;
  for (const line of [...head.split('\n'), ...tail.split('\n')]) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.isSidechain) continue;
    if (!cwd && typeof record?.cwd === 'string') cwd = record.cwd;
    if (record?.type === 'custom-title' && typeof record.customTitle === 'string') title = record.customTitle;
    if (record?.type === 'ai-title' && typeof record.aiTitle === 'string') summary = record.aiTitle;
    if (record?.type === 'summary' && typeof record.summary === 'string') summary = record.summary;
    if (!prompt && record?.type === 'user' && !record.isMeta) {
      const text = promptText(record.message?.content);
      if (text && !text.startsWith('<command-') && !text.startsWith('<local-command')) prompt = cleanTitle(text);
    }
  }
  if (!cwd) return;
  return { id, cwd, title: cleanTitle(title || summary || prompt || '') || 'Untitled session' };
}

/** Reads the final assistant text of the latest turn from a Claude Code transcript. */
export async function lastAssistantText(file: string) {
  const { size } = await stat(file);
  const text = await readRange(file, Math.max(0, size - 512 * 1024), Math.min(size, 512 * 1024));
  for (const line of text.split('\n').reverse()) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.isSidechain) continue;
    if (record?.type === 'user' && promptText(record.message?.content) !== undefined) return;
    if (record?.type !== 'assistant' || record.isApiErrorMessage) continue;
    const content = record.message?.content;
    const parts = Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text) : [];
    if (parts.length) return parts.join('\n').trim();
  }
}

export class ClaudeClient {
  private running = new Map<string, ChildProcess>();
  private settings: Settings = {};
  constructor(
    private bin = process.env.CLAUDE_BIN || 'claude',
    private projects = join(claudeHome(), 'projects'),
    private settingsPath?: string,
  ) {
    if (settingsPath) try { this.settings = JSON.parse(readFileSync(settingsPath, 'utf8')); } catch {}
  }
  private saveSettings() {
    if (!this.settingsPath) return;
    mkdirSync(dirname(this.settingsPath), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.settingsPath}.tmp`, JSON.stringify(this.settings), { mode: 0o600 });
    renameSync(`${this.settingsPath}.tmp`, this.settingsPath);
  }
  busy(id: string) { return this.running.has(id); }
  /**
   * Types a line into the Terminal.app tab running the given Claude Code process, as if the user typed it
   * and pressed Return. The tab doesn't need to be in front. Returns false when no Terminal tab owns it.
   */
  async typeInto(pid: number, line: string) {
    const tty = execFileSync('/bin/ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!/^ttys\d+$/.test(tty)) return false;
    const script = `on run argv
  if application "Terminal" is not running then return "missing"
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is (item 1 of argv) then
          do script (item 2 of argv) in t
          return "typed"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run`;
    const result = await new Promise<string>((done, fail) => execFile('/usr/bin/osascript', ['-e', script, `/dev/${tty}`, line],
      { timeout: 10_000 }, (error, stdout) => error ? fail(error) : done(stdout.trim())));
    return result === 'typed';
  }
  async hasTranscript(id: string) { return uuid.test(id) && !!(await this.transcriptFor(id)); }
  private async transcripts() {
    const files: { file: string; mtime: number }[] = [];
    for (const project of await readdir(this.projects).catch(() => [])) {
      const dir = join(this.projects, project);
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith('.jsonl') || !uuid.test(name.slice(0, -6))) continue;
        const info = await stat(join(dir, name)).catch(() => undefined);
        if (info?.isFile()) files.push({ file: join(dir, name), mtime: info.mtimeMs });
      }
    }
    return files.sort((a, b) => b.mtime - a.mtime);
  }
  private async transcriptFor(id: string) {
    for (const project of await readdir(this.projects).catch(() => [])) {
      const file = join(this.projects, project, `${id}.jsonl`);
      if (existsSync(file)) return file;
    }
  }
  async sessions(limit = 30): Promise<SessionChoice[]> {
    const sessions: SessionChoice[] = [];
    for (const { file } of (await this.transcripts()).slice(0, limit * 2)) {
      const choice = await describeTranscript(file).catch(() => undefined);
      if (choice) sessions.push(choice);
      if (sessions.length >= limit) break;
    }
    return sessions;
  }
  async status(id: string) {
    const file = await this.transcriptFor(id);
    const choice = file ? await describeTranscript(file).catch(() => undefined) : undefined;
    return { name: choice?.title, status: this.running.has(id) ? 'running' : 'idle' };
  }
  /** A new session gets its ID now; Claude Code creates the transcript when the first message arrives. */
  async startSession(cwd = homedir()): Promise<SessionChoice> {
    return { id: randomUUID(), cwd, title: 'New session' };
  }
  async setModel(id: string, input: string, effort?: string) {
    const match = matchModel(input);
    if (!match) return;
    this.settings[id] = { ...this.settings[id], model: match.model, ...(effort ? { effort } : {}) };
    this.saveSettings();
    return match.displayName;
  }
  async setEffort(id: string, effort: string) {
    if (!Object.values(effortLevels).includes(effort as never)) return false;
    this.settings[id] = { ...this.settings[id], effort };
    this.saveSettings();
    return true;
  }
  /**
   * Runs one headless turn in the session. Hooks in that process report its prompt and final
   * reply to the bridge, exactly as they do for interactive sessions.
   */
  async deliverText(id: string, text: string, _messageId: string, cwd?: string): Promise<{ turnId?: string; done?: Promise<number | null> }> {
    if (!uuid.test(id)) throw new DeliveryError(false);
    if (this.running.has(id)) throw new DeliveryError(false);
    const transcript = await this.transcriptFor(id);
    const workspace = transcript ? (await describeTranscript(transcript).catch(() => undefined))?.cwd ?? cwd : cwd;
    if (!workspace || !existsSync(workspace)) throw new DeliveryError(false);
    const { model, effort } = this.settings[id] ?? {};
    const args = ['-p', ...(transcript ? ['--resume', id] : ['--session-id', id]), '--output-format', 'json',
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
      '--permission-prompt-tool', 'mcp__voice_bridge__permission_prompt'];
    const child = spawn(this.bin, args, {
      cwd: workspace, stdio: ['pipe', 'ignore', 'pipe'], detached: true,
      env: { ...process.env, CLAUDE_CALL_HEADLESS: '1', CLAUDE_CALL_SESSION_ID: id },
    });
    let errors = '';
    child.stderr?.on('data', chunk => { errors = (errors + chunk.toString()).slice(-2000); });
    try { await once(child, 'spawn'); } catch { throw new DeliveryError(false); }
    this.running.set(id, child);
    const done = new Promise<number | null>(resolve => child.on('close', code => {
      if (this.running.get(id) === child) this.running.delete(id);
      if (code !== 0) console.warn(`[Claude] Headless turn exited with ${code}: ${errors.trim().split('\n').at(-1) ?? ''}`);
      resolve(code);
    }));
    child.stdin!.end(text);
    return { done };
  }
}
