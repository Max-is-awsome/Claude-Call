# Claude Call

Claude Call connects [Claude Code](https://code.claude.com/docs) to iMessage through Claw Messenger and to phone calls through SignalWire. It runs as a local macOS service. Install Node.js 22 or later, the Claude Code CLI (signed in), and ngrok, then run `npm ci` and `npm run setup` from this repository to generate your private `.env`.

It's a port of [Codex Call](https://github.com/Max-is-awsome/Codex-Call). The phone, voice, and iMessage side is unchanged. Where Codex Call talked to the Codex app server and desktop app, Claude Call uses Claude Code [channels](https://code.claude.com/docs/en/channels) (to put texts into a live chat and answer its permission prompts), hooks, an MCP server, and the status line.

## Turn off Codex Call first

If a computer has run Codex Call, turn it off there. It listens for the same iMessages and calls, so it answers your texts (for example with “Queued for the next Codex lifecycle hook”) and can take the phone address. On that computer, run:

```sh
launchctl bootout "gui/$(id -u)/com.user.codex-voice-bridge"
mv ~/Library/LaunchAgents/com.user.codex-voice-bridge.plist{,.off}
```

To disconnect the Codex app on that computer too, run `codex mcp remove voice_bridge`, remove Codex Call's commands from `~/.codex/hooks.json`, and delete the marked `codex-voice-bridge` block from `~/.codex/AGENTS.md`.

## First step: SignalWire credentials

1. Open your SignalWire dashboard and select the project containing the number you want to use.
2. Open **API Credentials**. Copy its **Project ID**.
3. Create a new token named **Claude Call**, with the Voice permission needed for Compatibility API calls. Keep the project's existing tokens intact.
4. On the same page, select **Show** for the **Signing Key** and copy it. Do not reset it.
5. Open the private configuration file in Terminal:

   ```sh
   open -a TextEdit .env
   ```

6. Fill the fields below and save with Command-S:

   ```dotenv
   SIGNALWIRE_SPACE_URL=https://your-space.signalwire.com
   SIGNALWIRE_PHONE_NUMBER=+12025550101
   USER_PHONE_NUMBER=+12025550102
   SIGNALWIRE_PROJECT_ID=your-project-id
   SIGNALWIRE_API_TOKEN=your-new-token
   SIGNALWIRE_SIGNING_KEY=your-existing-signing-key
   ```

Store credentials in the local `.env` file. The [SignalWire credentials guide](https://signalwire.com/docs/platform/your-signalwire-api-space) explains where these fields appear.

## Next: OpenAI, Claw Messenger, and voices

1. In the [OpenAI API dashboard](https://platform.openai.com/api-keys), create a project API key and put it on the `OPENAI_API_KEY=` line in `.env`. The phone conversation itself runs on OpenAI's `gpt-realtime` model, so the project needs access and available usage for it.
2. Save the Claw Messenger key as `CLAW_API_KEY` in `.env`. Register the receiving iPhone under [Claw Messenger Routes](https://www.clawmessenger.com/routes). The daemon opens the authenticated WebSocket directly. The default `ESCALATION_TIMEOUT_SECONDS` is 60.
3. For the phone voice, set `ELEVENLABS_API_KEY` in `.env`. `ELEVENLABS_VOICE_ID` picks the voice and `ELEVENLABS_MODEL_ID` the speech model (default `eleven_flash_v2_5`). Voice Library voices need a paid ElevenLabs plan. With an ElevenLabs key, spoken replies use ElevenLabs. Without one, the bridge uses OpenAI's built-in voice. [ElevenLabs text to speech](https://elevenlabs.io/docs/api-reference/text-to-speech/stream)
4. To use Deepgram Flux for turn detection on calls, add `DEEPGRAM_API_KEY`. The bridge falls back to OpenAI's turn detection if Flux is unavailable. [Deepgram Flux setup](https://developers.deepgram.com/docs/flux/quickstart)

Claw Messenger receives alert texts and replies. Phone audio goes to OpenAI. Call and API usage can incur charges.

Claude Call finds Claude Code on its own: `claude` on the PATH, or else the copy inside the Claude desktop app. Set `CLAUDE_BIN` only to use a different one.

## Tunnel and activation

Configure ngrok with your own account, or use an existing Cloudflare tunnel (`CLOUDFLARED_TUNNEL_TOKEN`).

Set `PUBLIC_WEBHOOK_URL` to a stable HTTPS URL on your ngrok account. `scripts/start.mjs` starts both ngrok and the bridge.

Before changing the voice routing for the selected number, save its previous voice handler. Set the number's **Voice** handler to a Compatibility/cXML webhook using **POST**, at:

```text
https://YOUR-TUNNEL-HOST/voice/inbound
```

Keep messaging settings and other numbers unchanged.

Once `.env` is complete, build and activate from the repository folder:

```sh
npm run build
npm run setup -- --activate
```

Activation validates `.env`, backs up every file it touches, and then:

- adds the bridge hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`) to `~/.claude/settings.json`
- allows the `mcp__voice_bridge` tools there and sets `MCP_TOOL_TIMEOUT` to 10 minutes so phone questions can wait for a reply
- wraps your status line so the bridge can read plan usage for `/usage`. Your existing status line still shows as before.
- registers the `voice_bridge` MCP server at user scope with `claude mcp add`
- adds a short marked block to `~/.claude/CLAUDE.md`
- adds a marked `claude` shell function to `~/.zshrc` that starts interactive sessions with Remote Control and `--dangerously-load-development-channels server:voice_bridge`. It also finds the copy of Claude Code inside the Claude desktop app, so you don't need a separate install.
- loads the `com.user.claude-call` launchd service

Open a new terminal and start Claude Code with `claude` as usual. Each launch shows a warning about development channels; accept it. Chats Claude Call opens itself answer that warning (and the folder trust and browser questions) automatically. Channels are a research preview: they need a claude.ai login, and Team or Enterprise orgs must turn them on.

## Terminal chats, desktop app chats, and Remote Control

Claude Call works with two kinds of chats on the Mac:

- **Terminal chats** run as `claude` in a Terminal window on the Mac. They have Remote Control on, so they also appear in your Claude apps (claude.ai/code, the phone app) and you can read and type in them there. They're connected to Claude Call, so iMessages and calls can reach them, approvals can be answered from your phone, and `/model` and `/effort` work. `/session new` opens one of these in a new Terminal window.
- **Desktop app chats** are the ones you start in the Claude desktop app. The app runs them itself, so Claude Call can't put iMessages into them or list them in `/sessions`. They still text you `Done` when a turn runs longer than two minutes, and Claude can still ask you questions by iMessage from them.

Claude Call keeps every Terminal chat open until you delete it, and checks them once a minute. A chat that stopped (a crash, `/exit`, a closed window, or a Mac restart) is reopened with `--resume`, and a chat whose Remote Control dropped is restarted. After three restarts in an hour it stops trying and texts you. To close a chat for good, delete it in a Claude app, or text `/sessions` and then `delete` with its number. A chat that never got a message has nothing to resume, so it isn't reopened.

## Verification after activation

Test these with the Mac awake and the iPhone nearby:

1. Send a plain test iMessage and confirm the listener gets it and the bubble on the iPhone is blue.
2. In a Claude Code chat, ask Claude to ask you a question by phone. Reply in Messages and confirm the answer reaches the chat and no call follows.
3. Leave a routine question unanswered and confirm no call follows.
4. Ask for a test question with `urgency: urgent` and leave it unanswered. Confirm the SignalWire number calls after the timeout, then answer it on the call.
5. Trigger a permission prompt (for example, a Bash command that isn't allowed yet). React 👍 to the iMessage and confirm the command runs and the terminal prompt closes.
6. With a chat open and idle, text an instruction and confirm it appears in the terminal and the reply comes back by iMessage.
7. Text `/usage` after any Claude Code reply.
8. Call the SignalWire number from your iPhone, ask for status, then give a harmless instruction. Confirm the right chat gets it.

Until those pass, live audio, iPhone delivery, and the number's capabilities are unverified.

## How it works with Claude Code

The daemon owns a private, atomically written state file. Hooks and the MCP server talk to it over an authenticated local HTTP API.

**Session identity.** Claude Code doesn't tell the model its session ID, so the `SessionStart` hook adds it (and the workspace path) to the chat's context. The `voice_bridge` tools use those values to route questions and reactions back to the right chat. Each Claude Code process starts its own `voice_bridge` server, which connects to the daemon; the hooks report the same process, so the daemon knows which live chat each connection belongs to.

**Choosing a chat.** Text `/sessions` and reply with a number, or `delete` and a number to close that chat. The list shows the Terminal chats that are open right now. The menu keeps its numbering until you choose or cancel. A new iMessage goes to the last Terminal chat that texted you, including `Done`. `Done` texts from desktop app chats don't change where your iMessages go. The bridge remembers the destination across restarts.

**Delivering a text.** If the chat is in the middle of a turn, Claude reads your text at its next tool call, or when it tries to stop (it then keeps going). If the chat is idle, the text goes straight into it through the channel and starts a turn, so you see it in Terminal and in your Claude apps. Either way, the final answer comes back by iMessage and the typing indicator stays on while Claude works. If the selected Terminal chat was closed, Claude Call reopens it in Terminal with `--resume` first.

**Reactions.** Claude can answer with 👍 for a verified routine success, 👎 for a bare no, or ❤️ for a warm acknowledgment, and sends text when there are details or caveats. `thumbs_up_imessage` with `keep_reply=true` reacts early and still sends the final answer.

**Permissions.** When a live chat asks for permission, the prompt shows in Claude Code and you also get an iMessage. For Bash commands, file edits, and web fetches without anything that looks like a secret, react 👍 to allow once or 👎 to deny. Whichever answer comes first wins, in the terminal or on your phone. Reactions count for `APPROVAL_WAIT_SECONDS` (default 5 minutes). Requests that can't be shown safely just tell you to review them in Claude Code.

**Calls.** Only questions explicitly marked urgent can trigger a call, and each gets at most one attempt. Use urgent for emergencies such as an active breakage or a major accidental deletion. Routine questions and approvals stay text-only. If a reply races with the call, the daemon hangs the call up once SignalWire returns its ID.

**Long desktop turns.** When a turn you started at the keyboard runs longer than two minutes, you get a one-way `Done` text. Turns started by iMessage get their final reply instead.

**Usage limits.** If a transcript records a usage-limit error, you get one text saying the task is paused.

### Commands

- `/sessions` (or `/session`) lists chats. Reply with a number or `cancel`.
- After `/sessions`, `delete` and a number (for example `delete 2`) closes that Terminal chat on the Mac: it types `/exit`, closes the window, and that chat won't be reopened by later texts.
- `/session new` opens a new Terminal chat on the Mac, in the current chat's folder, and selects it. It also appears in your Claude apps.
- `/usage` shows how much of your five-hour and weekly Claude limits you've used. The numbers come from Claude Code's status line, so they update after each reply in any chat (claude.ai Pro, Max, and Ultra plans only).
- `/model <name>` and `/effort low|medium|high|extra high|max` change the selected Terminal chat's model or effort. Claude Call types the command into that chat's Terminal window, as if you typed it (the window doesn't need to be in front, and macOS asks once to let Claude Call control Terminal). If Claude is in the middle of a turn, it types the command once the turn ends. Models are a family (`fable`, `opus`, `sonnet`, `haiku`), a family and version (`opus 5.5`), or a full ID.

On a call, say things like "open a new chat," "switch to Opus 5.5 with high effort," "list my sessions," "what's the status?" or "how much usage do I have left?"

Inbound calls start in the chat you last chose with `/sessions`. Outbound calls start in the chat that asked the question. A new chat opened on a call becomes the chat for that call and for your iMessages. Switching chats on a call doesn't change iMessage routing. The bridge checks SignalWire's webhook signature and the caller ID.

The Mac must stay awake and online. If the public webhook address stops answering for three minutes, the service restarts the tunnel. If the tunnel can't start, iMessage keeps working and the tunnel is retried every 30 seconds. Run the bridge on only one computer per ngrok address: while another computer holds the address, calls go there (`logs/server-error.log` shows `ERR_NGROK_334`). Restarting the bridge keeps event state and dial attempts but doesn't resume live calls. Calls are limited to five minutes, and outbound attempts are at least a minute apart. Event history and delivered instructions are kept for seven days; undelivered instructions are kept for review.

## Maintenance

```sh
# Local verification only: fake telephony providers, no real calls
npm test

# Restart it (stops ngrok cleanly; launchd starts it again within 30 seconds)
launchctl kill SIGTERM "gui/$(id -u)/com.user.claude-call"

# Stop the background service
launchctl bootout "gui/$(id -u)/com.user.claude-call"

# Start it again
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.user.claude-call.plist"
```

Logs are in `logs/`. Keys are in the mode-0600 `.env`, and state files are mode 0600. Don't share either.

To uninstall, run `claude mcp remove --scope user voice_bridge`, remove this bridge's hook commands, status line, and the `mcp__voice_bridge` permission from `~/.claude/settings.json`, delete the marked `claude-call` block from `~/.zshrc`, delete the marked `claude-call` block from `~/.claude/CLAUDE.md`, and remove the launchd plist. Backups from activation sit next to each file. Restore the saved SignalWire voice handler if you no longer want the number to answer through the bridge.

## References

- [Claude Code channels](https://code.claude.com/docs/en/channels-reference)
- [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code status line](https://code.claude.com/docs/en/statusline)
- [Claude Code MCP](https://code.claude.com/docs/en/mcp)
- [SignalWire stream protocol](https://signalwire.com/docs/compatibility-api/cxml/reference/voice/stream)
- [SignalWire webhook signatures](https://signalwire.com/docs/compatibility-api/guides/webhook-security)
- [OpenAI Realtime client events](https://developers.openai.com/api/reference/resources/realtime/client-events)
- [Claw Messenger API](https://www.clawmessenger.com/docs)
