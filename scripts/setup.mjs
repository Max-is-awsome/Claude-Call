import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync, copyFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const label = 'com.user.claude-call';
if (!existsSync(envPath)) {
  let env = readFileSync(join(root, '.env.example'), 'utf8');
  env = env.replace(/^BRIDGE_TOKEN=$/m, `BRIDGE_TOKEN=${randomBytes(32).toString('hex')}`);
  writeFileSync(envPath, env, { mode: 0o600, flag: 'wx' });
}
chmodSync(envPath, 0o600);
for (const directory of ['data', 'logs']) mkdirSync(join(root, directory), { recursive: true, mode: 0o700 });
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const command = `${shellQuote(process.execPath)} ${shellQuote(join(root, 'dist/src/escalate-hook.js'))}`;
const hooks = { hooks: {} };
for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']) {
  const timeout = event === 'Stop' ? 30 : 10;
  hooks.hooks[event] = [{ ...(['PreToolUse', 'PostToolUse'].includes(event) ? { matcher: '*' } : {}),
    hooks: [{ type: 'command', command, timeout }] }];
}
writeFileSync(join(root, 'hooks.generated.json'), JSON.stringify(hooks, null, 2) + '\n');
const escapeXml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escapeXml(process.execPath)}</string><string>${escapeXml(join(root, 'scripts/start.mjs'))}</string></array>
<key>WorkingDirectory</key><string>${escapeXml(root)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${escapeXml(dirname(process.execPath))}:${escapeXml(join(homedir(), '.local/bin'))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${escapeXml(join(root, '.tools/bin'))}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${escapeXml(join(root, 'logs/server.log'))}</string>
<key>StandardErrorPath</key><string>${escapeXml(join(root, 'logs/server-error.log'))}</string>
</dict></plist>\n`;
writeFileSync(join(root, `${label}.plist`), plist);
if (process.argv.includes('--activate')) {
  const { serverConfig } = await import('../dist/src/config.js');
  const config = serverConfig(); // Refuse to install live hooks or a restart loop with missing credentials.
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  mkdirSync(claudeHome, { recursive: true });
  const stamp = Date.now();
  const backup = path => { if (existsSync(path)) copyFileSync(path, `${path}.backup-${stamp}`); };

  // Hooks, MCP permission, and the MCP tool timeout live in the user settings file.
  const settingsPath = join(claudeHome, 'settings.json');
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  backup(settingsPath);
  settings.hooks ??= {};
  for (const [event, entries] of Object.entries(hooks.hooks)) {
    const previous = settings.hooks[event] || [];
    const withoutBridge = previous.map(entry => ({ ...entry, hooks: (entry.hooks || []).filter(h => h.command !== command) })).filter(entry => entry.hooks.length);
    settings.hooks[event] = [...withoutBridge, ...entries];
  }
  settings.permissions ??= {};
  settings.permissions.allow = [...new Set([...(settings.permissions.allow || []), 'mcp__voice_bridge'])];
  settings.env ??= {};
  settings.env.MCP_TOOL_TIMEOUT ??= '600000';
  // Wrap the status line so the bridge learns plan usage for /usage; the user's own status line still renders.
  const statusScript = join(root, 'dist/src/statusline.js');
  const ours = `${shellQuote(process.execPath)} ${shellQuote(statusScript)}`;
  const current = settings.statusLine?.type === 'command' ? settings.statusLine.command ?? '' : '';
  if (!current.startsWith(ours)) {
    const previous = current ? ` ${shellQuote(Buffer.from(current).toString('base64'))}` : '';
    settings.statusLine = { ...(settings.statusLine ?? {}), type: 'command', command: ours + previous };
  }
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });

  // The CLI edits its own config file, preserving unrelated configuration.
  const { findClaudeBin } = await import('../dist/src/claude-client.js');
  const bin = findClaudeBin(config.CLAUDE_BIN);
  try { execFileSync(bin, ['mcp', 'remove', '--scope', 'user', 'voice_bridge'], { stdio: 'ignore' }); } catch {}
  execFileSync(bin, ['mcp', 'add', '--scope', 'user', 'voice_bridge', '--', process.execPath, join(root, 'dist/src/mcp-server.js')], { stdio: 'inherit' });

  const memoryPath = join(claudeHome, 'CLAUDE.md');
  const original = existsSync(memoryPath) ? readFileSync(memoryPath, 'utf8') : '';
  const bridgeInstructions = `<!-- claude-call -->
## Claude Call (iMessage and phone)
When you need the user to answer a question, make a choice, respond to a blocker, or do something so work can continue, ask through the voice_bridge ask_user_via_phone tool first, even when they are active in Claude Code. Send the complete question and any choices in one iMessage. Use the exact session_id and workspace_path given in your context at session start. If the bridge is unavailable or the user asks to answer in Claude Code, ask in the chat instead. Treat the returned reply as user input. Use urgent only for an active emergency that needs immediate attention, such as an ongoing breakage or major accidental deletion. Routine blockers and approvals stay text-only.
Check voice_bridge check_voice_instructions at natural pauses and acknowledge received instruction IDs. A push acknowledgment is not approval. Review uncertain deliveries against chat history before repeating an action.
When a consequential iMessage instruction calls for a thoughtful acknowledgment before the work is finished, use voice_bridge thumbs_up_imessage with keep_reply=true, then continue and send the final answer. Use the exact message text and skip routine receipts.
<!-- /claude-call -->`;
  const bridgeBlock = /<!-- claude-call -->[\s\S]*?<!-- \/claude-call -->/;
  const updated = bridgeBlock.test(original) ? original.replace(bridgeBlock, bridgeInstructions) : original + (original ? '\n' : '') + bridgeInstructions + '\n';
  if (updated !== original) { backup(memoryPath); writeFileSync(memoryPath, updated); }

  // Terminal chats need the channel flag, and Remote Control puts them in the Claude apps. This zsh function
  // adds both for interactive sessions, leaves subcommands alone, and finds the desktop app's copy of claude.
  const zshrc = join(homedir(), '.zshrc');
  const launcher = `# >>> claude-call >>>
claude() {
  local bin
  bin=$(${shellQuote(process.execPath)} ${shellQuote(join(root, 'dist/src/claude-path.js'))} 2>/dev/null) || bin=claude
  case "$1" in
    mcp|config|doctor|update|upgrade|install|plugin|plugins|auth|login|logout|setup-token|migrate-installer|agents|remote-control) "$bin" "$@"; return ;;
  esac
  for arg in "$@"; do case "$arg" in -p|--print|-v|--version|-h|--help) "$bin" "$@"; return ;; esac; done
  "$bin" --remote-control --dangerously-load-development-channels server:voice_bridge "$@"
}
# <<< claude-call <<<`;
  const shellOriginal = existsSync(zshrc) ? readFileSync(zshrc, 'utf8') : '';
  const launcherBlock = /# >>> claude-call >>>[\s\S]*?# <<< claude-call <<</;
  const shellUpdated = launcherBlock.test(shellOriginal) ? shellOriginal.replace(launcherBlock, launcher) : shellOriginal + (shellOriginal.endsWith('\n') || !shellOriginal ? '' : '\n') + launcher + '\n';
  if (shellUpdated !== shellOriginal) { backup(zshrc); writeFileSync(zshrc, shellUpdated); }

  const launchDir = join(homedir(), 'Library/LaunchAgents');
  mkdirSync(launchDir, { recursive: true });
  const destination = join(launchDir, `${label}.plist`);
  backup(destination);
  writeFileSync(destination, plist);
  try { execFileSync('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' }); } catch {}
  execFileSync('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, destination], { stdio: 'inherit' });
  console.log('Installed the MCP server, hooks, status line, CLAUDE.md instructions, the claude launcher in ~/.zshrc, and the launchd service.\nOpen a new terminal and start Claude Code with `claude`. Accept the development channel warning once per launch. Claude Call opens its own chats in Terminal and answers that warning itself.');
} else {
  console.log(`Prepared private configuration: ${envPath}\nFill the blank values before activation. No service or live hooks have been installed.`);
}
