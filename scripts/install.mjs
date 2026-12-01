// The clickable part of "Install Claude Call.command": collect keys, activate, check, and connect the phone number.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/** Sets KEY=value lines in .env text, keeping comments and every other line. */
export function mergeEnv(text, values) {
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\r\n]/.test(value)) continue;
    const line = `${key}=${/[#"'`\s]/.test(value) ? (value.includes("'") ? `"${value}"` : `'${value}'`) : value}`;
    const existing = new RegExp(`^${key}=.*$`, 'm');
    text = existing.test(text) ? text.replace(existing, () => line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
  }
  return text;
}

/** Points the SignalWire number's voice webhook at the bridge, after confirm() and after saving the old handler. */
export async function connectNumber(config, confirm, save, request = fetch) {
  const api = `${config.SIGNALWIRE_SPACE_URL.replace(/\/$/, '')}/api/laml/2010-04-01/Accounts/${encodeURIComponent(config.SIGNALWIRE_PROJECT_ID)}/IncomingPhoneNumbers`;
  const call = async (url, body) => {
    const response = await request(url, {
      method: body ? 'POST' : 'GET', body, signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Basic ${Buffer.from(`${config.SIGNALWIRE_PROJECT_ID}:${config.SIGNALWIRE_API_TOKEN}`).toString('base64')}` },
    });
    if (!response.ok) throw new Error(`SignalWire HTTP ${response.status}`);
    return response.json();
  };
  const number = config.SIGNALWIRE_PHONE_NUMBER;
  const found = (await call(`${api}.json?PhoneNumber=${encodeURIComponent(number)}`)).incoming_phone_numbers?.find(n => n.phone_number === number);
  if (!found) throw new Error(`${number} is not in this SignalWire project`);
  const wanted = `${config.PUBLIC_WEBHOOK_URL.replace(/\/$/, '')}/voice/inbound`;
  if (found.voice_url === wanted && found.voice_method === 'POST') return 'already';
  if (!await confirm(found.voice_url || 'nothing')) return 'skipped';
  save(found);
  const updated = await call(`${api}/${encodeURIComponent(found.sid)}.json`, new URLSearchParams({ VoiceUrl: wanted, VoiceMethod: 'POST' }));
  if (updated.voice_url !== wanted) throw new Error('SignalWire did not save the new address');
  return 'connected';
}

// Dialog text goes in as arguments, never into the script source.
const osascript = (body, ...args) => execFileSync('/usr/bin/osascript',
  ['-e', `on run argv\nactivate\n${body}\nend run`, ...args], { encoding: 'utf8' }).replace(/\n$/, '');
/** Shows buttons and returns the one clicked; the last is the default. A "Cancel" button ends the install. */
const choose = (message, ...buttons) => osascript(
  `return button returned of (display dialog (item 1 of argv) with title "Claude Call" buttons {${buttons.map((_, i) => `item ${i + 2} of argv`).join(', ')}} default button ${buttons.length})`,
  message, ...buttons);
const ask = (message, current, secret) => osascript(
  `return text returned of (display dialog (item 1 of argv) with title "Claude Call" default answer (item 2 of argv)${secret ? ' with hidden answer' : ''} buttons {"Cancel", "Continue"} default button 2)`,
  message, current).trim();

const prompts = {
  SIGNALWIRE_SPACE_URL: 'SignalWire space URL, like https://your-space.signalwire.com',
  SIGNALWIRE_PROJECT_ID: 'SignalWire Project ID',
  SIGNALWIRE_API_TOKEN: 'SignalWire API token (with Voice and Numbers permission)',
  SIGNALWIRE_SIGNING_KEY: 'SignalWire Signing Key',
  SIGNALWIRE_PHONE_NUMBER: 'Your SignalWire phone number, like +12025550101',
  USER_PHONE_NUMBER: 'Your iPhone number, like +12025550102',
  OPENAI_API_KEY: 'OpenAI API key',
  PUBLIC_WEBHOOK_URL: 'Your ngrok address, like https://your-name.ngrok-free.app',
};
const optional = {
  CLAW_API_KEY: 'Claw Messenger key (needed for iMessage)',
  NGROK_AUTHTOKEN: 'ngrok authtoken (leave blank if ngrok is already signed in on this Mac)',
  ELEVENLABS_API_KEY: 'ElevenLabs key (optional voice)',
  DEEPGRAM_API_KEY: 'Deepgram key (optional turn detection)',
};

async function answers(url) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await fetch(url, { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false)) return true;
    await new Promise(done => setTimeout(done, 1500));
  }
  return false;
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const envPath = join(root, '.env');
  const shellEnv = { ...process.env }; // Importing config.js loads .env; setup must read the file we are about to write.
  const setup = (...args) => execFileSync(process.execPath, [join(root, 'scripts/setup.mjs'), ...args], { stdio: 'inherit', env: shellEnv });
  setup();
  const { serverConfig } = await import('../dist/src/config.js');
  const { findClaudeBin } = await import('../dist/src/claude-client.js');
  let text = readFileSync(envPath, 'utf8');
  const put = values => { text = mergeEnv(text, values); writeFileSync(envPath, text, { mode: 0o600 }); };
  const check = () => {
    try { return { config: serverConfig(parseEnv(text)) }; }
    catch (error) { if (!Array.isArray(error.cause)) throw error; return { invalid: error.cause }; }
  };

  if (check().invalid) {
    const how = choose('Claude Call needs your keys. Choose a .env file you already have, or type them in.', 'Cancel', 'Type them in', 'Choose .env file');
    if (how === 'Choose .env file') {
      const file = osascript('return POSIX path of (choose file with prompt "Choose your .env file" with invisibles)');
      const { BRIDGE_TOKEN, ...values } = parseEnv(readFileSync(file, 'utf8'));
      put(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
    }
    const prompt = key => put({ [key]: ask(prompts[key] ?? optional[key] ?? key, /KEY|TOKEN/.test(key) ? '' : parseEnv(text)[key] ?? '', /KEY|TOKEN/.test(key)) });
    for (let result = check(); result.invalid; result = check()) result.invalid.forEach(prompt);
    for (const key of Object.keys(optional)) if (!parseEnv(text)[key]) prompt(key);
    for (let result = check(); result.invalid; result = check()) result.invalid.forEach(prompt);
  }
  const { config } = check();

  if (findClaudeBin(config.CLAUDE_BIN) === 'claude') {
    execFileSync('/usr/bin/open', ['https://claude.com/download']);
    throw new Error('Claude Code is not installed. Install the Claude app, sign in, then run this installer again.');
  }
  choose(`Ready to turn on Claude Call.\n\nThis adds it to Claude Code's settings and your ~/.zshrc (backups are kept) and starts it in the background from ${root}.\n\nRun it on only one Mac.`, 'Cancel', 'Install');
  setup('--activate');

  if (!await answers(`http://127.0.0.1:${config.PORT}/health`)) throw new Error(`Claude Call did not start. See ${join(root, 'logs/server-error.log')}`);
  let phone = 'Calls are connected.';
  if (!await answers(new URL('/health', config.PUBLIC_WEBHOOK_URL))) {
    phone = 'Calls are NOT ready: your public address is not answering. Check the ngrok address and authtoken in .env, then run this installer again.';
  } else {
    try {
      const result = await connectNumber(config,
        old => choose(`Send calls to ${config.SIGNALWIRE_PHONE_NUMBER} to Claude Call?\n\nIt currently goes to: ${old}`, 'Not now', 'Connect number') === 'Connect number',
        previous => writeFileSync(join(root, `data/previous-voice-handler-${Date.now()}.json`), JSON.stringify(previous, null, 2) + '\n', { mode: 0o600 }));
      if (result === 'skipped') phone = 'Your phone number was left unchanged, so calls to it do not reach Claude Call yet.';
    } catch (error) {
      phone = `Could not connect the phone number (${error.message}). In SignalWire, set its Voice webhook (POST) to ${config.PUBLIC_WEBHOOK_URL.replace(/\/$/, '')}/voice/inbound`;
    }
  }
  const summary = `Claude Call is installed.\n\n${phone}\n\nNext: add your iPhone under Routes at clawmessenger.com, open a new Terminal window, and type: claude`;
  console.log(`\n${summary}`);
  choose(summary, 'Done');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    if (/\(-128\)/.test(String(error.stderr))) { console.log('\nCancelled. Run the installer again any time.'); process.exit(1); }
    console.error(`\n${error.message}`);
    try { choose(error.message, 'OK'); } catch {}
    process.exit(1);
  });
}
