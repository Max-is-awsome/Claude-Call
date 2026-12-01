import express from 'express';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { serverConfig, projectRoot, type Config } from './config.js';
import { Router, type MirroredReply } from './session-router.js';
import { Providers, equalSecret, validSignature, xml } from './providers.js';
import { homedir } from 'node:os';
import { ClaudeClient, describeTranscript, effortLevels, matchModel, remoteControlState, type SessionChoice } from './claude-client.js';
import { bridgeVoice, type VoiceContext } from './voice-session.js';
import { Claw, replyReactions, type ClawMessage, type ReplyReaction } from './claw.js';
import { latestUsageLimit, transcriptPath } from './usage-limit.js';

const sessionId = z.string().min(1).max(200);
const text = z.string().min(1).max(4000);
const eventInput = z.object({ sessionId, key: z.string().min(1).max(500), question: text, kind: z.enum(['question', 'approval']), textDecision: z.boolean().optional(), urgency: z.enum(['normal', 'urgent']).optional() });
const secretPattern = /[\r\n]|cm_live_|swapi_|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|(?:api[_-]?key|token|password|secret|authorization)\s*[:=]/i;
/** A short, secret-free description of a permission request that can be approved by reaction, or undefined. */
/** Permission previews are JSON-shaped text that may be cut short; recover the fields reviewableRequest needs. */
export function previewInput(preview: string) {
  try { return JSON.parse(preview); } catch {}
  const input: Record<string, string> = {};
  for (const key of ['command', 'file_path', 'notebook_path', 'url']) {
    const match = preview.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`));
    if (match) try { input[key] = JSON.parse(match[1]); } catch {}
  }
  return input;
}
export function reviewableRequest(tool: string, input: unknown) {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const field = tool === 'Bash' ? i.command : ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) ? i.file_path ?? i.notebook_path
    : tool === 'WebFetch' ? i.url : undefined;
  if (typeof field !== 'string') return;
  const value = field.trim();
  if (!value || value.length > 600 || secretPattern.test(value)) return;
  return tool === 'Bash' ? value : `${tool} ${value}`;
}
const activityInput = z.object({ sessionId, cwd: z.string().max(4096), pids: z.array(z.number().int().positive()).max(16).optional(), summary: z.string().max(4000).optional(), ended: z.boolean().optional(), cancel: z.boolean().optional(), transcript: z.string().max(4096).optional() });

export function createBridge(c: Config, router: Router, providers = new Providers(c), claude = new ClaudeClient(), Messenger = Claw) {
  const startedAt = Date.now();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  app.use((_req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" }); next(); });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/internal', (req, res, next) => {
    if (!equalSecret(req.get('authorization') ?? '', `Bearer ${c.BRIDGE_TOKEN}`)) { res.sendStatus(401); return; }
    next();
  });
  const endCalls = async (calls: string[]) => { for (const sid of calls) await providers.hangup(sid).catch(() => console.error('Could not cancel an existing call')); };
  const replies = new Map(Object.entries(router.state.mirroredReplies ?? {}));
  const saveReplies = () => { router.state.mirroredReplies = Object.fromEntries(replies); router.save(); };
  const activeTurns = new Map<string, string>();
  // Hooks carry no turn ID, so a restart in the middle of a turn has to recall it from what was saved.
  for (const session of Object.values(router.state.sessions)) if (session.completionTiming) activeTurns.set(session.id, session.completionTiming.turnId);
  for (const [id, reply] of replies) if (reply.turnId) activeTurns.set(id, reply.turnId);
  const runningTurns = new Map<string, number>();
  // An interrupted turn fires no Stop hook, so a turn with no hook activity for ten minutes counts as idle.
  type ChannelConn = { socket: WebSocket; pid: number; channel: boolean; tty?: string };
  const channels = new Set<ChannelConn>();
  const relays = new Map<string, { conn: ChannelConn; requestId: string }>();
  const pendingChannelTurns = new Map<string, { turnId: string; at: number }>();
  // Each Claude Code process starts its own voice_bridge server; hooks report the same process among their ancestors.
  const sessionForPid = (pid: number) => Object.values(router.state.sessions)
    .filter(session => !session.ended && session.pids?.includes(pid)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  // The chat a Claude Code process is on now, even if a hook marked it ended (for example after a stray SessionEnd).
  const currentForPid = (pid: number) => Object.values(router.state.sessions)
    .filter(session => session.pids?.includes(pid)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const liveChannel = (id: string) => [...channels].find(conn => conn.channel && currentForPid(conn.pid)?.id === id
    && router.state.sessions[id]?.terminal !== false);
  const waitFor = async <T>(check: () => T | undefined, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 500))) {
      const value = check();
      if (value) return value;
    }
  };
  // A chat counts as a Terminal chat once it has connected through the voice_bridge channel.
  const markTerminal = () => {
    let changed = false;
    for (const conn of channels) {
      const session = conn.channel ? sessionForPid(conn.pid) : undefined;
      if (session && !session.terminal) { session.terminal = true; changed = true; }
      // Every Terminal chat stays open until you delete it.
      if (session && session.terminal && !session.keepAlive) { session.keepAlive = true; changed = true; }
    }
    if (changed) router.save();
  };
  /** Opens a Terminal chat with Remote Control and waits until it connects to Claude Call. */
  async function openNewChat(cwd: string) {
    const pid = await claude.openChat(cwd).catch(() => undefined);
    const session = pid ? await waitFor(() => { const found = sessionForPid(pid); return found && liveChannel(found.id) ? found : undefined; }, 30_000) : undefined;
    if (session) markTerminal();
    return session;
  }
  async function liveSessions(): Promise<SessionChoice[]> {
    const live = new Map<string, SessionChoice>();
    for (const conn of channels) {
      const session = conn.channel ? sessionForPid(conn.pid) : undefined;
      if (!session || live.has(session.id)) continue;
      const described = session.transcript ? await describeTranscript(session.transcript).catch(() => undefined) : undefined;
      live.set(session.id, { id: session.id, cwd: session.cwd, title: described?.title ?? session.title ?? basename(session.cwd) });
    }
    return [...live.values()];
  }
  const pendingCommands = new Map<string, { command: string; label: string; pid: number; quiet?: boolean }[]>();
  const typeCommand = (pid: number, command: string) => claude.typeInto(pid, command).catch(() => false);
  // Settings changes asked for mid-turn are typed once the turn ends, so they don't land in the middle of work.
  function flushCommands(id: string) {
    const commands = pendingCommands.get(id);
    if (!commands) return;
    pendingCommands.delete(id);
    void (async () => {
      for (const { command, label, pid, quiet } of commands) {
        const typed = command === '/rename' ? Boolean(await claude.autoName(pid).catch(() => undefined)) : await typeCommand(pid, command);
        if (!typed && !quiet && claw.connected) await claw.send(`I couldn’t switch the chat (${label.toLowerCase()}). Type ${command} in it on your Mac.`).catch(() => {});
      }
    })();
  }
  const turnRunning = (id: string) => (runningTurns.has(id) && Date.now() - (router.state.sessions[id]?.updatedAt ?? 0) < 600_000);
  let typing = false;
  const updateTyping = () => {
    const active = [...replies.values()].some(reply => reply.finalText === undefined && reply.reaction !== 'final'
      && (reply.turnId || Date.now() - reply.receivedAt < 10_000));
    if (active || typing) claw.typing(active);
    typing = active;
  };
  function expectReply(id: string, message: { messageId: string; text: string }, turnId?: string): MirroredReply {
    const previous = replies.get(id);
    if (previous) flushFinal(id, previous);
    const reply: MirroredReply = { messageId: message.messageId, text: message.text.trim(), receivedAt: Date.now(), turnId };
    replies.set(id, reply);
    saveReplies();
    updateTyping();
    return reply;
  }
  let inbox = Promise.resolve();
  let sessionSwitch = 0;
  async function sendFromSession(id: string, body: string) {
    const beforeSwitch = sessionSwitch;
    const sent = await claw.send(body);
    // Only Terminal chats take iMessages, so texts from desktop app chats (like Done) don't move your iMessage chat.
    if (sessionSwitch === beforeSwitch && router.state.sessions[id]?.terminal) router.state.textSessionId = id;
    const messageId = sent?.messageId ?? sent?.message_id;
    if (typeof messageId === 'string') router.rememberStatusText(messageId, id);
    else router.save();
    return sent;
  }
  async function handleText(message: ClawMessage) {
    const input = message.text.trim();
    const menu = router.state.sessionMenu;
    const list = /^\/sessions?$/i.test(input);
    const start = /^\/sessions?\s+new$/i.test(input);
    if (router.state.handledMenuMessages?.includes(message.messageId)) return;
    const model = input.match(/^\/model(?:\s+([\s\S]+))?$/i);
    const effort = input.match(/^\/effort(?:\s+([\s\S]+))?$/i);
    const usage = /^\/usage$/i.test(input);
    const remove = input.match(/^(?:delete|close|remove)\s+(\d+)$/i);
    if (model || effort || list || start || usage || remove || (menu && /^(?:\d+|cancel)$/i.test(input))) {
      if (message.sentAt && !Number.isFinite(Date.parse(message.sentAt))) return;
      if (message.sentAt && Date.now() - Date.parse(message.sentAt) > 3600000) return;
      const remember = () => {
        router.state.handledMenuMessages = [...(router.state.handledMenuMessages ?? []).slice(-199), message.messageId];
        router.save();
      };
      if (usage) {
        remember();
        const limits = router.state.usage;
        if (!limits) { await claw.send('I don’t have your Claude usage yet. It updates after Claude Code’s next reply.'); return; }
        const format = (percent: number | undefined) => percent === undefined ? 'unavailable' : `${Math.round(percent)}% used`;
        await claw.send(`Claude usage\n5-hour limit: ${format(limits.fiveHour)}\nWeekly limit: ${format(limits.weekly)}`);
      } else if (start) {
        // Claim the incoming message first so a retried text doesn't open a second chat.
        remember();
        const session = await openNewChat(router.textTarget()?.cwd || homedir());
        if (!session) { await claw.send('I opened a new chat on the Mac but couldn’t confirm it connected. Check /sessions in a moment.'); return; }
        router.select({ id: session.id, cwd: session.cwd, title: 'New chat' });
        sessionSwitch++;
        await claw.send('New Claude Code chat opened and selected. It’s also in your Claude apps. Send your first message whenever you’re ready.');
      } else if (model || effort) {
        remember();
        const selected = router.textTarget();
        if (!selected || selected.ended) { await claw.send('Choose a session with /sessions first.'); return; }
        const conn = liveChannel(selected.id);
        if (conn) {
          // A live chat changes settings the way a person would: by typing the slash command into it.
          const level = (effort?.[1] ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
          const match = model ? matchModel(model[1] ?? '') : undefined;
          if (effort && !Object.hasOwn(effortLevels, level)) { await claw.send('Use /effort followed by low, medium, high, extra high, or max.'); return; }
          if (model && !match) { await claw.send('I couldn’t match that model name. Try fable, opus, sonnet, or haiku, with an optional version.'); return; }
          const command = effort ? `/effort ${effortLevels[level as keyof typeof effortLevels]}` : `/model ${match!.model}`;
          const label = effort ? `Effort set to ${level}` : `Model set to ${match!.displayName}`;
          if (turnRunning(selected.id)) {
            pendingCommands.set(selected.id, [...(pendingCommands.get(selected.id) ?? []), { command, label, pid: conn.pid }]);
            await claw.send(`${label} once the current turn finishes.`);
            return;
          }
          await claw.send(await typeCommand(conn.pid, command) ? `${label}.` : `I couldn’t find that chat’s Terminal window. Type ${command} in it on your Mac.`);
          return;
        }
        await claw.send('That chat isn’t open in Terminal on the Mac, so I can’t change it. Pick an open chat with /sessions.');
      } else if (list) {
        if (!menu) {
          const available = await liveSessions();
          if (!available.length) { await claw.send('No Claude Code sessions are available.'); return; }
          available.forEach(choice => router.rememberSession(choice));
          router.state.sessionMenu = available.map(choice => choice.id);
        }
        remember();
        const lines = router.state.sessionMenu!.map((id, index) => `${index + 1}. ${router.state.sessions[id]?.title ?? 'Unavailable session'}${router.textTarget()?.id === id ? ' (selected)' : ''}`);
        let page = '';
        for (const line of [...lines, '', 'Reply with a number to switch, delete and a number to close that chat, or cancel.']) {
          if (page.length + line.length > 1700) { await claw.send(page.trim()); page = ''; }
          page += line + '\n';
        }
        await claw.send(page.trim());
      } else if (remove) {
        remember();
        if (!menu) { await claw.send('Text /sessions first, then delete and the chat’s number.'); return; }
        const id = menu[Number(remove[1]) - 1];
        const session = id ? router.state.sessions[id] : undefined;
        if (!id || !session) { await claw.send('That number isn’t in the menu. Reply with a listed number or cancel.'); return; }
        const title = session.title ?? 'That chat';
        const conn = liveChannel(id);
        // Closing a chat ends its Claude Code process and Terminal window, and it won't be reopened by later texts.
        session.terminal = false;
        session.keepAlive = false;
        session.ended = true;
        if (router.state.selectedSessionId === id) router.state.selectedSessionId = undefined;
        if (router.state.textSessionId === id) router.state.textSessionId = undefined;
        router.save();
        await endCalls(router.cancel(id));
        if (conn && !await claude.closeChat(conn.pid).catch(() => false)) {
          await claw.send(`I couldn’t close ${title} on the Mac. It won’t get any more texts.`);
          return;
        }
        await claw.send(`Closed ${title}.`);
      } else if (/^cancel$/i.test(input)) {
        router.state.sessionMenu = undefined;
        remember();
        await claw.send('Session selection canceled.');
      } else {
        const target = menu![Number(input) - 1];
        if (!target) { await claw.send('That number isn’t in the menu. Reply with a listed number or cancel.'); return; }
        const available = await liveSessions();
        const choice = available.find(session => session.id === target);
        if (!choice) { await claw.send('That session is unavailable. Choose another number or cancel and reopen /sessions.'); return; }
        router.select(choice);
        sessionSwitch++;
        remember();
        await claw.send(`Switched to ${choice.title}.`);
      }
      return;
    }
    const e = router.textReply(message);
    if (!e) {
      const target = router.textTarget();
      if (!message.replyTo && target?.ended) {
        // A closed Terminal chat is reopened in Terminal when the message is delivered.
        if (target.terminal && await claude.hasTranscript(target.id)) router.touch(target.id, target.cwd);
      }
      const queued = router.followUp(message);
      if (queued) {
        const reply = expectReply(queued.sessionId, message);
        void deliver(queued.sessionId, queued.text, queued.id).then(async result => {
          if (result.delivered && result.turnId && replies.get(queued.sessionId) === reply) {
            reply.turnId = result.turnId;
            saveReplies();
          }
          console.info('[Claw] Follow-up', result.delivered ? 'started in Claude Code' : result.active ? 'queued for the running turn' : 'saved for a Claude Code hook');
          if (!result.delivered && !result.active) await claw.send(result.message ?? 'Delivery is unconfirmed.');
        }).catch(() => console.error('[Claw] Follow-up delivery failed; message is queued'));
      } else if (!message.replyTo && (!router.textTarget() || router.textTarget()?.ended)
        && !router.state.instructions.some(item => item.id === `claw:${message.messageId}`)) {
        await claw.send('There’s no available session selected. Text /sessions to choose one.');
      }
      return;
    }
    if (e.kind === 'approval' && !/^(y|yes|n|no)$/i.test(e.reply!)) router.queue(e.sessionId, e.reply!, e.id);
    if (e.kind === 'question') {
      const turn = turnRunning(e.sessionId) ? activeTurns.get(e.sessionId) : undefined;
      const reply = expectReply(e.sessionId, message, turn);
      // The turn that asked already ended (the question was left waiting in the background), so the next one answers.
      if (!turn) { reply.nextTurn = true; saveReplies(); }
    }
    if (e.callSid) void endCalls([e.callSid]);
    console.info('[Claw] Received reply & canceled SignalWire escalation');
  }
  const claw = new Messenger(c, message => {
    inbox = inbox.then(() => handleText(message)).catch(() => {
      console.warn('[Claw] Text routing failed');
      return claw.send('I couldn’t complete that session request. Try /sessions again.').then(() => {}, () => {});
    });
  }, reaction => {
    const event = Object.values(router.state.events).find(e => e.kind === 'approval' && e.clawMessageId === reaction.messageId);
    if (event && (reaction.reactionType === 'like' || reaction.reactionType === 'dislike') && (event.approvalCommand || event.textDecision)) {
      if (event.reactionClaimed || event.reply !== null) return;
      if (event.cancelled || event.acknowledged || Date.now() > event.dueAt) {
        event.reactionClaimed = true;
        router.save();
        void claw.send('That request already moved to Claude Code. Review it there.').catch(() => {});
        return;
      }
      event.reactionClaimed = true;
      const allow = reaction.reactionType === 'like';
      router.reply(event.id, allow ? 'Yes' : 'No', allow ? 'allow' : 'deny');
      const relay = relays.get(event.id);
      if (relay) relay.conn.socket.send(JSON.stringify({ type: 'verdict', request_id: relay.requestId, behavior: allow ? 'allow' : 'deny' }));
      if (event.callSid) void endCalls([event.callSid]);
      return;
    }
    // A reaction to an approval that must be reviewed in Claude Code is not an answer to pass along.
    if (event) return;
    // 👍 or 👎 on a question Claude is waiting on answers it yes or no, the same as texting it.
    const question = Object.values(router.state.events).find(e => e.kind === 'question' && e.clawMessageId === reaction.messageId);
    if (question && (reaction.reactionType === 'like' || reaction.reactionType === 'dislike')) {
      if (question.cancelled || question.reply !== null || question.reactionClaimed) return;
      question.reactionClaimed = true;
      question.clawReplyId = `reaction:${reaction.messageId}`;
      router.reply(question.id, reaction.reactionType === 'like' ? 'Yes' : 'No');
      if (question.callSid) void endCalls([question.callSid]);
      return;
    }
    const queued = router.recordReaction(reaction);
    if (!queued) return;
    void deliver(queued.sessionId, queued.text, queued.id).then(result => {
      console.info('[Claw] Reaction', result.delivered ? 'started in Claude Code' : 'saved for a Claude Code hook');
    }).catch(() => console.error('[Claw] Reaction delivery failed; reaction is queued'));
  });
  app.post('/internal/usage', (req, res) => {
    const percent = z.number().min(0).max(100).optional();
    const { fiveHour, weekly } = z.object({ fiveHour: percent, weekly: percent }).parse(req.body);
    if (fiveHour !== undefined || weekly !== undefined) { router.state.usage = { fiveHour, weekly, at: Date.now() }; router.save(); }
    res.json({ ok: true });
  });
  app.post('/internal/status-text', async (req, res) => {
    const report = text.parse(req.body?.text);
    const result = await claw.send(`Quick project check-in\n${report}\n\nNo reply needed.`);
    const messageId = result?.messageId ?? result?.message_id;
    if (typeof messageId === 'string') router.rememberStatusText(messageId);
    res.json({ sent: true });
  });
  app.post('/internal/react', async (req, res) => {
    const { sessionId: id, cwd, message, reaction, keepReply } = z.object({
      sessionId, cwd: z.string().min(1).max(4096), message: z.string().trim().min(1).max(4000), reaction: z.enum(replyReactions).default('like'),
      keepReply: z.boolean().default(false),
    }).parse(req.body);
    const target = router.reactionTarget(id, cwd, message);
    if (!target) { res.json({ sent: false, reason: 'No unique recent incoming iMessage matches this chat and text' }); return; }
    if (!claw.connected) { res.json({ sent: false, reason: 'Claw is disconnected' }); return; }
    try {
      const sent = await claw.react(target, reaction);
      const pending = replies.get(id);
      if (sent && pending?.messageId === target) {
        pending.reaction = keepReply ? 'acknowledgment' : 'final';
        saveReplies();
        if (!keepReply) updateTyping();
      }
      res.json({ sent });
    }
    catch { res.json({ sent: false, uncertain: true, reason: 'Reaction delivery is unconfirmed. Do not retry automatically.' }); }
  });
  app.post('/internal/turn-text', (req, res) => {
    const body = z.object({
      sessionId, turnId: sessionId.optional(), final: z.string().max(60000).optional(),
      prompt: z.string().max(4000).optional(), started: z.boolean().optional(), clear: z.boolean().optional(),
    }).parse(req.body);
    const { sessionId: id, final, prompt, started, clear } = body;
    // Claude Code hooks carry no turn ID, so each submitted prompt gets one here.
    const channelTurn = pendingChannelTurns.get(id);
    if (started) pendingChannelTurns.delete(id);
    const waiting = replies.get(id)?.nextTurn;
    const turnId = body.turnId ?? (started ? (channelTurn && Date.now() - channelTurn.at < 60_000 ? channelTurn.turnId : randomUUID())
      : clear ? undefined : activeTurns.get(id) ?? (waiting ? randomUUID() : undefined));
    if (turnId) activeTurns.set(id, turnId);
    if (started) runningTurns.set(id, Date.now());
    if (final !== undefined || clear) {
      runningTurns.delete(id);
      // After its first reply, a Terminal chat gets a real name (Claude Code picks one), which Remote Control shows.
      const session = router.state.sessions[id], conn = liveChannel(id);
      if (final !== undefined && session?.terminal && !session.named && conn) {
        session.named = true;
        router.save();
        void claude.named(id).then(named => {
          if (!named) pendingCommands.set(id, [...(pendingCommands.get(id) ?? []), { command: '/rename', label: 'Rename', pid: conn.pid, quiet: true }]);
          flushCommands(id);
        });
      }
      setTimeout(() => flushCommands(id), 500).unref();
    }
    const session = router.state.sessions[id];
    if (session && turnId && prompt && router.state.instructions.some(item => item.remote && item.sessionId === id
      && !item.delivered && item.uncertain && item.text === prompt.trim())) {
      session.remoteTurn = turnId;
      router.save();
    }
    if (clear) { activeTurns.delete(id); if (replies.delete(id)) { saveReplies(); updateTyping(); } }
    if (session && clear && (!turnId || session.completionTiming?.turnId === turnId)) {
      session.completionTiming = undefined;
      router.save();
    }
    if (session && started && turnId && session.completionTiming?.turnId !== turnId) {
      session.completionTiming = { turnId, startedAt: Date.now() };
      router.save();
    }
    const timing = session?.completionTiming;
    const finishedTrackedTurn = timing !== undefined && timing.turnId === turnId && final !== undefined;
    if (session && finishedTrackedTurn) session.completionTiming = undefined;
    const longTurn = finishedTrackedTurn && Date.now() - timing.startedAt > 120_000;
    const reply = replies.get(id);
    let reactionGuidance = false;
    if (reply && turnId) {
      if (reply.nextTurn) { reply.nextTurn = undefined; reply.turnId = turnId; saveReplies(); }
      if (prompt && reply.text === prompt.trim() && !reply.turnId) { reply.turnId = turnId; saveReplies(); }
      if (final === undefined && reply.turnId === turnId && reply.replyGuidanceTurn !== turnId && !reply.reaction) {
        reply.replyGuidanceTurn = turnId;
        saveReplies();
        reactionGuidance = true;
      }
      if (final !== undefined && reply.turnId === turnId && reply.finalText === undefined) {
        if (session) session.notifiedDoneTurn = turnId;
        if (reply.reaction !== 'final' && final.trim()) reply.finalText = final.trim();
        else replies.delete(id);
        saveReplies();
        updateTyping();
        flushFinal(id, reply);
      }
    } else if (longTurn && turnId && final?.trim()) {
      if (session && session.remoteTurn !== turnId && session.notifiedDoneTurn !== turnId && session.pendingDoneTurn !== turnId) {
        session.pendingDoneTurn = turnId;
      }
    }
    if (finishedTrackedTurn) {
      router.save();
      flushDone(id);
    }
    res.json({ ok: true, reactionGuidance, turnId });
  });
  function flushDone(id: string) {
    const session = router.state.sessions[id];
    if (!claw.connected || !session?.pendingDoneTurn) return;
    session.notifiedDoneTurn = session.pendingDoneTurn;
    session.pendingDoneTurn = undefined;
    router.save();
    void sendFromSession(id, 'Done').then(() => console.info('[Claw] Sent completion text'))
      .catch(() => console.warn('[Claw] Completion text delivery failed'));
  }
  function flushFinal(id: string, reply: MirroredReply) {
    if (!claw.connected || reply.finalText === undefined) return;
    // Claim before sending so a restart cannot send the same reply twice.
    replies.delete(id);
    saveReplies();
    void sendTurnReply(id, reply, reply.finalText).catch(() => console.warn('[Claw] Final iMessage reply failed'));
  }
  async function sendTurnReply(id: string, reply: { messageId: string; text: string; reaction?: 'acknowledgment' | 'final' }, final: string) {
    const answer = final.replace(/[.!]$/, '').trim().toLowerCase();
    const reactions = new Map<string, ReplyReaction>([['👍', 'like'], ['👎', 'dislike'], ['❤️', 'love'], ['❤', 'love']]);
    const question = reply.text.endsWith('?') || /^(is|are|was|were|do|does|did|can|could|will|would|has|have|should)\s/i.test(reply.text);
    let reaction = reactions.get(answer);
    if (!reaction && question && (answer === 'yes' || answer === 'no')) reaction = answer === 'yes' ? 'like' : 'dislike';
    if (!reaction && /^(great (work|job)|nice (work|job)|well done)[.!]?$/i.test(reply.text)
      && /^(thanks|thank you)[!.]?$/.test(answer)) reaction = 'love';
    if (reply.reaction !== 'acknowledgment' && reaction && await claw.react(reply.messageId, reaction).catch(() => false)) {
      console.info('[Claw] Sent reaction as final reply');
      return;
    }
    // Keep each message within the provider's text size and avoid splitting Unicode characters.
    for (const part of final.match(/[\s\S]{1,1800}/gu) ?? []) {
      await sendFromSession(id, part);
    }
    console.info('[Claw] Sent Claude Code final reply');
  }
  app.post('/internal/activity', async (req, res) => {
    const a = activityInput.parse(req.body);
    router.touch(a.sessionId, a.cwd, a.summary, a.ended, a.transcript ? transcriptPath(a.transcript, a.sessionId) : undefined, a.pids);
    if (a.pids) markTerminal();
    if (a.cancel || a.ended) await endCalls(router.cancel(a.sessionId));
    res.json({ ok: true });
  });
  function createEvent(a: z.infer<typeof eventInput>, approvalCommand?: string, delay = c.ESCALATION_TIMEOUT_SECONDS) {
    const nativeApproval = a.kind === 'approval' && a.key.startsWith('permission:');
    const oldCalls = nativeApproval ? [] : Object.values(router.state.events)
      .filter(e => e.sessionId === a.sessionId && e.key !== a.key && !e.cancelled && e.callSid).map(e => e.callSid!);
    const result = router.create(a.sessionId, a.key, a.question, a.kind, delay, Date.now(), a.kind === 'question' && a.urgency === 'urgent');
    if (result.fresh) {
      if (a.kind === 'approval') {
        result.event.textDecision = a.textDecision === true;
        result.event.approvalCommand = approvalCommand;
        router.save();
      }
      void endCalls(oldCalls);
      if (c.CLAW_API_KEY) {
        const e = result.event;
        const alert = e.kind === 'approval' ? 'Quick approval check' : 'Hey, I could use your help.';
        const options = e.kind === 'approval'
          ? e.approvalCommand ? 'React 👍 to approve once or 👎 to deny.' : 'Review it in Claude Code.'
          : 'Text me back, or react 👍 for yes or 👎 for no.';
        const summary = e.kind === 'approval' ? e.question : e.question.slice(0, 1500);
        void sendFromSession(e.sessionId, `${alert}\n${summary}\n\n${options}`).then(result => {
          const id = result?.messageId ?? result?.message_id;
          if (typeof id === 'string') e.clawMessageId = id;
          e.clawSentAt = Date.now();
          router.save();
          console.info('[Claw] Sent iMessage alert');
        }).catch(() => { e.error = e.emergencyCall ? 'iMessage send failed; emergency call remains scheduled' : 'iMessage send failed'; router.save(); });
      }
    }
    return { id: result.event.id, dueAt: result.event.dueAt, textEnabled: Boolean(c.CLAW_API_KEY) };
  }
  app.post('/internal/events', (req, res) => {
    res.json(createEvent(eventInput.parse(req.body)));
  });
  app.get('/internal/events/:id', (req, res) => {
    const e = router.state.events[req.params.id];
    if (!e) { res.sendStatus(404); return; }
    res.json({ id: e.id, reply: e.reply, decision: e.decision, cancelled: e.cancelled, acknowledged: e.acknowledged, error: e.error });
  });
  app.post('/internal/cancel', async (req, res) => { const { sessionId: id } = z.object({ sessionId }).parse(req.body); await endCalls(router.cancel(id)); res.json({ ok: true }); });
  app.post('/internal/instructions', (req, res) => {
    const a = z.object({ sessionId, deliveredIds: z.array(z.string()).max(100).optional(), turnId: sessionId.optional() }).parse(req.body);
    if (a.deliveredIds) router.delivered(a.sessionId, a.deliveredIds);
    const reply = replies.get(a.sessionId);
    const turnId = a.turnId ?? activeTurns.get(a.sessionId);
    if (reply && turnId && a.deliveredIds?.includes(`claw:${reply.messageId}`)) { reply.turnId = turnId; saveReplies(); }
    res.json({ instructions: router.pending(a.sessionId), turnId });
  });
  app.get('/internal/status', (_req, res) => res.json({ sessions: Object.values(router.state.sessions), active: router.selected() ?? null }));

  const ackEvent = (id: string, token: unknown) => {
    const e = router.state.events[id];
    return e && typeof token === 'string' && equalSecret(token, e.ackToken) && Date.now() - e.createdAt < 86400000 ? e : undefined;
  };
  app.get('/ack/:id', (req, res) => {
    const e = ackEvent(req.params.id, req.query.token);
    if (!e) { res.sendStatus(403); return; }
    // GET only renders: preview crawlers must not acknowledge notifications.
    res.type('html').send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Claude Call notification</title><style>body{font:20px system-ui;max-width:32rem;margin:3rem auto;padding:1rem}button{font:inherit;padding:1rem;border-radius:.5rem}</style><h1>Claude Call notification</h1><p>Stop the escalation call for this notification.</p><form method="post" action="/ack/${e.id}"><input type="hidden" name="token" value="${e.ackToken}"><button>Acknowledge — don’t call</button></form></html>`);
  });
  app.post('/ack/:id', async (req, res) => {
    const e = ackEvent(req.params.id, req.body.token);
    if (!e) { res.sendStatus(403); return; }
    router.ack(e.id);
    if (e.callSid) await endCalls([e.callSid]);
    res.type('html').send('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Acknowledged</title><h1>Acknowledged</h1><p>The escalation call has been cancelled. You can close this page.</p></html>');
  });

  const grants = new Map<string, VoiceContext & { expires: number }>();
  const usedCalls = new Set<string>();
  const base = c.PUBLIC_WEBHOOK_URL.replace(/\/$/, '');
  const signedVoiceRequest = (req: express.Request) => {
    const signature = req.get('x-signalwire-signature') ?? '';
    return !!signature && !!req.is('application/x-www-form-urlencoded') && !!req.body && validSignature(c, signature, req.originalUrl, req.body);
  };
  app.post('/voice/stream-status', (req, res) => {
    if (!signedVoiceRequest(req)) { res.sendStatus(403); return; }
    const event = req.body.StreamEvent;
    if (['stream-started', 'stream-stopped', 'stream-error'].includes(event)) {
      const code = String(req.body.StreamError ?? '').split(':')[0];
      console.info('SignalWire media status:', event, /^[a-z_]{1,60}$/.test(code) ? code : '');
    }
    res.sendStatus(204);
  });
  app.post(['/voice/inbound', '/voice/outbound'], (req, res) => {
    if (!signedVoiceRequest(req)) {
      console.warn('SignalWire voice request rejected: invalid signature or form');
      res.sendStatus(403); return;
    }
    res.type('xml');
    const reject = () => { console.warn('SignalWire voice request rejected: call did not match an eligible bridge session'); res.send('<Response><Reject /></Response>'); };
    if (req.body.AccountSid !== c.SIGNALWIRE_PROJECT_ID || typeof req.body.CallSid !== 'string') { reject(); return; }
    const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : undefined;
    const e = eventId ? router.state.events[eventId] : undefined;
    const outbound = req.path === '/voice/outbound';
    if (outbound) {
      if (req.body.To !== c.USER_PHONE_NUMBER || req.body.From !== c.SIGNALWIRE_PHONE_NUMBER || !e || e.kind !== 'question' || !e.emergencyCall || !e.callAttempted || e.cancelled || e.acknowledged || e.reply !== null || (e.callSid && e.callSid !== req.body.CallSid)) { reject(); return; }
      e.callSid = req.body.CallSid; router.save();
    } else if (req.body.From !== c.USER_PHONE_NUMBER || req.body.To !== c.SIGNALWIRE_PHONE_NUMBER || eventId) { reject(); return; }
    const selected = outbound ? router.state.sessions[e!.sessionId] : router.selected();
    if (outbound && (!selected || selected.ended)) { res.send('<Response><Say>The session that requested this call is unavailable.</Say><Hangup /></Response>'); return; }
    if (usedCalls.has(req.body.CallSid)) { reject(); return; }
    if (usedCalls.size > 10000) { res.send('<Response><Say>Bridge maintenance required.</Say><Hangup /></Response>'); return; }
    usedCalls.add(req.body.CallSid);
    const token = randomBytes(32).toString('hex');
    grants.set(token, { callSid: req.body.CallSid, sessionId: selected?.id ?? '', eventId: e?.id, question: e?.question, approval: e?.kind === 'approval', expires: Date.now() + 60000 });
    console.info('SignalWire voice webhook accepted:', outbound ? 'outbound' : 'inbound');
    // SignalWire's live upgrade didn't carry a usable Authorization header.
    res.send(`<Response><Connect><Stream url="${xml(base.replace(/^https:/, 'wss:') + '/media-stream/' + token)}" codec="PCMU@8000h" statusCallback="${xml(base + '/voice/stream-status')}" /></Connect><Hangup /></Response>`);
  });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err instanceof z.ZodError ? 'Rejected invalid bridge request' : 'Bridge request failed');
    res.status(err instanceof z.ZodError ? 400 : 500).json({ error: 'Request could not be processed' });
  });
  const server = createServer(app);
  const ws = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  async function deliver(id: string, message: string, instructionId: string, allowHookFallback = true) {
    const queued = router.queue(id, message, instructionId);
    if (queued.delivered) return { delivered: true };
    // A running turn picks the message up at its next tool call or when it stops.
    if (turnRunning(id)) return { delivered: false, queued: true, active: true,
      message: 'Queued. The chat is working and will read it at its next step.' };
    // A live Terminal chat takes the message directly through its channel and starts a turn.
    let conn = liveChannel(id);
    const session = router.state.sessions[id];
    // Still running in its Terminal window: never open a second copy, which would take over its Remote Control.
    if (conn && session?.ended) { session.ended = false; router.save(); }
    if (!conn && session?.terminal && await claude.hasTranscript(id)) {
      // A closed Terminal chat is reopened where it was, the way you'd run claude --resume yourself.
      const pid = await claude.openChat(session.cwd, id).catch(() => undefined);
      if (pid) conn = await waitFor(() => liveChannel(id), 30_000);
    }
    if (conn) {
      const turnId = randomUUID();
      conn.socket.send(JSON.stringify({ type: 'push', content: message, meta: { message_id: instructionId.replace(/\W/g, '_').slice(0, 100) } }));
      activeTurns.set(id, turnId);
      runningTurns.set(id, Date.now());
      pendingChannelTurns.set(id, { turnId, at: Date.now() });
      if (session) session.remoteTurn = turnId;
      router.delivered(id, [instructionId]);
      return { delivered: true, turnId };
    }
    if (!allowHookFallback) {
      router.state.instructions = router.state.instructions.filter(item => item !== queued);
      router.save();
      return { delivered: false, message: 'That chat isn’t open in Terminal on the Mac. Ask the caller to pick an open chat.' };
    }
    return { delivered: false, queued: true,
      message: 'That chat isn’t open in Terminal on the Mac. It’ll get your message the next time it runs. Text /sessions to pick an open chat.' };
  }
  const channelServer = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const permissionRequest = z.object({ type: z.literal('permission_request'), request_id: z.string().regex(/^[a-z]{5}$/),
    tool_name: z.string().min(1).max(200), description: z.string().max(4000), input_preview: z.string().max(60000) });
  channelServer.on('connection', socket => {
    const conn: ChannelConn = { socket, pid: 0, channel: false };
    socket.on('message', data => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message?.type === 'hello' && Number.isInteger(message.pid) && message.pid > 1) {
        conn.pid = message.pid; conn.channel = message.channel === true; channels.add(conn);
        if (conn.channel) conn.tty = claude.ttyOf(conn.pid);
        markTerminal();
        return;
      }
      const request = permissionRequest.safeParse(message);
      const session = request.success && conn.channel ? sessionForPid(conn.pid) : undefined;
      if (!request.success || !session) return;
      const summary = reviewableRequest(request.data.tool_name, previewInput(request.data.input_preview));
      const result = createEvent({ sessionId: session.id, key: `permission:relay:${conn.pid}:${request.data.request_id}`, kind: 'approval',
        question: summary ?? `Claude Code wants to use ${request.data.tool_name.slice(0, 80)}.` }, summary, c.APPROVAL_WAIT_SECONDS);
      relays.set(result.id, { conn, requestId: request.data.request_id });
    });
    socket.on('close', () => {
      channels.delete(conn);
      // When a Terminal chat ends (closed here, /exit, or deleted in the app), close the window it leaves behind.
      if (conn.tty) setTimeout(() => void claude.closeDeadTab(conn.tty!).catch(() => {}), 3000).unref();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/internal/channel') {
      if (!equalSecret(req.headers.authorization ?? '', `Bearer ${c.BRIDGE_TOKEN}`)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
      channelServer.handleUpgrade(req, socket, head, ws => channelServer.emit('connection', ws, req));
      return;
    }
    const token = req.url?.match(/^\/media-stream\/([a-f0-9]{64})$/)?.[1];
    const grant = token ? grants.get(token) : undefined;
    if (!token || !grant || grant.expires < Date.now()) { console.warn('SignalWire media upgrade rejected: invalid or expired grant'); socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    grants.delete(token);
    console.info('SignalWire media upgrade accepted');
    let callSessionId = grant.sessionId;
    ws.handleUpgrade(req, socket, head, phone => bridgeVoice(phone, c, grant, {
      usage: async () => {
        const limits = router.state.usage;
        const remaining = (used?: number) => used === undefined ? null : Math.max(0, Number((100 - used).toFixed(2)));
        return { fiveHourPercentLeft: remaining(limits?.fiveHour), weeklyPercentLeft: remaining(limits?.weekly) };
      },
      changeSettings: async ({ model, effort }) => {
        const id = callSessionId;
        if (!router.state.sessions[id] || router.state.sessions[id].ended) {
          return { error: 'Choose an available Claude Code session first.' };
        }
        const conn = liveChannel(id);
        if (conn) {
          const match = model ? matchModel(model) : undefined;
          if (model && !match) return { error: 'No model matched. Ask the caller for fable, opus, sonnet, or haiku, with an optional version.' };
          const commands = [...(match ? [`/model ${match.model}`] : []), ...(effort ? [`/effort ${effortLevels[effort]}`] : [])];
          if (turnRunning(id)) {
            pendingCommands.set(id, [...(pendingCommands.get(id) ?? []), ...commands.map(command => ({ command, label: 'Settings change', pid: conn.pid }))]);
            return { model: match?.displayName, effort, applies: 'when the current turn finishes' };
          }
          for (const command of commands) if (!await typeCommand(conn.pid, command)) return { error: 'The chat’s Terminal window was not found. Tell the caller to change it on the Mac.' };
          return { model: match?.displayName, effort, applies: 'now' };
        }
        return { error: 'That chat is not open in Terminal on the Mac, so its settings cannot be changed from the phone.' };
      },
      newSession: async () => {
        const session = await openNewChat(router.state.sessions[callSessionId]?.cwd || router.textTarget()?.cwd || homedir());
        if (!session) return { created: false, message: 'The new chat did not connect. Tell the caller to try again or text /session new.' };
        router.select({ id: session.id, cwd: session.cwd, title: 'New chat' });
        sessionSwitch++;
        callSessionId = session.id;
        return { created: true, id: session.id, title: 'New chat', message: 'Opened and selected for this call and for iMessage. It gets a name after its first reply.' };
      },
      sessions: async () => (await liveSessions()).map(({id, title, cwd}) => ({ id, title, workspace: cwd, selected: id === callSessionId })),
      switchSession: async (query, id, workspace) => {
        const sessions = await liveSessions();
        const needle = query.trim().toLowerCase();
        const candidates = workspace ? sessions.filter(s => s.cwd === workspace) : sessions;
        const exact = candidates.filter(s => s.title.toLowerCase() === needle);
        const matching = exact.length ? exact : candidates.filter(s => s.title.toLowerCase().includes(needle));
        if (matching.length !== 1 || matching[0].id !== id) return { switched: false, message: 'Ask which session the caller means.', matches: matching.map(s => s.title) };
        const choice = matching[0];
        if (router.state.sessions[id]?.ended) return { switched: false, message: 'That session is unavailable.' };
        router.rememberSession(choice);
        router.save();
        callSessionId = id;
        return { switched: true, title: choice.title };
      },
      status: async () => {
        const saved = router.state.sessions[callSessionId];
        if (!saved || saved.ended) return { error: 'No available session selected. Ask the caller to choose one.' };
        const title = await claude.title(callSessionId).catch(() => undefined);
        return { chat: title ?? saved.title ?? callSessionId, workspace: saved.cwd, summary: saved.summary,
          liveStatus: turnRunning(callSessionId) ? 'working' : liveChannel(callSessionId) ? 'idle' : 'not open in Terminal', pendingQuestion: callSessionId === grant.sessionId ? grant.question : undefined };
      },
      submit: async reply => {
        if (callSessionId !== grant.sessionId) return { saved: false, error: 'Switch back to the original session to answer its question.' };
        router.reply(grant.eventId!, reply);
        return { saved: true, delivery: 'The chat that asked will get this answer.' };
      },
      queue: (message, id) => !callSessionId || router.state.sessions[callSessionId]?.ended
        ? Promise.resolve({ delivered: false, message: 'Choose an available session before sending an instruction.' })
        : deliver(callSessionId, message, id, false),
      hangup: () => providers.hangup(grant.callSid),
    }));
  });
  let ticking = false, lastDial = 0, lastTyping = 0, lastWatch = 0, watching = false;
  /**
   * Keeps every Terminal chat you haven't deleted open with Remote Control on: reopens chats whose process is gone
   * (a crash or a Mac restart), restarts chats whose Remote Control dropped (resuming reconnects it), and closes chats
   * Claude Code says were deleted in the app.
   */
  async function watchChats() {
    for (const session of Object.values(router.state.sessions)) {
      if (!session.keepAlive || session.terminal === false) continue;
      const conn = liveChannel(session.id);
      const pid = conn?.pid ?? session.pids?.find(candidate => claude.isChat(candidate) && currentForPid(candidate)?.id === session.id);
      const recent = (session.restarts ?? []).filter(at => Date.now() - at < 3_600_000);
      const state = pid ? remoteControlState(await claude.screenOf(pid)) : undefined;
      if (state === 'deleted') {
        session.keepAlive = false; session.terminal = false; session.ended = true;
        router.save();
        if (pid) await claude.stopChat(pid).catch(() => false);
        console.info('[Watch] Closed a chat that was deleted in the app');
        continue;
      }
      const needsRestart = pid ? state === 'failed' && !turnRunning(session.id) : true;
      if (!needsRestart) continue;
      if (recent.length >= 3) {
        if (recent.length === 3 && claw.connected) {
          session.restarts = [...recent, Date.now()];
          router.save();
          await claw.send(`I couldn’t keep ${session.title ?? 'a chat'} running on the Mac. It stopped three times in the last hour.`).catch(() => {});
        }
        continue;
      }
      if (!await claude.hasTranscript(session.id)) continue;
      session.restarts = [...recent, Date.now()];
      router.save();
      if (pid) await claude.stopChat(pid).catch(() => false);
      const reopened = await claude.openChat(session.cwd, session.id).catch(() => undefined);
      console.info(`[Watch] ${pid ? 'Restarted a chat whose Remote Control dropped' : 'Reopened a chat that had stopped'}: ${reopened ? 'ok' : 'failed'}`);
    }
  }
  let lastUsageCheck = 0;
  async function checkUsageLimits() {
    if (!claw.connected || Date.now() - lastUsageCheck < 10_000) return;
    lastUsageCheck = Date.now();
    for (const session of Object.values(router.state.sessions)) {
      if (session.ended || !session.transcript || Date.now() - session.updatedAt > 24 * 60 * 60_000) continue;
      const file = transcriptPath(session.transcript, session.id);
      if (!file) continue;
      const turn = await latestUsageLimit(file, startedAt).catch(() => undefined);
      if (!turn || router.state.sessions[session.id]?.alertedUsageTurn === turn) continue;
      router.state.sessions[session.id].alertedUsageTurn = turn;
      router.save();
      await sendFromSession(session.id, 'Claude Code hit its usage limit while working on a task. That task is paused.')
        .catch(() => console.warn('[Claw] Usage limit alert delivery failed'));
    }
  }
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const [token, g] of grants) if (g.expires < Date.now()) grants.delete(token);
      if (Date.now() - lastTyping >= 4000) {
        lastTyping = Date.now();
        for (const [id, reply] of replies) {
          if (Date.now() - reply.receivedAt > 3600000) { replies.delete(id); saveReplies(); }
          else flushFinal(id, reply);
        }
        updateTyping();
        for (const id of Object.keys(router.state.sessions)) flushDone(id);
      }
      for (const e of router.due()) {
        if (Date.now() - lastDial < 60000) break;
        if (!router.claim(e.id)) continue;
        lastDial = Date.now();
        console.info('[Escalation] Timeout reached, placing SignalWire call');
        try {
          const call = await providers.dial(e);
          e.callSid = call.sid; router.save();
          if (e.cancelled || e.acknowledged || e.reply !== null) await endCalls([call.sid]);
        } catch { e.error = 'Call failed or its outcome is uncertain; no automatic retry'; router.save(); }
      }
    } finally { ticking = false; }
    if (!watching && Date.now() - lastWatch >= 60_000 && Date.now() - startedAt >= 30_000) {
      watching = true; lastWatch = Date.now();
      void watchChats().catch(() => console.warn('[Watch] Chat check failed')).finally(() => { watching = false; });
    }
    void checkUsageLimits().catch(() => console.warn('[Claw] Could not check Claude Code usage limits'));
  };
  return { server, tick, startText: () => claw.start(), close: () => {
    if (typing) claw.typing(false);
    claw.stop();
    ws.clients.forEach(client => client.terminate()); ws.close();
    channelServer.clients.forEach(client => client.terminate()); channelServer.close(); server.close();
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const c = serverConfig();
  const bridge = createBridge(c, new Router(resolve(projectRoot, 'data/state.json')));
  bridge.startText();
  bridge.server.listen(c.PORT, '127.0.0.1', () => console.log(`Voice bridge listening on 127.0.0.1:${c.PORT}`));
  const timer = setInterval(() => void bridge.tick().catch(() => console.error('Escalation scheduler failed')), 1000);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => { clearInterval(timer); bridge.close(); });
}
