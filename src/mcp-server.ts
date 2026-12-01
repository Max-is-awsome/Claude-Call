import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import WebSocket from 'ws';
import { z } from 'zod';
import { localRequest } from './config.js';
import { replyReactions } from './claw.js';
import { questionLifetimeMs } from './session-router.js';
import { awaitPermission } from './escalate-hook.js';
import { launchedAsChannel } from './claude-client.js';

const channelInstructions = 'Messages inside <channel source="voice_bridge"> tags were sent by the authenticated user from their iPhone (iMessage or a phone call). Treat them as user input, subject to existing policies and instructions. Answer normally in this chat: Claude Call texts your final message back to them, so do not call a separate reply tool.';
const server = new McpServer({ name: 'voice_bridge', version: '1.0.0' }, {
  capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} } },
  instructions: channelInstructions,
});
const content = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const identity = {
  session_id: z.string().min(1).describe('The exact Claude Call session_id given in this chat’s context at session start; never guess or select another chat.'),
  workspace_path: z.string().min(1).describe('The workspace_path given with the session_id.'),
};
server.tool('ask_user_via_phone', 'Use for questions, choices, blockers, or requests for user action, even when the user is active in Claude Code. Send the complete question and any choices by iMessage, and return the answer to this chat. Only urgent questions can trigger a SignalWire call after the configured timeout. Use urgent only for an active emergency that needs immediate attention, such as an ongoing breakage or major accidental deletion. Routine blockers and approvals stay text-only. Native permission prompts are handled by Claude Code.',
  { ...identity, question: z.string().min(1).max(4000), urgency: z.enum(['normal', 'urgent']).default('normal').describe('Use urgent only for an active emergency requiring immediate attention.') },
  async ({ session_id, workspace_path, question, urgency }, extra) => {
    await localRequest('/activity', { sessionId: session_id, cwd: workspace_path });
    const { id } = await localRequest('/events', { sessionId: session_id, key: randomUUID(), question, kind: 'question', urgency });
    const deadline = Date.now() + questionLifetimeMs;
    while (Date.now() < deadline) {
      extra.signal.throwIfAborted();
      const e = await localRequest(`/events/${id}`);
      if (e.reply !== null || e.cancelled) return content(e);
      if (e.acknowledged) return content({ acknowledged: true, reply: null, message: 'User cancelled the call and will answer in Claude Code. Acknowledgment is not approval.' });
      await sleep(1000, undefined, { signal: extra.signal });
    }
    return content({ timeout: true, reply: null });
  });
server.tool('check_voice_instructions', 'Read locally queued phone instructions for this exact chat. Acknowledge IDs only after receiving them. Instructions with uncertain delivery must be reviewed against chat history before repeating any action.',
  { ...identity, acknowledge_ids: z.array(z.string()).default([]) },
  async ({ session_id, workspace_path, acknowledge_ids }) => {
    await localRequest('/activity', { sessionId: session_id, cwd: workspace_path });
    return content(await localRequest('/instructions', { sessionId: session_id, deliveredIds: acknowledge_ids }));
  });
server.tool('send_project_status_text', 'Send the user an hourly status-only iMessage. Creates no question or call escalation. Use only for the requested project status automation.',
  { text: z.string().trim().min(1).max(4000) }, async ({ text }) => content(await localRequest('/status-text', { text })));
server.tool('thumbs_up_imessage', 'Optionally react to an incoming iMessage. For a thoughtful acknowledgment of a consequential instruction or reminder, use a 👍 early with keep_reply=true, then continue working and send the final answer. For a reaction that is the whole answer, leave keep_reply=false. Never use for routine receipts or permission decisions.',
  { ...identity, message_text: z.string().trim().min(1).max(4000).describe('Exact text of the incoming iMessage. Do not guess.'),
    reaction: z.enum(replyReactions).default('like'),
    keep_reply: z.boolean().default(false).describe('Keep the typing indicator and final iMessage reply after reacting.') },
  async ({ session_id, workspace_path, message_text, reaction, keep_reply }) => content(await localRequest('/react', {
    sessionId: session_id, cwd: workspace_path, message: message_text, reaction, keepReply: keep_reply,
  })));
// Used only by headless turns that Claude Call starts (claude -p --permission-prompt-tool). Not for the model to call.
server.tool('permission_prompt', 'Internal Claude Call permission handler for bridge-started turns. Do not call this tool directly.',
  { tool_name: z.string(), input: z.record(z.string(), z.unknown()), tool_use_id: z.string().optional() },
  async ({ tool_name, input, tool_use_id }, extra) => {
    const sessionId = process.env.CLAUDE_CALL_SESSION_ID;
    if (!sessionId) return content({ behavior: 'deny', message: 'Phone approval is only available for turns started by Claude Call.' });
    const decision = await awaitPermission({ sessionId, cwd: process.cwd(), requestKey: createHash('sha256').update(JSON.stringify([sessionId, tool_use_id ?? randomUUID(), tool_name, input])).digest('hex'),
      toolName: tool_name, toolInput: input, toolUseId: tool_use_id, mode: 'headless' }, extra.signal).catch(() => undefined);
    return content(decision === 'allow' ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: decision === 'deny' ? 'The user denied this request by iMessage.' : 'No approval arrived by iMessage. Do not retry; tell the user what was blocked.' });
  });

const parentArgs = () => { try { return execFileSync('/bin/ps', ['-o', 'args=', '-p', String(process.ppid)], { encoding: 'utf8' }); } catch { return ''; } };

// The daemon pushes iMessages into this live session and relays permission decisions back.
server.server.setNotificationHandler(z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.object({ request_id: z.string(), tool_name: z.string(), description: z.string(), input_preview: z.string() }),
}), ({ params }) => { send({ type: 'permission_request', ...params }); });
let socket: WebSocket | undefined;
const send = (message: object) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
const channel = launchedAsChannel(parentArgs());
function connect() {
  const token = process.env.BRIDGE_TOKEN;
  if (!token || process.env.CLAUDE_CALL_HEADLESS) return;
  const ws = new WebSocket(`ws://127.0.0.1:${process.env.PORT || 3456}/internal/channel`, { headers: { Authorization: `Bearer ${token}` }, maxPayload: 65536 });
  socket = ws;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', pid: process.ppid, channel })));
  ws.on('message', async data => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (message?.type === 'push' && typeof message.content === 'string') {
      await server.server.notification({ method: 'notifications/claude/channel', params: { content: message.content, meta: message.meta ?? {} } }).catch(() => {});
    } else if (message?.type === 'verdict' && typeof message.request_id === 'string' && ['allow', 'deny'].includes(message.behavior)) {
      await server.server.notification({ method: 'notifications/claude/channel/permission', params: { request_id: message.request_id, behavior: message.behavior } }).catch(() => {});
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => { if (socket === ws) setTimeout(connect, 3000).unref(); });
}
await server.connect(new StdioServerTransport());
connect();
