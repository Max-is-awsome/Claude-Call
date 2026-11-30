import { open } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { claudeHome } from './claude-client.js';

export function transcriptPath(path: string, sessionId: string, projects = join(claudeHome(), 'projects')) {
  const file = resolve(path);
  const fromProjects = relative(resolve(projects), file);
  if (/^[^/]+\/[^/]+\.jsonl$/.test(fromProjects) && !fromProjects.startsWith('..')
    && basename(file) === `${sessionId}.jsonl`) return file;
}

const limitText = /usage limit|limit reached|hit your (?:usage )?limit|limit will reset|out of (?:extra )?usage/i;

/** Returns the ID of the newest top-level usage-limit error written since `since`. */
export async function latestUsageLimit(file: string, since: number) {
  const fd = await open(file, 'r');
  try {
    const { size } = await fd.stat();
    const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    for (const line of lines.reverse()) {
      if (!line.includes('isApiErrorMessage')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.type !== 'assistant' || record.isApiErrorMessage !== true || record.isSidechain) continue;
      const content = record.message?.content;
      const text = Array.isArray(content) ? content.map((block: { text?: unknown }) => typeof block?.text === 'string' ? block.text : '').join(' ') : String(content ?? '');
      if (limitText.test(text) && Date.parse(record.timestamp) >= since && typeof record.uuid === 'string') return record.uuid as string;
    }
  } finally { await fd.close(); }
}
