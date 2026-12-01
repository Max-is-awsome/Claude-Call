import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
loadEnvFile('.env');
const { serverConfig } = await import('../dist/src/config.js');
const config = serverConfig();
const children = [];
let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500).unref();
};
const run = (command, args, env = process.env) => {
  const child = spawn(command, args, { stdio: 'inherit', env });
  children.push(child);
  child.on('error', () => { console.error(`Cannot start ${command}`); stop(1); });
  child.on('exit', code => stop(code ?? 1));
};
if (process.env.CLOUDFLARED_TUNNEL_TOKEN) {
  run('cloudflared', ['tunnel', '--no-autoupdate', 'run'], { ...process.env, TUNNEL_TOKEN: process.env.CLOUDFLARED_TUNNEL_TOKEN });
} else if ((process.env.TUNNEL_PROVIDER || 'ngrok') === 'ngrok') {
  run('ngrok', ['http', '--inspect=false', `--url=${config.PUBLIC_WEBHOOK_URL}`, `http://127.0.0.1:${config.PORT}`]);
}
run(process.execPath, ['dist/src/server.js']);
process.on('SIGTERM', () => stop());
process.on('SIGINT', () => stop());

// SignalWire reaches the bridge only through the tunnel. If the public address stops answering (for example ngrok
// still holds an endpoint from a copy that was killed abruptly), exit after three failed checks; ngrok shuts down
// cleanly here and launchd starts everything again.
let failures = 0;
const publicHealth = new URL('/health', config.PUBLIC_WEBHOOK_URL);
setTimeout(() => setInterval(async () => {
  const ok = await fetch(publicHealth, { signal: AbortSignal.timeout(15000) }).then(r => r.ok, () => false);
  failures = ok ? 0 : failures + 1;
  if (failures === 3) { console.error('Public webhook address stopped answering; restarting the tunnel and bridge'); stop(1); }
}, 60_000).unref(), 90_000).unref();
