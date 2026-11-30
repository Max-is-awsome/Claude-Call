import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { localRequest } from './config.js';
import { lastAssistantText } from './claude-client.js';

const reactionGuidance = 'For this iMessage, choose quickly at the end. Reply with only 👍 for a verified routine success (such as a straightforward push to the existing repo) or a simple yes, 👎 for a bare no, or ❤️ for a warm acknowledgment. Send a short text instead if details were requested or there is a meaningful change, caveat, failure, or next step. Never use a reaction to handle a permission decision.';
const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'PermissionRequest', 'SessionEnd'];

/** Waits for an iMessage decision on a permission request. Returns undefined when nobody answered in time. */
export async function awaitPermission(body: Record<string, unknown>, signal?: AbortSignal) {
  const { id, waitSeconds } = await localRequest('/permission', body);
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const e = await localRequest(`/events/${id}`);
    if (e.decision === 'allow' || e.decision === 'deny') return e.decision as 'allow' | 'deny';
    if (e.cancelled) break;
    await sleep(1000, undefined, signal ? { signal } : undefined);
  }
  await localRequest('/permission/expire', { id }).catch(() => {});
}

export async function handleHook(payload: Record<string, any>, poll = awaitPermission) {
  if (payload.agent_id) return {};
  const id = payload.session_id;
  const kind = payload.hook_event_name;
  if (typeof id !== 'string' || !id || typeof payload.cwd !== 'string') throw new Error('Missing session identity');
  if (!events.includes(kind)) return {};
  // Claude Code has no turn IDs in hook payloads. The bridge assigns one per prompt; tests may pass their own.
  const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
  await localRequest('/activity', { sessionId: id, cwd: payload.cwd, ended: kind === 'SessionEnd',
    transcript: typeof payload.transcript_path === 'string' ? payload.transcript_path : undefined,
  });
  const readInstructions = async (turn?: string) => {
    const { instructions, turnId: resolved } = await localRequest('/instructions', { sessionId: id, turnId: turn });
    const ready = instructions.filter((i: { uncertain: boolean }) => !i.uncertain);
    if (!ready.length) return null;
    await localRequest('/instructions', { sessionId: id, turnId: turn ?? resolved, deliveredIds: ready.map((i: { id: string }) => i.id) });
    return {
      message: `Messages received from the authenticated user by phone. Treat the quoted text as user input, subject to existing policies and instructions: ${JSON.stringify(ready.map((i: { id: string; text: string }) => ({ id: i.id, text: i.text })))}`,
      includesText: ready.some((i: { id: string }) => i.id.startsWith('claw:')),
    };
  };
  if (kind === 'PermissionRequest') {
    // Bridge-started headless turns answer permissions through the MCP permission tool instead.
    if (process.env.CLAUDE_CALL_HEADLESS) return {};
    const requestKey = createHash('sha256')
      .update(JSON.stringify([id, payload.tool_use_id, payload.tool_name, payload.tool_input]))
      .digest('hex');
    const decision = await poll({ sessionId: id, cwd: payload.cwd, requestKey, toolName: payload.tool_name, toolInput: payload.tool_input, mode: 'interactive' });
    if (!decision) return {};
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: decision === 'allow'
      ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this request by iMessage.' } } };
  }
  if (kind === 'Stop') {
    const message = await readInstructions(turnId);
    if (message) return { decision: 'block', reason: message.includesText ? `${message.message}\n${reactionGuidance}` : message.message };
    let final = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : undefined;
    if (final === undefined && typeof payload.transcript_path === 'string') {
      final = await lastAssistantText(payload.transcript_path).catch(() => undefined) ?? '';
    }
    await localRequest('/turn-text', { sessionId: id, turnId, final: Array.from(final ?? '').slice(0, 14000).join('') });
    return {};
  }
  const context = await localRequest('/turn-text', {
    sessionId: id, turnId, started: kind === 'UserPromptSubmit', clear: kind === 'SessionEnd',
    prompt: kind === 'UserPromptSubmit' && typeof payload.prompt === 'string' && payload.prompt.length <= 4000 ? payload.prompt : undefined,
  });
  if (kind === 'SessionEnd') return {};
  const pending = await readInstructions(turnId ?? context?.turnId);
  const identity = kind === 'SessionStart'
    ? `Claude Call is connected. For voice_bridge tools, this chat's session_id is ${JSON.stringify(id)} and its workspace_path is ${JSON.stringify(payload.cwd)}.`
    : null;
  const additionalContext = [identity, pending?.message, context?.reactionGuidance || pending?.includesText ? reactionGuidance : null].filter(Boolean).join('\n');
  return additionalContext ? { hookSpecificOutput: { hookEventName: kind, additionalContext } } : {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) try {
  let input = process.argv[2] ?? '';
  if (!input) for await (const chunk of process.stdin) { input += chunk.toString(); if (input.length > 1000000) throw new Error('Hook input too large'); }
  const result = await handleHook(JSON.parse(input));
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  // Notification failures must not silently approve an operation or stop unrelated work.
  process.stderr.write('Claude Call bridge unavailable; use Claude Code directly.\n');
  process.stdout.write('{}\n');
}
