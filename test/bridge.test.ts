import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import WebSocket from 'ws';
import { Router } from '../src/session-router.js';
import { createBridge } from '../src/server.js';
import { Providers, validSignature } from '../src/providers.js';
import { localRequest, projectRoot, type Config } from '../src/config.js';
import { ancestorPids, handleHook } from '../src/escalate-hook.js';
import { usageFromStatus } from '../src/statusline.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bridgeVoice, isEchoTurn, isPlaybackEcho, streamSpeech, waitForCallerTurn } from '../src/voice-session.js';
import { openFlux } from '../src/deepgram-flux.js';
import { latestUsageLimit, transcriptPath } from '../src/usage-limit.js';
import { Claw, parseClawMessage, saveImages, parseClawReaction, type ClawMessage, type ClawReaction } from '../src/claw.js';
import { ClaudeClient, answerFor, plainName, remoteControlState, describeTranscript, findClaudeBin, lastAssistantText, launchedAsChannel, matchModel } from '../src/claude-client.js';
import { reviewableRequest } from '../src/server.js';

const config: Config = {
  SIGNALWIRE_SPACE_URL: 'https://example.signalwire.com', SIGNALWIRE_PROJECT_ID: '00000000-0000-4000-8000-000000000001',
  SIGNALWIRE_API_TOKEN: 'test-token-not-real', SIGNALWIRE_SIGNING_KEY: 'test-signing-key',
  SIGNALWIRE_PHONE_NUMBER: '+12025550101', USER_PHONE_NUMBER: '+12025550102',
  OPENAI_API_KEY: 'test-not-a-key', OPENAI_REALTIME_MODEL: 'gpt-realtime', PUBLIC_WEBHOOK_URL: 'https://bridge.example.com',
  BRIDGE_TOKEN: 'a'.repeat(64), ELEVENLABS_VOICE_ID: 'test-voice', ELEVENLABS_MODEL_ID: 'eleven_flash_v2_5', PORT: 3456, ESCALATION_TIMEOUT_SECONDS: 60, APPROVAL_WAIT_SECONDS: 300, CLAUDE_BIN: 'claude',
};
function tempRouter() { const dir = mkdtempSync(join(tmpdir(), 'voice-test-')); return { dir, router: new Router(join(dir, 'state.json')) }; }

test('model names match family aliases, versions, and full model IDs', () => {
  assert.deepEqual(matchModel('opus'), { model: 'opus', displayName: 'Opus' });
  assert.deepEqual(matchModel('Opus 5.5'), { model: 'claude-opus-5-5', displayName: 'Opus 5.5' });
  assert.deepEqual(matchModel('5.5 sonnet'), { model: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' });
  assert.deepEqual(matchModel('Claude Fable 5.2'), { model: 'claude-fable-5-2', displayName: 'Fable 5.2' });
  assert.equal(matchModel('claude-haiku-5-5')?.model, 'claude-haiku-5-5');
  assert.equal(matchModel('gpt 6'), undefined);
  assert.equal(matchModel('opus sonnet'), undefined);
  assert.equal(matchModel('5.5'), undefined);
});

const userLine = (cwd: string, content: unknown, extra = {}) => JSON.stringify({ type: 'user', cwd, message: { role: 'user', content }, ...extra });
const assistantLine = (text: string, extra = {}) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });

test('usage alerts match recent top-level usage-limit errors and ignore other API errors', async () => {
  const { dir } = tempRouter();
  const file = join(dir, 'session.jsonl'), now = Date.now();
  const error = (text: string, uuid: string, extra = {}) => assistantLine(text, { isApiErrorMessage: true, uuid, timestamp: new Date(now).toISOString(), ...extra });
  try {
    writeFileSync(file, [
      error('Claude usage limit reached. Your limit will reset at 5pm.', 'limit'),
      error('You have hit your limit', 'subagent', { isSidechain: true }),
      error('API Error: 529 overloaded', 'overloaded'),
      assistantLine('usage limit reached', { uuid: 'ordinary', timestamp: new Date(now).toISOString() }),
    ].join('\n'));
    assert.equal(await latestUsageLimit(file, now), 'limit');
    assert.equal(await latestUsageLimit(file, now + 1), undefined);
    const projects = join(dir, 'projects');
    assert.equal(transcriptPath(join(projects, '-workspace', 'abc.jsonl'), 'abc', projects), join(projects, '-workspace', 'abc.jsonl'));
    assert.equal(transcriptPath(join(projects, '-workspace', 'abc.jsonl'), 'other', projects), undefined);
    assert.equal(transcriptPath(join(dir, 'abc.jsonl'), 'abc', projects), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessions come from Claude Code transcripts and final replies come from the last turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-projects-'));
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  try {
    mkdirSync(join(dir, '-workspace'));
    const file = (id: string) => join(dir, '-workspace', `${id}.jsonl`);
    writeFileSync(file(ids[0]), [
      userLine('/workspace', '<command-name>/clear</command-name>'),
      userLine('/workspace', 'Fix the   login bug\nplease'),
      assistantLine('Looking.'),
      userLine('/workspace', [{ type: 'tool_result', content: 'ok' }]),
      assistantLine('Fixed it.'),
      assistantLine('Tests pass.'),
    ].join('\n'));
    writeFileSync(file(ids[1]), [userLine('/other', [{ type: 'text', text: 'Write docs' }]),
      JSON.stringify({ type: 'custom-title', customTitle: 'Docs pass' })].join('\n'));
    writeFileSync(file(ids[2]), userLine('/sub', 'Sidechain', { isSidechain: true }));
    writeFileSync(join(dir, '-workspace', 'not-a-session.jsonl'), userLine('/x', 'x'));
    assert.deepEqual(await describeTranscript(file(ids[0])), { id: ids[0], title: 'Fix the login bug please', cwd: '/workspace' });
    assert.deepEqual(await describeTranscript(file(ids[1])), { id: ids[1], title: 'Docs pass', cwd: '/other', named: true });
    assert.equal(await describeTranscript(join(dir, '-workspace', 'not-a-session.jsonl')), undefined);
    const client = new ClaudeClient('claude', dir);
    assert.equal(await client.title(ids[1]), 'Docs pass');
    assert.equal(await client.hasTranscript(ids[1]), true);
    assert.equal(await client.hasTranscript('55555555-5555-4555-8555-555555555555'), false);
    assert.equal(await lastAssistantText(file(ids[0])), 'Tests pass.');
    assert.equal((await describeTranscript(file(ids[2]))), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Terminal chats find the claude program and answer their startup questions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-app-'));
  try {
    for (const version of ['2.1.99', '2.1.330', 'notes']) mkdirSync(join(dir, version, 'build', 'claude.app/Contents/MacOS'), { recursive: true });
    for (const version of ['2.1.99', '2.1.330']) writeFileSync(join(dir, version, 'build', 'claude.app/Contents/MacOS/claude'), '');
    const previousPath = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      assert.equal(findClaudeBin(undefined, dir), join(dir, '2.1.330', 'build', 'claude.app/Contents/MacOS/claude'));
      assert.equal(findClaudeBin(join(dir, '2.1.99', 'build', 'claude.app/Contents/MacOS/claude'), dir), join(dir, '2.1.99', 'build', 'claude.app/Contents/MacOS/claude'));
    } finally { process.env.PATH = previousPath; }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // Screens copied from a real Terminal launch of Claude Code 2.1.330.
  assert.equal(answerFor(' Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel'), 'down-enter');
  assert.equal(answerFor('  WARNING: Loading development channels\n\n  ❯ 1. I am using this for local development\n    2. Exit\n\n  Enter to confirm · Esc to cancel'), 'enter');
  assert.equal(answerFor('  WARNING: Loading development channels\n\n  ❯ 1. I am using this for local development\n    2. Exit\n\n  enter to confirm · esc to cancel'), 'enter');
  assert.equal(answerFor('  Try the new fullscreen renderer?\n\n  ❯ 1. Yes, try it\n    2. Not now\n\n  Enter to confirm · Esc to cancel'), 'down-enter');
  assert.equal(answerFor('  Claude in Chrome extension detected\n\n  ❯ No, keep browser tools off\n    Yes, use my browser\n\n  Enter to confirm · Esc to keep browser tools off'), 'enter');
  assert.equal(plainName('documents-folder-model-setup'), 'Documents folder model setup');
  assert.equal(plainName('fix_login bug'), 'Fix login bug');
  assert.equal(plainName('-'), undefined);
  assert.equal(answerFor(' Switch model?\n Your next response will be slower\n ❯ 1. Yes, switch to Sonnet 5.5\n   2. No, go back\n\n Enter to confirm · Esc to cancel'), 'enter');
  assert.equal(answerFor('  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code'), undefined);
  assert.equal(answerFor('  Something new?\n  ❯ 1. Delete everything\n  Enter to confirm'), undefined);
});

test('only secret-free requests can be approved by reaction', () => {
  assert.equal(reviewableRequest('Bash', { command: ' npm test ' }), 'npm test');
  assert.equal(reviewableRequest('Edit', { file_path: '/workspace/a.ts' }), 'Edit /workspace/a.ts');
  assert.equal(reviewableRequest('Bash', { command: 'curl -H "Authorization: Bearer x"' }), undefined);
  assert.equal(reviewableRequest('Bash', { command: 'export API_KEY=abc' }), undefined);
  assert.equal(reviewableRequest('Bash', { command: 'echo a\nrm -rf /' }), undefined);
  assert.equal(reviewableRequest('mcp__other__tool', { anything: true }), undefined);
});

test('thumbs-up and heart go to the original chat without deciding an approval', () => {
  const { dir, router } = tempRouter();
  try {
    router.touch('original', '/original');
    const alert = router.create('original', 'permission', 'Approve?', 'approval', 60).event;
    alert.clawMessageId = 'sent-message';
    router.touch('latest', '/latest');
    const frame = { type: 'reaction', reactionType: 'like', messageId: 'sent-message', from: config.USER_PHONE_NUMBER, added: true };
    assert.equal(parseClawReaction({...frame, added: false}, config.USER_PHONE_NUMBER), undefined);
    assert.equal(parseClawReaction({...frame, from: '+12025550199'}, config.USER_PHONE_NUMBER), undefined);
    assert.match(router.recordReaction(parseClawReaction(frame, config.USER_PHONE_NUMBER)!)!.text, /^Okay/);
    assert.equal(router.recordReaction(parseClawReaction(frame, config.USER_PHONE_NUMBER)!), undefined);
    assert.match(router.recordReaction(parseClawReaction({...frame, reactionType: 'love'}, config.USER_PHONE_NUMBER)!)!.text, /hearted/);
    assert.equal(router.pending('original').length, 2);
    assert.equal(router.pending('latest').length, 0);
    assert.equal(alert.decision, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ordinary iMessage follow-ups are queued with no open question and deduplicated', () => {
  const { dir, router } = tempRouter();
  try {
    router.touch('chat', '/workspace');
    const message = { text: 'Can you check the latest build?', messageId: 'follow-up-1' };
    assert.equal(router.followUp(message), undefined);
    router.select({ id: 'chat', cwd: '/workspace', title: 'Selected' });
    router.touch('another-chat', '/another-workspace');
    assert.equal(router.textReply(message), undefined);
    assert.equal(router.followUp(message)?.sessionId, 'chat');
    assert.equal(router.followUp(message), undefined);
    assert.equal(router.followUp({ text: 'yes', messageId: 'stale-approval' }), undefined);
    assert.deepEqual(router.pending('chat').map(i => i.text), [message.text]);
    assert.equal(router.reactionTarget('chat', '/workspace', message.text), 'follow-up-1');
    assert.equal(router.reactionTarget('chat', '/other', message.text), undefined);
    router.followUp({ ...message, messageId: 'same-text' });
    assert.equal(router.reactionTarget('chat', '/workspace', message.text), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function openChannel(port: number, pid: number, channel = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/internal/channel`, { headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}` } });
  const received: any[] = [];
  ws.on('message', data => received.push(JSON.parse(data.toString())));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', pid, channel }));
  await new Promise(resolve => setTimeout(resolve, 30));
  return { ws, received };
}

test('the session menu lists live chats, keeps its numbering, and texts go straight into them', async () => {
  const { dir, router } = tempRouter();
  const claude = new ClaudeClient();
  const texts: string[] = [];
  const typed: unknown[][] = [];
  claude.typeInto = async (pid, line) => { typed.push([pid, line]); return pid !== 9999; };
  claude.named = async () => false;
  claude.autoName = async pid => { typed.push([pid, '/rename']); return 'Second chat work'; };
  let receive: (message: ClawMessage) => void;
  let react: (reaction: ClawReaction) => void;
  class Messenger extends Claw {
    constructor(c: Config, incoming: typeof receive, reaction?: typeof react) {
      super(c, incoming, reaction); receive = incoming; react = reaction!;
    }
    async send(message: string) { texts.push(message); }
  }
  const bridge = createBridge(config, router, new Providers(config), claude, Messenger);
  await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
  const port = (bridge.server.address() as { port: number }).port;
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  const send = async (text: string, messageId: string) => {
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, text, messageId });
    await settle();
  };
  const sockets: WebSocket[] = [];
  try {
    await send('/usage', 'usage-early');
    assert.match(texts.at(-1)!, /don’t have your Claude usage yet/);
    await fetch(`http://127.0.0.1:${port}/internal/usage`, { method: 'POST',
      headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ fiveHour: 12.4, weekly: 42 }) });
    await send('/usage', 'usage-report');
    await send('/usage', 'usage-report');
    assert.equal(texts.filter(text => text.startsWith('Claude usage')).length, 1);
    assert.equal(texts.at(-1), 'Claude usage\n5-hour limit: 12% used\nWeekly limit: 42% used');

    router.touch('first', '/workspace', undefined, false, undefined, [5001, 77]);
    router.state.sessions.first.title = 'First chat';
    router.touch('second', '/workspace', undefined, false, undefined, [5002, 77]);
    router.state.sessions.second.title = 'Second chat';
    router.touch('closed', '/workspace', undefined, false, undefined, [5003]);
    router.touch('desktop', '/workspace', undefined, false, undefined, [5004]);
    const first = await openChannel(port, 5001), second = await openChannel(port, 5002);
    const desktop = await openChannel(port, 5004, false);
    sockets.push(first.ws, second.ws, desktop.ws);
    await send('/sessions', 'menu');
    assert.equal(texts.at(-1), '1. First chat\n2. Second chat\n\nReply with a number to switch, delete and a number to close that chat, or cancel.');
    assert.deepEqual(new Router(join(dir, 'state.json')).state.sessionMenu, ['first', 'second']);
    first.ws.close(); await settle();
    const reopened = await openChannel(port, 5001);
    sockets.push(reopened.ws);
    await send('2', 'selection');
    assert.equal(texts.at(-1), 'Switched to Second chat.');
    assert.equal(new Router(join(dir, 'state.json')).selected()?.id, 'second');

    // Live chats change settings by having the command typed into their Terminal tab.
    await send('/model opus 5.5', 'model-selection');
    await send('/model opus 5.5', 'model-selection');
    assert.deepEqual(typed, [[5002, '/model claude-opus-5-5']]);
    assert.equal(texts.at(-1), 'Model set to Opus 5.5.');
    await send('/effort extra high', 'effort-xhigh');
    assert.deepEqual(typed.at(-1), [5002, '/effort xhigh']);
    assert.equal(texts.at(-1), 'Effort set to extra high.');
    await send('/effort ultra', 'effort-ultra');
    assert.equal(texts.at(-1), 'Use /effort followed by low, medium, high, extra high, or max.');
    await send('/model gpt 6', 'model-unknown');
    assert.match(texts.at(-1)!, /couldn’t match that model name/);
    assert.equal(typed.length, 2);

    await send('2', 'ordinary-number');
    assert.deepEqual(second.received, [{ type: 'push', content: '2', meta: { message_id: 'claw_ordinary_number' } }]);
    // The pushed message starts a turn whose final answer goes back by iMessage.
    const turn = await fetch(`http://127.0.0.1:${port}/internal/turn-text`, { method: 'POST',
      headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'second', started: true, prompt: '2' }) }).then(r => r.json());
    assert.equal(router.state.mirroredReplies?.second.turnId, turn.turnId);
    // While that turn runs, the next text waits for a hook instead of starting another turn.
    const before = texts.length;
    await send('Also run the tests', 'while-busy');
    assert.equal(second.received.length, 1);
    assert.deepEqual(router.pending('second').map(i => i.text), ['Also run the tests']);
    assert.equal(texts.length, before);
    // A settings change during a turn waits until the turn ends, then is typed in.
    await send('/effort low', 'effort-while-busy');
    assert.equal(texts.at(-1), 'Effort set to low once the current turn finishes.');
    assert.equal(typed.length, 2);
    await fetch(`http://127.0.0.1:${port}/internal/turn-text`, { method: 'POST',
      headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'second', final: 'Done with 2.' }) });
    await new Promise(resolve => setTimeout(resolve, 600));
    // The settings change waits for the turn, and the chat gets a real name after its first reply.
    assert.deepEqual(typed.slice(2), [[5002, '/effort low'], [5002, '/rename']]);
    assert.equal(router.state.sessions.second.named, true);

    const event = router.create('first', 'permission:7', 'npm test', 'approval', 60).event;
    event.approvalCommand = 'npm test';
    event.clawMessageId = 'approval-guid';
    const reaction = { type: 'reaction' as const, from: config.USER_PHONE_NUMBER, messageId: 'approval-guid', reactionType: 'dislike' as const };
    react!(reaction); react!(reaction);
    await settle();
    assert.equal(event.decision, 'deny');

    // /session new opens a Terminal chat on the Mac and selects it once it connects.
    const createdIn: string[] = [];
    let created: Awaited<ReturnType<typeof openChannel>> | undefined;
    claude.openChat = async cwd => {
      createdIn.push(cwd);
      router.touch('created-chat', cwd, undefined, false, undefined, [7001]);
      created = await openChannel(port, 7001);
      sockets.push(created.ws);
      return 7001;
    };
    await send('/session new', 'new-session');
    await new Promise(resolve => setTimeout(resolve, 600));
    await send('/session new', 'new-session');
    assert.deepEqual(createdIn, ['/workspace']);
    assert.match(texts.at(-1)!, /New Claude Code chat opened and selected/);
    assert.equal(new Router(join(dir, 'state.json')).textTarget()?.id, 'created-chat');
    await send('First instruction', 'new-session-first-text');
    assert.equal(created!.received.at(-1).content, 'First instruction');

    // "delete N" after /sessions closes that Terminal chat, and later texts don't reopen it.
    const closed: number[] = [];
    claude.closeChat = async pid => { closed.push(pid); return true; };
    await send('/sessions', 'menu-before-delete');
    const menuText = texts.at(-1)!;
    assert.match(menuText, /delete and a number to close that chat/);
    const firstNumber = menuText.split('\n').find(line => line.includes('First chat'))!.split('.')[0];
    await send(`delete ${firstNumber}`, 'delete-first');
    await send(`delete ${firstNumber}`, 'delete-first');
    assert.deepEqual(closed, [5001]);
    assert.equal(texts.at(-1), 'Closed First chat.');
    assert.equal(router.state.sessions.first.terminal, false);
    assert.equal(router.state.sessions.first.ended, true);
    await send('delete 99', 'delete-missing');
    assert.match(texts.at(-1)!, /isn’t in the menu/);
    await send('cancel', 'cancel-menu');
    await send('delete 1', 'delete-without-menu');
    assert.equal(texts.at(-1), 'Text /sessions first, then delete and the chat’s number.');

    // A chat that isn't open in Terminal (like a desktop app chat) keeps the text for its next run.
    router.touch('desktop', '/workspace');
    router.select({ id: 'desktop', cwd: '/workspace', title: 'Desktop chat' });
    await send('/model opus', 'model-desktop');
    assert.match(texts.at(-1)!, /isn’t open in Terminal on the Mac/);
    await send('Hello desktop', 'desktop-text');
    assert.match(texts.at(-1)!, /isn’t open in Terminal on the Mac\. It’ll get your message the next time it runs/);
    assert.deepEqual(router.pending('desktop').map(i => i.text), ['Hello desktop']);
  } finally { sockets.forEach(ws => ws.close()); bridge.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an explicit thumbs-up waits for the matching Claw result', async () => {
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(payload: string) {
      const { id, ...reaction } = JSON.parse(payload);
      assert.deepEqual(reaction, { type: 'reaction', messageId: 'target', reactionType: 'like', remove: false });
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'reaction.result', id: 'unrelated', ok: false })));
      socket.emit('message', Buffer.from(JSON.stringify({ type: 'reaction.result', id, ok: true })));
    },
  });
  const claw = new Claw(config, () => {});
  Object.assign(claw, { socket });
  assert.equal(await claw.react('target', 'like'), true);
  assert.equal(socket.listenerCount('message'), 0);
});

test('a yes right after the call asks to confirm is never mistaken for an echo', () => {
  const asked = 'Got it, add a dark mode toggle. Send it? Just say yes.';
  assert.equal(isEchoTurn('Yes.', asked, true), false);
  assert.equal(isEchoTurn('Yeah, send it', asked, true), false);
  assert.equal(isEchoTurn('no', asked, true), false);
  // The call's own words picked up by the phone are still ignored.
  assert.equal(isEchoTurn('add a dark mode toggle', asked, true), true);
  assert.equal(isEchoTurn('Got it, add a dark mode toggle. Send it?', asked, false), true);
  assert.equal(isEchoTurn('make it blue instead', asked, false), false);
});

test('echoed notifications are rejected while short answers remain valid', () => {
  const notification = 'I built the fix for speech cutting out. Please save your ElevenLabs key.';
  assert.ok(isPlaybackEcho('I built the fix for speech cutting out!', notification));
  assert.ok(isPlaybackEcho(`Claude said: ${notification}`, notification));
  assert.equal(isPlaybackEcho('ElevenLabs key saved', notification), false);
  assert.equal(isPlaybackEcho('Yes', notification), false);
});

test('resumed caller speech cancels the pending response until the next commit', async () => {
  let count = 0;
  const turn = waitForCallerTurn(() => count++, 10);
  turn.committed();
  turn.cancel();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(count, 0);
  turn.committed();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(count, 1);
});

test('Flux receives phone audio in 80 ms frames and forwards only confirmed turns', () => {
  const frames: Buffer[] = [];
  const events: unknown[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0,
    send: (data: Buffer) => frames.push(data),
    close() { socket.emit('close'); },
  });
  const flux = openFlux('test-key', {
    ready: () => events.push('ready'),
    speaking: text => events.push({ speaking: text }),
    turn: text => events.push(text),
    failed: interrupted => events.push({ interrupted }),
  }, (url, options) => {
    assert.equal(url.pathname, '/v2/listen');
    assert.equal(url.searchParams.get('encoding'), 'mulaw');
    assert.equal(url.searchParams.get('sample_rate'), '8000');
    assert.equal(url.searchParams.get('keyterm'), 'Fo shizzle my nizzle');
    assert.equal(options.headers?.Authorization, 'Token test-key');
    return socket as unknown as WebSocket;
  });
  const message = (type: string, extra: object = {}) => socket.emit('message', Buffer.from(JSON.stringify({ type, ...extra })));
  const turn = (event: string, transcript: string, turn_index = 0) => message('TurnInfo', { event, transcript, turn_index });
  try {
    message('Connected');
    const packet = Buffer.alloc(160, 0x70).toString('base64');
    for (let i = 0; i < 4; i++) flux.append(packet, true);
    for (let i = 0; i < 4; i++) flux.append(packet, false);
    assert.deepEqual(frames, [Buffer.alloc(640, 0xff), Buffer.alloc(640, 0x70)]);
    turn('StartOfTurn', 'First');
    turn('EagerEndOfTurn', 'First part');
    turn('TurnResumed', 'First part');
    assert.deepEqual(events, ['ready', { speaking: 'First' }, { speaking: 'First part' }]);
    turn('EndOfTurn', 'First part and second part');
    turn('EndOfTurn', 'Duplicate');
    turn('StartOfTurn', '', 1);
    socket.emit('close');
    socket.emit('error', new Error('closed'));
    assert.deepEqual(events, ['ready', { speaking: 'First' }, { speaking: 'First part' }, 'First part and second part', { interrupted: true }]);
  } finally { flux.close(); }
});

test('a caller correction clears playback and keeps speech after "wait" in the same reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  class Socket extends EventEmitter {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    sent: any[] = [];
    send(payload: string | Buffer) { this.sent.push(Buffer.isBuffer(payload) ? payload : JSON.parse(payload)); }
    receive(event: unknown) { this.emit('message', Buffer.from(JSON.stringify(event))); }
    close() { this.emit('close', 1000); }
  }
  const phone = new Socket(), ai = new Socket(), flux = new Socket();
  const button = async () => {};
  const settingsCalls: unknown[] = [];
  bridgeVoice(phone as unknown as WebSocket, { ...config, DEEPGRAM_API_KEY: 'test-key' },
    { callSid: 'call', sessionId: 'chat' }, {
      status: button, submit: button, queue: button, hangup: button,
      changeSettings: async settings => { settingsCalls.push(settings); return { applied: true }; },
      usage: async () => ({ fiveHourPercentLeft: 66, weeklyPercentLeft: 50 }),
      newSession: async () => ({ created: true, id: '11111111-1111-4111-8111-111111111111', title: 'New chat' }),
    },
    url => (url.hostname === 'api.deepgram.com' ? flux : ai) as unknown as WebSocket);
  try {
    phone.receive({ event: 'start', start: { callSid: 'call', streamSid: 'stream', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } } });
    flux.receive({ type: 'Connected' });
    ai.receive({ type: 'session.updated' });
    ai.receive({ type: 'response.created', response: { id: 'greeting' } });
    ai.receive({ type: 'response.output_audio.delta', delta: 'old-audio' });
    phone.receive({ event: 'media', media: { payload: Buffer.alloc(640, 0x70).toString('base64') } });
    assert.deepEqual(flux.sent[0], Buffer.alloc(640, 0x70));
    const turn = (event: string, transcript: string, turn_index = 0) => flux.receive({ type: 'TurnInfo', event, transcript, turn_index });
    turn('StartOfTurn', 'Wait');
    assert.deepEqual(phone.sent.at(-1), { event: 'clear', streamSid: 'stream' });
    assert.equal(ai.sent.at(-1).response_id, 'greeting');
    ai.receive({ type: 'response.output_audio.delta', delta: 'stale-audio' });
    assert.equal(phone.sent.at(-1).event, 'clear');
    turn('EndOfTurn', 'Wait.');
    assert.equal(ai.sent.filter(event => event.type === 'response.create').length, 1);
    ai.receive({ type: 'response.done', response: { status: 'cancelled', output: [{ type: 'message', id: 'stale-message' }] } });
    assert.equal(ai.sent.at(-1).type, 'conversation.item.delete');
    t.mock.timers.tick(500);
    turn('StartOfTurn', 'Make', 1);
    t.mock.timers.tick(400);
    assert.equal(ai.sent.filter(event => event.type === 'response.create').length, 1);
    turn('EndOfTurn', 'Make that cobalt.', 1);
    t.mock.timers.tick(850);
    assert.deepEqual(ai.sent.slice(-2).map(event => event.type), ['conversation.item.create', 'response.create']);
    assert.equal(ai.sent.at(-2).item.content[0].text, 'Wait. Make that cobalt.');
    ai.receive({ type: 'response.function_call_arguments.done', name: 'change_settings', call_id: 'change',
      arguments: JSON.stringify({ model: 'opus 5.5', effort: 'high' }) });
    ai.receive({ type: 'response.function_call_arguments.done', name: 'get_usage', call_id: 'usage', arguments: '{}' });
    await Promise.resolve();
    assert.deepEqual(settingsCalls, [{ model: 'opus 5.5', effort: 'high' }]);
    assert.deepEqual(JSON.parse(ai.sent.at(-1).item.output), { fiveHourPercentLeft: 66, weeklyPercentLeft: 50 });
    ai.receive({ type: 'response.function_call_arguments.done', name: 'new_session', call_id: 'new', arguments: '{}' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(JSON.parse(ai.sent.find(event => event.item?.call_id === 'new').item.output), { created: true, id: '11111111-1111-4111-8111-111111111111', title: 'New chat' });
  } finally { phone.receive({ event: 'stop' }); }
});

test('Claw replies require the allowed sender and exact pending request, and suppress dialing', () => {
  const { dir, router } = tempRouter();
  try {
    router.touch('chat', '/workspace');
    const old = router.create('chat', 'old', 'Old request', 'approval', 60).event;
    const current = router.create('chat', 'new', 'New request', 'approval', 60).event;
    current.textDecision = true;
    const base = {type: 'message', from: config.USER_PHONE_NUMBER, service: 'iMessage', messageId: 'reply1'};
    const reply = {...base, text: `${current.id.slice(0, 8)} YES`};
    assert.equal(parseClawMessage({...reply, fromMe: true}, config.USER_PHONE_NUMBER), undefined);
    assert.equal(parseClawMessage({...reply, from: '+12025550199'}, config.USER_PHONE_NUMBER), undefined);
    assert.equal(router.textReply({...reply, text: 'YES'}), undefined);
    assert.equal(router.textReply({...reply, text: `${old.id.slice(0, 8)} YES`}), undefined);
    current.clawMessageId = 'current-alert';
    assert.equal(router.textReply(parseClawMessage({...reply, text: 'YES'}, config.USER_PHONE_NUMBER)!)?.decision, 'allow');
    assert.equal(router.textReply({...reply, text: 'No', messageId: 'after-answer'}), undefined);
    assert.equal(router.textReply(reply), undefined);
    assert.equal(router.due(Date.now() + 100000).length, 0);
    const late = router.create('chat', 'late', 'Late request', 'approval', 60, Date.now()-61000).event;
    late.textDecision = true;
    late.callAttempted = true; // A legacy approval may already have placed a call.
    const resolved = router.textReply({...reply,messageId:'reply2',text:`${late.id.slice(0, 8)} NO`});
    assert.equal(resolved?.decision, null);
    assert.equal(resolved?.acknowledged, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ElevenLabs speech requests phone-ready audio and forwards it unchanged', async () => {
  const frames: string[] = [];
  await streamSpeech({ ...config, ELEVENLABS_API_KEY: 'fake-key' }, 'Hello', new AbortController().signal, frame => frames.push(frame), async (url, options) => {
    assert.equal(url, 'https://api.elevenlabs.io/v1/text-to-speech/test-voice/stream?output_format=ulaw_8000');
    assert.equal(new Headers(options?.headers).get('xi-api-key'), 'fake-key');
    assert.equal(JSON.parse(String(options?.body)).text, 'Hello');
    return new Response(Uint8Array.from([1, 2, 3]));
  });
  assert.deepEqual(frames, ['AQID']);
});

test('compiled configuration resolves the project root', () => {
  assert.ok(readFileSync(join(projectRoot, '.env.example'), 'utf8').includes('SIGNALWIRE_PROJECT_ID='));
});

test('MCP server advertises voice and status tools', async () => {
  const client = new Client({ name: 'bridge-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(projectRoot, 'dist/src/mcp-server.js')], stderr: 'pipe' });
  try {
    await client.connect(transport);
    const result = await client.listTools();
    assert.deepEqual(result.tools.map(t => t.name).sort(), ['ask_user_via_phone', 'check_voice_instructions', 'send_project_status_text', 'thumbs_up_imessage']);
    // It declares itself as a channel that can also answer permission prompts.
    assert.deepEqual(client.getServerCapabilities()?.experimental, { 'claude/channel': {}, 'claude/channel/permission': {} });
    assert.match(client.getInstructions() ?? '', /<channel source="voice_bridge">/);
  } finally { await client.close(); }
});

test('acknowledgment, resume, expiry, deduplication and restart retain correct call state', () => {
  const { dir, router: r } = tempRouter();
  try {
    r.touch('one', '/one'); r.touch('two', '/two');
    const a = r.create('one', 'turn1', 'Continue?', 'question', 90, Date.now() - 100000, true).event;
    assert.equal(r.create('one', 'turn1', 'duplicate', 'question', 90).fresh, false);
    assert.equal(r.due().length, 1);
    r.ack(a.id); assert.equal(r.due().length, 0); assert.equal(a.reply, null); assert.equal(a.decision, null);
    const b = r.create('one', 'turn2', 'Next?', 'question', 90, Date.now() - 100000, true).event;
    const c = r.create('two', 'turn3', 'Other?', 'question', 90, Date.now() - 100000, true).event;
    r.cancel('one'); assert.deepEqual(r.due().map(e => e.id), [c.id]);
    assert.throws(() => r.reply(b.id, 'yes'), /expired/);
    assert.ok(r.claim(c.id)); assert.equal(r.claim(c.id), null);
    const restarted = new Router(join(dir, 'state.json'));
    assert.equal(restarted.due().length, 0);
    assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600);
    r.queue('one', 'hello', 'instruction'); r.queue('one', 'duplicate', 'instruction');
    assert.equal(r.pending('one').length, 1); assert.equal(r.pending('two').length, 0);
    r.delivered('two', ['instruction']); assert.equal(r.pending('one').length, 1);
    r.delivered('one', ['instruction']); assert.equal(r.pending('one').length, 0);
    writeFileSync(join(dir, 'state.json'), '{broken');
    assert.throws(() => new Router(join(dir, 'state.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function signed(path: string, body: Record<string, string>) {
  const value = config.PUBLIC_WEBHOOK_URL + path + Object.keys(body).sort().map(key => key + body[key]).join('');
  return createHmac('sha1', config.SIGNALWIRE_SIGNING_KEY).update(value).digest('base64');
}
test('SignalWire signature binds URL, query and body', () => {
  const body = { From: config.USER_PHONE_NUMBER, To: config.SIGNALWIRE_PHONE_NUMBER };
  assert.ok(validSignature(config, signed('/voice/inbound', body), '/voice/inbound', body));
  assert.equal(validSignature(config, signed('/voice/inbound', body), '/voice/inbound?changed=1', body), false);
  assert.equal(validSignature(config, signed('/voice/inbound', body), '/voice/inbound', { ...body, From: '+12025550199' }), false);
});

test('HTTP auth, preview-safe ACK, PIN-free media, and cancellation during dial', async () => {
  const { dir, router } = tempRouter();
  const calls: string[] = [], hangs: string[] = [];
  let finishDial: ((value: { sid: string }) => void) | undefined;
  const providers = new Providers(config);
  providers.dial = async e => { calls.push(e.id); return new Promise(resolve => { finishDial = resolve; }); };
  providers.hangup = async sid => { hangs.push(sid); };
  const bridge = createBridge(config, router, providers);
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  const address = bridge.server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, data: unknown, auth = true) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${config.BRIDGE_TOKEN}` } : {}) }, body: JSON.stringify(data) });
  const voice = (path: string, body: Record<string, string>, signature = signed(path, body)) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-SignalWire-Signature': signature }, body: new URLSearchParams(body) });
  try {
    assert.equal((await fetch(base + '/internal/status')).status, 401);
    assert.equal((await post('/internal/activity', {}, true)).status, 400);
    assert.equal((await post('/internal/activity', { sessionId: 'one', cwd: '/workspace' })).status, 200);
    const routineResponse = await post('/internal/events', { sessionId: 'one', key: 'routine', question: 'Ready?', kind: 'question' });
    const routine = router.state.events[(await routineResponse.json()).id];
    routine.dueAt = Date.now() - 1;
    await bridge.tick();
    assert.deepEqual(calls, []);
    delete routine.emergencyCall; // Events saved before emergency-only calling had no marker.
    await bridge.tick();
    assert.deepEqual(calls, []);
    const urgentResponse = await post('/internal/events', { sessionId: 'one', key: 'urgent', question: 'Emergency test', kind: 'question', urgency: 'urgent' });
    const event = router.state.events[(await urgentResponse.json()).id];
    event.dueAt = Date.now() - 1;
    assert.equal((await fetch(`${base}/ack/${event.id}?token=wrong`)).status, 403);
    assert.equal((await fetch(`${base}/ack/${event.id}?token=${event.ackToken}`)).status, 200);
    assert.equal(event.acknowledged, false);
    const tick = bridge.tick();
    assert.equal(calls.length, 1);
    assert.equal((await post(`/ack/${event.id}`, { token: event.ackToken }, false)).status, 200);
    finishDial!({ sid: 'call-test' }); await tick;
    assert.deepEqual(hangs, ['call-test']);
    await bridge.tick(); assert.equal(calls.length, 1);
    const body = { AccountSid: config.SIGNALWIRE_PROJECT_ID, CallSid: 'incoming-call', From: config.USER_PHONE_NUMBER, To: config.SIGNALWIRE_PHONE_NUMBER };
    assert.equal((await fetch(base + '/voice/inbound', { method: 'POST' })).status, 403);
    assert.equal((await voice('/voice/inbound', body, 'bad')).status, 403);
    assert.match(await (await voice('/voice/inbound', { ...body, From: '+12025550199' })).text(), /<Reject/);
    const response = await (await voice('/voice/inbound', body)).text();
    const mediaPath = response.match(/url="wss:\/\/bridge\.example\.com(\/media-stream\/[a-f0-9]{64})"/)?.[1];
    assert.ok(mediaPath);
    assert.doesNotMatch(response, /<Gather|PIN/);
    assert.match(response, /statusCallback="https:\/\/bridge\.example\.com\/voice\/stream-status"/);
    const status = { StreamEvent: 'stream-error', StreamError: 'connection_refused' };
    assert.equal((await voice('/voice/stream-status', status, 'bad')).status, 403);
    assert.equal((await voice('/voice/stream-status', status)).status, 204);
    assert.match(await (await voice('/voice/inbound', body)).text(), /<Reject/);
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/media-stream');
    const [error] = await once(socket, 'error'); assert.match(String(error), /401/);
    const media = new WebSocket(base.replace('http:', 'ws:') + mediaPath);
    await once(media, 'open');
    const replay = new WebSocket(base.replace('http:', 'ws:') + mediaPath);
    const [replayError] = await once(replay, 'error'); assert.match(String(replayError), /401/);
    media.close(); await once(media, 'close');
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8').includes('test-not-a-key'), false);
  } finally { bridge.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('hooks deliver queued instructions and give the chat its session identity', async () => {
  const { dir, router } = tempRouter();
  const providers = new Providers(config);
  const claude = new ClaudeClient();
  const bridge = createBridge(config, router, providers, claude);
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  const previousPort = process.env.PORT, previousToken = process.env.BRIDGE_TOKEN;
  process.env.PORT = String((bridge.server.address() as { port: number }).port);
  process.env.BRIDGE_TOKEN = config.BRIDGE_TOKEN;
  try {
    const identity = { session_id: 'hook-session', cwd: '/workspace', turn_id: 'turn1' };
    const started = await handleHook({ ...identity, hook_event_name: 'SessionStart' });
    assert.match(started.hookSpecificOutput?.additionalContext ?? '', /session_id is "hook-session" and its workspace_path is "\/workspace"/);
    router.queue('hook-session', 'Use the blue version', 'msg1');
    const continuation = await handleHook({ ...identity, hook_event_name: 'Stop', last_assistant_message: 'Done' });
    assert.equal(continuation.decision, 'block');
    assert.equal(Object.keys(router.state.events).length, 0);
    const question = router.create('hook-session', 'waiting-question', 'Ready?', 'question', 60).event;
    await handleHook({ ...identity, hook_event_name: 'PreToolUse' });
    await handleHook({ ...identity, hook_event_name: 'PostToolUse' });
    assert.equal(question.cancelled, false);
    await handleHook({ ...identity, hook_event_name: 'UserPromptSubmit' });
    await handleHook({ ...identity, hook_event_name: 'Interrupt' });
    assert.equal(question.cancelled, false);
    await handleHook({ ...identity, hook_event_name: 'SessionEnd' });
    assert.equal(question.cancelled, true);
    await handleHook({ ...identity, hook_event_name: 'SessionStart' });
    assert.match(continuation.reason!, /blue version/);
    assert.equal(router.pending('hook-session').length, 0);
    const approvalInput = { ...identity, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'example-command' } };
    assert.deepEqual(await handleHook(approvalInput), {});
    await bridge.tick();
    assert.equal(Object.values(router.state.events).some(event => event.kind === 'approval'), false);
  } finally {
    if (previousPort === undefined) delete process.env.PORT; else process.env.PORT = previousPort;
    if (previousToken === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = previousToken;
    bridge.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('an iMessage final reply survives restart and goes only to its matching turn', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { dir, router } = tempRouter();
  const actions: unknown[] = [];
  let clawReady = true;
  let receive: (message: ClawMessage) => void;
  class Messenger extends Claw {
    constructor(c: Config, incoming: (message: ClawMessage) => void) { super(c, incoming); receive = incoming; }
    get connected() { return clawReady; }
    typing(active: boolean) { actions.push(['typing', active]); }
    async send(text: string) { actions.push(['text', text]); }
    async react(id: string, type: string) { actions.push(['reaction', id, type]); return true; }
  }
  const claude = new ClaudeClient();
  claude.hasTranscript = async () => true;
  const reopened: string[] = [];
  claude.openChat = async (_cwd, id) => { reopened.push(id ?? 'new'); return undefined; };
  let bridge = createBridge(config, router, new Providers(config), claude, Messenger);
  await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
  // The chat runs in Terminal: its channel reports the same process the hooks see above them.
  router.touch('chat', '/workspace', undefined, false, undefined, [process.ppid]);
  const live = await openChannel((bridge.server.address() as { port: number }).port, process.ppid);
  let current = router;
  const turn = () => current.state.mirroredReplies?.chat?.turnId ?? 'none';
  const oldPort = process.env.PORT, oldToken = process.env.BRIDGE_TOKEN;
  process.env.PORT = String((bridge.server.address() as { port: number }).port);
  process.env.BRIDGE_TOKEN = config.BRIDGE_TOKEN;
  const hook = (turn_id: string, last_assistant_message: string) => handleHook({
    session_id: 'chat', cwd: '/workspace', hook_event_name: 'Stop', turn_id, last_assistant_message,
  });
  try {
    router.select({ id: 'another-chat', cwd: '/workspace', title: 'Another chat' });
    const start = (turn_id: string) => handleHook({
      session_id: 'chat', cwd: '/workspace', hook_event_name: 'UserPromptSubmit', turn_id,
    });
    await start('desktop-short');
    t.mock.timers.tick(119_999);
    await hook('desktop-short', 'Finished the work.');
    await start('desktop-two-minutes');
    t.mock.timers.tick(120_000);
    await hook('desktop-two-minutes', 'Finished the work.');
    await hook('desktop-unknown', 'Finished the work.');
    assert.deepEqual(actions, []);
    await start('desktop-done');
    t.mock.timers.tick(120_001);
    await hook('desktop-two-minutes', 'Finished the work.');
    await hook('desktop-done', 'Finished the work.');
    await hook('desktop-done', 'Finished the work.');
    assert.deepEqual(actions.splice(0), [['text', 'Done']]);
    assert.deepEqual(router.state.events, {});
    const saved = new Router(join(dir, 'state.json'));
    assert.equal(saved.textTarget()?.id, 'chat');
    assert.equal(saved.selected()?.id, 'another-chat');
    saved.select({ id: 'another-chat', cwd: '/workspace', title: 'Another chat' });
    assert.equal(saved.textTarget()?.id, 'another-chat');
    router.save();
    const call = router.queue('chat', 'Task from a call', 'call:instruction');
    Object.assign(call, { remote: true, uncertain: true });
    await handleHook({ session_id: 'chat', cwd: '/workspace', hook_event_name: 'UserPromptSubmit',
      turn_id: 'voice-turn', prompt: call.text });
    t.mock.timers.tick(120_001);
    await hook('voice-turn', 'Finished the work from the call.');
    assert.deepEqual(actions, []);
    await handleHook({ session_id: 'chat', cwd: '/workspace', hook_event_name: 'SessionEnd' });
    // A stray SessionEnd while the chat's window is still running must not open a second copy of it.
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'first', text: 'What is the status?' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(router.textTarget()?.ended, false);
    assert.deepEqual(reopened, []);
    assert.equal(live.received.at(-1)?.content, 'What is the status?');
    await hook('desktop-turn', 'Private desktop reply');
    assert.deepEqual(actions, [['typing', true]]);
    await hook(turn(), 'The build passed.');
    await hook(turn(), 'The build passed.');
    assert.deepEqual(actions, [['typing', true], ['typing', false], ['text', 'The build passed.']]);
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'second', text: 'Is it deployed?' });
    await new Promise(resolve => setImmediate(resolve));
    await hook(turn(), 'No.');
    assert.deepEqual(actions.slice(-3), [['typing', true], ['typing', false], ['reaction', 'second', 'dislike']]);
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'push', text: 'Push this to GitHub.' });
    await new Promise(resolve => setImmediate(resolve));
    const modelHook = (turn_id: string) => handleHook({
      session_id: 'chat', cwd: '/workspace', hook_event_name: 'PreToolUse', turn_id,
    });
    assert.deepEqual(await modelHook('other-turn'), {});
    assert.match((await modelHook(turn())).hookSpecificOutput?.additionalContext ?? '', /verified routine success/);
    assert.deepEqual(await modelHook(turn()), {});
    await hook(turn(), '👍');
    assert.deepEqual(actions.slice(-3), [['typing', true], ['typing', false], ['reaction', 'push', 'like']]);
    const reminder = 'Keep .env out of Git';
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'third', text: reminder });
    const response = await fetch(`http://127.0.0.1:${process.env.PORT}/internal/react`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'chat', cwd: '/workspace', message: reminder, keepReply: true }),
    });
    assert.deepEqual(await response.json(), { sent: true });
    assert.deepEqual(actions.slice(-2), [['typing', true], ['reaction', 'third', 'like']]);
    assert.equal(router.state.mirroredReplies?.chat.reaction, 'acknowledgment');
    bridge.close();
    clawReady = false;
    const restored = new Router(join(dir, 'state.json'));
    current = restored;
    bridge = createBridge(config, restored, new Providers(config), claude, Messenger);
    await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
    process.env.PORT = String((bridge.server.address() as { port: number }).port);
    await hook(turn(), 'I verified .env stays local.');
    assert.equal(restored.state.mirroredReplies?.chat.finalText, 'I verified .env stays local.');
    clawReady = true;
    await bridge.tick();
    assert.deepEqual(actions.slice(-2), [['typing', false], ['text', 'I verified .env stays local.']]);
    assert.equal(restored.state.mirroredReplies?.chat, undefined);
  } finally {
    if (oldPort === undefined) delete process.env.PORT; else process.env.PORT = oldPort;
    if (oldToken === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = oldToken;
    live.ws.close(); bridge.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('an answer texted back still gets its reply after a late answer or a restart', async () => {
  const { dir, router } = tempRouter();
  const texts: string[] = [];
  let receive: (message: ClawMessage) => void;
  class Messenger extends Claw {
    constructor(c: Config, incoming: (message: ClawMessage) => void) { super(c, incoming); receive = incoming; }
    get connected() { return true; }
    typing() {}
    async send(text: string) { texts.push(text); return { messageId: `sent-${texts.length}` }; }
  }
  const oldPort = process.env.PORT, oldToken = process.env.BRIDGE_TOKEN;
  let bridge: ReturnType<typeof createBridge>;
  const start = async (state: Router) => {
    bridge = createBridge({ ...config, CLAW_API_KEY: 'test-key' }, state, new Providers(config), new ClaudeClient(), Messenger);
    await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
    process.env.PORT = String((bridge.server.address() as { port: number }).port);
    process.env.BRIDGE_TOKEN = config.BRIDGE_TOKEN;
  };
  // Real hooks send no turn ID.
  const hook = (hook_event_name: string, last_assistant_message?: string) => handleHook({
    session_id: 'chat', cwd: '/workspace', hook_event_name, last_assistant_message,
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  const ask = async (key: string) => {
    await localRequest('/events', { sessionId: 'chat', key, question: 'Ready?', kind: 'question' });
    await settle();
  };
  await start(router);
  try {
    // Answered after the turn that asked had ended: the next turn's final reply is texted.
    await hook('UserPromptSubmit');
    await ask('late');
    await hook('Stop', 'I asked you a question.');
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'answer', text: 'I did it' });
    await settle();
    await hook('UserPromptSubmit');
    await hook('Stop', 'It works now.');
    await settle();
    assert.equal(texts.at(-1), 'It works now.');
    // The bridge restarts while a turn is working on an answer.
    await hook('UserPromptSubmit');
    await ask('restart');
    receive!({ type: 'message', from: config.USER_PHONE_NUMBER, messageId: 'again', text: 'Go ahead' });
    await settle();
    bridge!.close();
    await start(new Router(join(dir, 'state.json')));
    await hook('PreToolUse');
    await hook('Stop', 'Done after the restart.');
    await settle();
    assert.equal(texts.at(-1), 'Done after the restart.');
  } finally {
    if (oldPort === undefined) delete process.env.PORT; else process.env.PORT = oldPort;
    if (oldToken === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = oldToken;
    bridge!.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('live permission prompts are relayed to iMessage and a reaction answers them', async () => {
  const { dir, router } = tempRouter();
  const texts: string[] = [];
  let react: (reaction: ClawReaction) => void;
  let sent = 0;
  class Messenger extends Claw {
    constructor(c: Config, incoming: (message: ClawMessage) => void, reaction?: typeof react) { super(c, incoming, reaction); react = reaction!; }
    async send(message: string) { texts.push(message); return { messageId: `alert-${++sent}` }; }
  }
  const bridge = createBridge({ ...config, CLAW_API_KEY: 'test-key' }, router, new Providers(config), new ClaudeClient(), Messenger);
  await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
  const port = (bridge.server.address() as { port: number }).port;
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  const sockets: WebSocket[] = [];
  try {
    router.touch('chat', '/workspace', undefined, false, undefined, [6001]);
    const live = await openChannel(port, 6001);
    sockets.push(live.ws);
    const ask = (request_id: string, tool_name: string, input_preview: string) =>
      live.ws.send(JSON.stringify({ type: 'permission_request', request_id, tool_name, description: 'Run shell command', input_preview }));

    ask('abcde', 'Bash', JSON.stringify({ command: 'npm test' }));
    await settle();
    assert.equal(texts.at(-1), 'Quick approval check\nnpm test\n\nReact 👍 to approve once or 👎 to deny.');
    const event = Object.values(router.state.events)[0];
    assert.equal(event.dueAt - event.createdAt, 300_000);
    react!({ type: 'reaction', from: config.USER_PHONE_NUMBER, messageId: 'alert-1', reactionType: 'like' });
    await settle();
    assert.deepEqual(live.received, [{ type: 'verdict', request_id: 'abcde', behavior: 'allow' }]);

    // A preview cut short still yields the file path.
    ask('fghij', 'Write', '{"file_path": "/workspace/a.ts", "content": "export const a = 1;\\nexport con');
    await settle();
    assert.match(texts.at(-1)!, /Write \/workspace\/a\.ts/);
    react!({ type: 'reaction', from: config.USER_PHONE_NUMBER, messageId: 'alert-2', reactionType: 'dislike' });
    await settle();
    assert.deepEqual(live.received.at(-1), { type: 'verdict', request_id: 'fghij', behavior: 'deny' });

    ask('kmnop', 'Bash', JSON.stringify({ command: 'export TOKEN=abc' }));
    await settle();
    assert.equal(texts.at(-1), 'Quick approval check\nClaude Code wants to use Bash.\n\nReview it in Claude Code.');
    react!({ type: 'reaction', from: config.USER_PHONE_NUMBER, messageId: 'alert-3', reactionType: 'like' });
    await settle();
    assert.deepEqual(live.received.slice(2), []);
    await bridge.tick();
    assert.equal(Object.values(router.state.events).some(e => e.callAttempted), false);

    // 👍 on a question Claude is waiting on answers it "Yes".
    const asked = await fetch(`http://127.0.0.1:${port}/internal/events`, { method: 'POST',
      headers: { Authorization: `Bearer ${config.BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'chat', key: 'delete-check', question: 'Delete the test file?', kind: 'question' }) }).then(r => r.json());
    await settle();
    assert.match(texts.at(-1)!, /Delete the test file\?\n\nText me back, or react 👍 for yes or 👎 for no\./);
    react!({ type: 'reaction', from: config.USER_PHONE_NUMBER, messageId: 'alert-4', reactionType: 'like' });
    react!({ type: 'reaction', from: config.USER_PHONE_NUMBER, messageId: 'alert-4', reactionType: 'dislike' });
    assert.equal(router.state.events[asked.id].reply, 'Yes');
    assert.deepEqual(router.pending('chat'), []);

    // Requests from processes that aren't live channels, or with malformed IDs, are ignored.
    const plain = await openChannel(port, 6002, false);
    sockets.push(plain.ws);
    router.touch('plain', '/workspace', undefined, false, undefined, [6002]);
    plain.ws.send(JSON.stringify({ type: 'permission_request', request_id: 'qrstu', tool_name: 'Bash', description: '', input_preview: '{}' }));
    ask('BAD', 'Bash', '{}');
    await settle();
    assert.equal(texts.length, 4);
    const stranger = new WebSocket(`ws://127.0.0.1:${port}/internal/channel`, { headers: { Authorization: 'Bearer wrong' } });
    await once(stranger, 'error');
  } finally {
    sockets.forEach(ws => ws.close());
    bridge.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop app chats text Done after long turns without taking over iMessage routing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { dir, router } = tempRouter();
  const texts: string[] = [];
  class Messenger extends Claw {
    get connected() { return true; }
    async send(message: string) { texts.push(message); }
  }
  const bridge = createBridge(config, router, new Providers(config), new ClaudeClient(), Messenger);
  await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
  const previousPort = process.env.PORT, previousToken = process.env.BRIDGE_TOKEN;
  process.env.PORT = String((bridge.server.address() as { port: number }).port);
  process.env.BRIDGE_TOKEN = config.BRIDGE_TOKEN;
  try {
    router.touch('imessage-chat', '/workspace', undefined, false, undefined, [9100]);
    router.state.sessions['imessage-chat'].terminal = true;
    router.select({ id: 'imessage-chat', cwd: '/workspace', title: 'iMessage chat' });
    // No turn_id: Claude Code's own hook payloads, as the desktop app sends them.
    const desktop = { session_id: 'desktop-chat', cwd: '/workspace' };
    await handleHook({ ...desktop, hook_event_name: 'UserPromptSubmit', prompt: 'Refactor the parser' });
    t.mock.timers.tick(130_000);
    await handleHook({ ...desktop, hook_event_name: 'Stop', last_assistant_message: 'Refactored.' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(texts, ['Done']);
    assert.equal(router.textTarget()?.id, 'imessage-chat');
    // A turn that ends without any text (a tool call last, or no transcript) still gets its Done.
    await handleHook({ ...desktop, hook_event_name: 'UserPromptSubmit', prompt: 'Run the build' });
    t.mock.timers.tick(130_000);
    await handleHook({ ...desktop, hook_event_name: 'Stop', last_assistant_message: '' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(texts.splice(1), ['Done']);
    await handleHook({ ...desktop, hook_event_name: 'UserPromptSubmit', prompt: 'Quick question' });
    t.mock.timers.tick(30_000);
    await handleHook({ ...desktop, hook_event_name: 'Stop', last_assistant_message: 'Answer.' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(texts, ['Done']);
  } finally {
    if (previousPort === undefined) delete process.env.PORT; else process.env.PORT = previousPort;
    if (previousToken === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = previousToken;
    bridge.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('the watchdog keeps Terminal chats open until they are deleted', async t => {
  // Screens recorded on the Mac mini: a takeover, a delete from the Air, and a healthy chat.
  const takeover = '⏺ Remote Control disconnected — another connection took over this \n  session (usually another device or Claude Code session) — this device \n  is standing down (code 4090)\n❯ \n  ⏵⏵ auto mode on\n  Remote Control disconnected · another connection took over this session (us…\n                                                                    /rc failed';
  const deleted = '  /remote-control is active · Continue here\n⏺ Remote Control disconnected — the server no longer reports this \n  session — it may have been deleted from another device or app (code \n  4090)\n❯ \n  Remote Control disconnected · the server no longer reports this session — i…\n                                                                    /rc failed';
  const healthy = '  /remote-control is active · Continue here, on your phone\n❯ \n  ⏵⏵ auto mode on                                                     /rc active';
  assert.equal(remoteControlState(takeover), 'failed');
  assert.equal(remoteControlState(deleted), 'deleted');
  assert.equal(remoteControlState(healthy), 'active');
  assert.equal(remoteControlState(`${takeover}\n  /remote-control is active · Continue here`), 'active');
  // A healthy chat that quotes those notices (in a reply, a diff, or a log) is never restarted or closed.
  // The input box sits between the chat and the footer.
  const box = '\n────────\n❯ \n────────\n  ⏵⏵ auto mode on · esc to interrupt';
  assert.equal(remoteControlState(`${deleted}${box}                    /rc`), 'active');
  assert.equal(remoteControlState(`  grep: deleted from another device, /rc failed${box}`), undefined);
  assert.equal(remoteControlState(`⏺ The test says "deleted from another device".${box}      /rc failed`), 'failed');
  // Only a chat's own process counts. Terminal's process is among every chat's parents and outlives them.
  assert.equal(new ClaudeClient().isChat(process.pid), false);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { dir, router } = tempRouter();
  const claude = new ClaudeClient();
  const screens: Record<number, string> = { 8101: takeover, 8102: deleted, 8104: healthy };
  const stopped: number[] = [], opened: string[] = [];
  claude.isChat = pid => pid in screens;
  claude.screenOf = async pid => screens[pid] ?? '';
  claude.hasTranscript = async () => true;
  claude.stopChat = async pid => { stopped.push(pid); return true; };
  claude.openChat = async (_cwd, id) => { opened.push(id ?? 'new'); return 9000; };
  claude.ttyOf = () => undefined;
  const texts: string[] = [];
  class Messenger extends Claw { get connected() { return true; } async send(message: string) { texts.push(message); } }
  const bridge = createBridge(config, router, new Providers(config), claude, Messenger);
  await once(bridge.server.listen(0, '127.0.0.1'), 'listening');
  const port = (bridge.server.address() as { port: number }).port;
  const sockets: WebSocket[] = [];
  try {
    const chats = { takeover: 8101, deleted: 8102, crashed: 8103, healthy: 8104 };
    for (const [id, pid] of Object.entries(chats)) {
      // 8999 stands for Terminal: still running, and recorded as a parent of every chat, the crashed one last.
      router.touch(id, '/workspace', undefined, false, undefined, [pid, 8999]);
      router.state.sessions[id].updatedAt += pid === 8103 ? 1 : 0;
      if (pid !== 8103) sockets.push((await openChannel(port, pid)).ws);
    }
    router.touch('removed', '/workspace', undefined, false, undefined, [8105]);
    Object.assign(router.state.sessions.removed, { terminal: false, keepAlive: false });
    router.touch('desktop', '/workspace', undefined, false, undefined, [8106]);
    // The crashed chat was connected earlier, so it is kept alive too.
    Object.assign(router.state.sessions.crashed, { terminal: true, keepAlive: true });
    t.mock.timers.tick(31_000);
    await bridge.tick();
    await new Promise(resolve => setTimeout(resolve, 100));
    // Takeover: restarted. Deleted in the app: closed for good. Crashed: reopened. Healthy, deleted here, desktop: left alone.
    assert.deepEqual(stopped.sort(), [8101, 8102]);
    assert.deepEqual(opened.sort(), ['crashed', 'takeover']);
    assert.equal(router.state.sessions.deleted.keepAlive, false);
    assert.equal(router.state.sessions.deleted.terminal, false);
    // A chat that keeps stopping is retried three times an hour, then you get one text about it.
    for (let round = 0; round < 4; round++) {
      t.mock.timers.tick(61_000);
      await bridge.tick();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(opened.filter(id => id === 'crashed').length, 3);
    // Both the takeover chat (its fake screen never recovers) and the crashed chat get exactly one text.
    assert.equal(texts.filter(text => text.includes('stopped three times')).length, 2);
  } finally { sockets.forEach(ws => ws.close()); bridge.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('hanging up a call that already ended is not an error', async () => {
  const providers = new Providers(config);
  providers.signalwire = async () => { throw new Error('SignalWire HTTP 422', { cause: '{"message":"Status Cannot update a completed call."}' }); };
  await providers.hangup('CA1');
  providers.signalwire = async () => { throw new Error('SignalWire HTTP 401', { cause: 'Unauthorized' }); };
  await assert.rejects(providers.hangup('CA1'), /401/);
});

test('channel launch detection, process ancestry, and status line usage', () => {
  assert.equal(launchedAsChannel('/usr/local/bin/claude --dangerously-load-development-channels server:voice_bridge'), true);
  assert.equal(launchedAsChannel('claude --channels plugin:telegram@claude-plugins-official server:voice_bridge --model opus'), true);
  assert.equal(launchedAsChannel('claude --model opus'), false);
  assert.equal(launchedAsChannel('claude -p --resume x'), false);
  const table = `${process.pid} 500\n500 400\n400 300\n300 1\n`;
  assert.deepEqual(ancestorPids(table), [500, 400, 300]);
  assert.deepEqual(usageFromStatus({ rate_limits: { five_hour: { used_percentage: 23.5 }, seven_day: { used_percentage: 41.2 } } }), { fiveHour: 23.5, weekly: 41.2 });
  assert.deepEqual(usageFromStatus({ rate_limits: { seven_day: { used_percentage: 3 } } }), { fiveHour: undefined, weekly: 3 });
  assert.equal(usageFromStatus({ model: {} }), undefined);
});

test('image-only iMessages are accepted and unsafe image links are skipped', async () => {
  const frame = {type: 'message', from: config.USER_PHONE_NUMBER, service: 'iMessage', messageId: 'img1', text: '',
    attachments: [{url: 'http://example.com/a.png', mimeType: 'image/png'}, {url: 'https://example.com/a.pdf', mimeType: 'application/pdf'}]};
  const message = parseClawMessage(frame, config.USER_PHONE_NUMBER);
  assert.ok(message);
  assert.deepEqual(await saveImages(message), []);
  assert.equal(parseClawMessage({...frame, attachments: []}, config.USER_PHONE_NUMBER), undefined);
});
