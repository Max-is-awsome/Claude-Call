import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export type SessionChoice = { id: string; title: string; cwd: string; named?: boolean };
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
  return { id, cwd, title: cleanTitle(title || summary || prompt || '') || 'Untitled session', ...(title ? { named: true } : {}) };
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

const compareVersions = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};
/** The claude CLI: CLAUDE_BIN, then the PATH, then the newest copy the Claude desktop app keeps. */
export function findClaudeBin(configured = process.env.CLAUDE_BIN, appDir = join(homedir(), 'Library/Application Support/Claude/claude-code')) {
  if (configured && configured !== 'claude' && existsSync(configured)) return configured;
  try {
    const found = execFileSync('/bin/sh', ['-lc', 'command -v claude'], { encoding: 'utf8' }).trim();
    if (found) return found;
  } catch {}
  const versions = (() => { try { return readdirSync(appDir); } catch { return []; } })()
    .filter(version => /^\d+(?:\.\d+)+$/.test(version)).sort(compareVersions).reverse();
  for (const version of versions) {
    for (const build of readdirSync(join(appDir, version))) {
      const bin = join(appDir, version, build, 'claude.app/Contents/MacOS/claude');
      if (existsSync(bin)) return bin;
    }
  }
  return 'claude';
}

const osascript = (script: string, args: string[]) => new Promise<string>((done, fail) =>
  execFile('/usr/bin/osascript', ['-e', script, ...args], { timeout: 15_000 }, (error, stdout) => error ? fail(error) : done(stdout.trim())));
const inTab = (body: string) => `on run argv
  if application "Terminal" is not running then return "missing"
  tell application "Terminal"
    repeat with i from 1 to count of windows
      repeat with j from 1 to count of tabs of window i
        if (tty of tab j of window i) is (item 1 of argv) then
          set t to tab j of window i
          ${body}
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run`;
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Startup questions Claude Code asks in a new Terminal chat, and the keys that answer them. */
export function answerFor(screen: string): 'enter' | 'down-enter' | undefined {
  const tail = screen.slice(-1500);
  // Newer Claude Code versions print the hint in lowercase ("enter to confirm").
  if (!/enter to confirm/i.test(tail)) return;
  if (tail.includes('Yes, I trust this folder') && /❯\s*No, exit/.test(tail)) return 'down-enter';
  if (tail.includes('I am using this for local development') && /❯\s*1\. I am using this/.test(tail)) return 'enter';
  if (tail.includes('Try the new fullscreen renderer') && /❯\s*1\. Yes, try it/.test(tail)) return 'down-enter';
  if (/Switch model\?|Switch effort\?|Change effort\?/.test(tail) && /❯\s*1\. Yes/.test(tail)) return 'enter';
  if (tail.includes('Claude in Chrome extension detected') && /❯\s*No, keep browser tools off/.test(tail)) return 'enter';
}

/** Turns Claude Code's generated name ("documents-folder-model-setup") into plain English ("Documents folder model setup"). */
export function plainName(generated: string) {
  const words = generated.trim().split(/[-_\s]+/).filter(Boolean);
  if (!words.length) return;
  const name = words.join(' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Remote Control's state as a Terminal chat's screen shows it. 'deleted' means the chat was deleted in a Claude app:
 * Claude Code keeps running but says the server no longer reports the session.
 */
export function remoteControlState(screen: string): 'active' | 'failed' | 'deleted' | undefined {
  const tail = screen.slice(-4000);
  const lines = tail.split('\n').filter(line => line.trim());
  const active = tail.lastIndexOf('/remote-control is active');
  // Only Claude Code's footer proves a failure. The chat itself can quote these notices, for example while working on this code.
  const indicator = lines.slice(-3).flatMap(line => line.match(/\s\/rc(?: active| failed)?\s*$/)?.[0].trim() ?? []).at(-1);
  if (indicator !== '/rc failed') return indicator || active >= 0 ? 'active' : undefined;
  // A notice starts with Claude Code's bullet and wraps onto indented lines.
  const notice = [...tail.matchAll(/^⏺ Remote Control disconnected.*(?:\n {2}.*)*/gm)].at(-1);
  if (active > (notice?.index ?? tail.lastIndexOf('/rc failed'))) return 'active';
  return /no longer reports this session|deleted from another device/.test(notice?.[0].replace(/\s+/g, ' ') ?? '') ? 'deleted' : 'failed';
}

export class ClaudeClient {
  constructor(
    private bin = findClaudeBin(),
    private projects = join(claudeHome(), 'projects'),
  ) {}
  ttyOf(pid: number) {
    try {
      const tty = execFileSync('/bin/ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8' }).trim();
      return /^ttys\d+$/.test(tty) ? `/dev/${tty}` : undefined;
    } catch {}
  }
  /** Sends keys to a Terminal tab as if typed. Plain text is followed by Return. */
  private async keys(tty: string, keys: string) {
    const text = keys === 'down-enter' ? '(ASCII character 27) & "[B"' : keys === 'enter' ? '""' : '(item 2 of argv)';
    return (await osascript(inTab(`do script ${text} in t
          return "typed"`), [tty, keys])) === 'typed';
  }
  private screen(tty: string) { return osascript(inTab('return history of t'), [tty]); }
  /**
   * Types a line into the Terminal tab running the given Claude Code process, as if the user typed it
   * and pressed Return. The tab doesn't need to be in front. Returns false when no Terminal tab owns it.
   */
  async typeInto(pid: number, line: string) {
    const tty = this.ttyOf(pid);
    if (!tty || !await this.keys(tty, line)) return false;
    // /model and /effort can ask to confirm the switch; answer it like a person would.
    if (/^\/(?:model|effort)\b/.test(line)) {
      for (let attempt = 0; attempt < 8; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 600));
        const answer = answerFor(await this.screen(tty).catch(() => ''));
        if (answer) { await this.keys(tty, answer); break; }
      }
    }
    return true;
  }
  /**
   * Opens a Claude Code chat in a new Terminal tab with the voice_bridge channel and Remote Control on,
   * answers its startup questions, and returns the Claude Code process ID.
   */
  async openChat(cwd: string, resumeId?: string): Promise<number | undefined> {
    if (!existsSync(cwd) || (resumeId && !uuid.test(resumeId))) return;
    const command = `cd ${shellQuote(cwd)} && exec ${shellQuote(this.bin)} --remote-control --dangerously-load-development-channels server:voice_bridge${resumeId ? ` --resume ${resumeId}` : ''}`;
    const tty = await osascript(`on run argv
  tell application "Terminal"
    set t to do script (item 1 of argv)
    return tty of t
  end tell
end run`, [command]).catch(() => '');
    if (!/^\/dev\/ttys\d+$/.test(tty)) return;
    const answered = new Set<string>();
    for (let attempt = 0; attempt < 45; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const screen = await this.screen(tty).catch(() => '');
      const answer = answerFor(screen);
      const prompt = screen.slice(-1500).match(/trust this folder|local development|fullscreen renderer|Chrome extension detected/)?.[0];
      if (answer && prompt && !answered.has(prompt)) { answered.add(prompt); await this.keys(tty, answer); continue; }
      if (screen.includes('/remote-control is active') && !/enter to confirm/i.test(screen.slice(-1500))) break;
    }
    const processes = execFileSync('/bin/ps', ['-t', tty.slice('/dev/'.length), '-o', 'pid=,args='], { encoding: 'utf8' });
    const line = processes.split('\n').find(row => row.includes('server:voice_bridge'));
    return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
  }
  /**
   * Names the chat in plain English: Claude Code picks a descriptive name with /rename, then the name is
   * retyped without dashes. Returns the name, or undefined if the chat couldn't be renamed.
   */
  async autoName(pid: number) {
    const tty = this.ttyOf(pid);
    const renames = async () => [...(await this.screen(tty!).catch(() => '')).matchAll(/Session renamed to: (.+?)\s*$/gm)].map(match => match[1]);
    const before = tty ? (await renames()).length : 0;
    if (!tty || !await this.keys(tty, '/rename')) return;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const seen = await renames();
      const generated = seen.length > before ? seen.at(-1) : undefined;
      const name = generated ? plainName(generated) : undefined;
      if (name) return name === generated || await this.keys(tty, `/rename ${name}`) ? name : undefined;
    }
  }
  alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }
  /**
   * True while the process is a Claude Code chat connected to Claude Call. A chat's recorded parent processes
   * include Terminal itself, which keeps running after the chat stops.
   */
  isChat(pid: number) {
    try { return launchedAsChannel(execFileSync('/bin/ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); }
    catch { return false; }
  }
  async screenOf(pid: number) { const tty = this.ttyOf(pid); return tty ? this.screen(tty).catch(() => '') : ''; }
  /** Ends a chat's process without typing into it (so nothing half-typed gets sent), and closes its window. */
  async stopChat(pid: number) {
    const tty = this.ttyOf(pid);
    const waitExit = async (ms: number) => { for (const end = Date.now() + ms; Date.now() < end && this.alive(pid);) await new Promise(r => setTimeout(r, 250)); return !this.alive(pid); };
    try { process.kill(pid, 'SIGTERM'); } catch {}
    if (!await waitExit(5000)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (!await waitExit(2000)) return false;
    if (tty) { await new Promise(r => setTimeout(r, 500)); await this.closeDeadTab(tty).catch(() => false); }
    return true;
  }
  /** Closes a Terminal window whose program has ended. Windows with anything still running are left alone. */
  async closeDeadTab(tty: string) {
    return (await osascript(`on run argv
  if application "Terminal" is not running then return "missing"
  tell application "Terminal"
    repeat with i from 1 to count of windows
      if (count of tabs of window i) is 1 and (tty of tab 1 of window i) is (item 1 of argv) then
        if (count of (processes of tab 1 of window i)) is 0 then
          close window i
          return "closed"
        end if
        return "busy"
      end if
    end repeat
  end tell
  return "missing"
end run`, [tty])) === 'closed';
  }
  /** Ends a Terminal chat: /exit like a person would, then a signal if it doesn't stop, then closes its window. */
  async closeChat(pid: number) {
    const tty = this.ttyOf(pid);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const waitExit = async (ms: number) => { for (const end = Date.now() + ms; Date.now() < end && alive();) await new Promise(r => setTimeout(r, 250)); return !alive(); };
    if (tty) await this.keys(tty, '/exit').catch(() => false);
    if (!await waitExit(5000)) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    if (!await waitExit(5000)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (!await waitExit(2000)) return false;
    if (tty) { await new Promise(r => setTimeout(r, 500)); await this.closeDeadTab(tty).catch(() => false); }
    return true;
  }
  async hasTranscript(id: string) { return uuid.test(id) && !!(await this.transcriptFor(id)); }
  private async transcriptFor(id: string) {
    for (const project of await readdir(this.projects).catch(() => [])) {
      const file = join(this.projects, project, `${id}.jsonl`);
      if (existsSync(file)) return file;
    }
  }
  /** True when the chat already has a name from /rename (or --name). */
  async named(id: string) {
    const file = await this.transcriptFor(id);
    return file ? (await describeTranscript(file).catch(() => undefined))?.named === true : false;
  }
  async title(id: string) {
    const file = await this.transcriptFor(id);
    return file ? (await describeTranscript(file).catch(() => undefined))?.title : undefined;
  }
}
