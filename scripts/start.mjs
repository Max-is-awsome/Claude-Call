import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
loadEnvFile('.env');
const { serverConfig } = await import('../dist/src/config.js');
const config = serverConfig();
if (!process.env.NGROK_AUTHTOKEN) delete process.env.NGROK_AUTHTOKEN; // A blank line must not hide ngrok's saved token.
let stopping = false, bridge, tunnel, retry;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  for (const child of [tunnel, bridge]) child?.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500).unref();
};
const tunnelCommand = process.env.CLOUDFLARED_TUNNEL_TOKEN
  ? ['cloudflared', ['tunnel', '--no-autoupdate', 'run'], { ...process.env, TUNNEL_TOKEN: process.env.CLOUDFLARED_TUNNEL_TOKEN }]
  : (process.env.TUNNEL_PROVIDER || 'ngrok') === 'ngrok'
    ? ['ngrok', ['http', '--inspect=false', `--url=${config.PUBLIC_WEBHOOK_URL}`, `http://127.0.0.1:${config.PORT}`], process.env]
    : undefined;
// Only calls need the tunnel, so a tunnel that fails (for example because another computer holds the same ngrok
// address) is retried on its own while iMessage and the local chats keep working.
const startTunnel = () => {
  const [command, args, env] = tunnelCommand;
  const child = tunnel = spawn(command, args, { stdio: 'inherit', env });
  let ended = false;
  const again = reason => {
    if (ended || stopping) return;
    ended = true;
    console.error(`${reason}. Calls need the tunnel; trying again in 30 seconds.`);
    retry = setTimeout(startTunnel, 30_000);
  };
  child.on('error', () => again(`Cannot start ${command}`));
  child.on('exit', () => again(`${command} stopped`));
};
if (tunnelCommand) startTunnel();
bridge = spawn(process.execPath, ['dist/src/server.js'], { stdio: 'inherit' });
bridge.on('error', () => { console.error('Cannot start the bridge'); stop(1); });
bridge.on('exit', code => stop(code ?? 1));
process.on('SIGTERM', () => stop());
process.on('SIGINT', () => stop());

// SignalWire reaches the bridge only through the tunnel. If the public address stops answering (for example ngrok
// still holds an endpoint from a copy that was killed abruptly), restart the tunnel after three failed checks;
// ngrok shuts down cleanly here and starts again.
let failures = 0;
const publicHealth = new URL('/health', config.PUBLIC_WEBHOOK_URL);
setTimeout(() => setInterval(async () => {
  const ok = await fetch(publicHealth, { signal: AbortSignal.timeout(15000) }).then(r => r.ok, () => false);
  failures = ok ? 0 : failures + 1;
  if (failures < 3) return;
  failures = 0;
  console.error('Public webhook address stopped answering');
  tunnel?.kill('SIGTERM');
}, 60_000).unref(), 90_000).unref();
