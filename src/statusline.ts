import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localRequest } from './config.js';

/** Pulls plan usage out of Claude Code's status line input. Only claude.ai subscribers get these fields. */
export function usageFromStatus(input: any) {
  const used = (window: any) => typeof window?.used_percentage === 'number' && Number.isFinite(window.used_percentage) ? window.used_percentage : undefined;
  const fiveHour = used(input?.rate_limits?.five_hour), weekly = used(input?.rate_limits?.seven_day);
  return fiveHour === undefined && weekly === undefined ? undefined : { fiveHour, weekly };
}

// Claude Code runs this as the status line. It reports usage to the bridge, then runs the user's own
// status line command (passed base64-encoded as the first argument) so the visible status line is unchanged.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let input = '';
  for await (const chunk of process.stdin) { input += chunk.toString(); if (input.length > 1000000) break; }
  let status;
  try { status = JSON.parse(input); } catch {}
  const usage = usageFromStatus(status);
  const report = usage ? localRequest('/usage', usage).catch(() => {}) : Promise.resolve();
  const previous = process.argv[2] ? Buffer.from(process.argv[2], 'base64').toString('utf8') : '';
  if (previous) {
    const child = spawn('/bin/sh', ['-c', previous], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end(input);
    await new Promise(done => child.on('close', done));
  }
  await report;
}
