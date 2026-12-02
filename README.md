# Claude Call

Claude Call connects [Claude Code](https://code.claude.com/docs) to iMessage through Claw Messenger and to phone calls through SignalWire. It runs as a local macOS service.

It's a port of [Codex Call](https://github.com/Max-is-awsome/Codex-Call). The phone, voice, and iMessage side is unchanged. Where Codex Call talked to the Codex app server and desktop app, Claude Call uses Claude Code [channels](https://code.claude.com/docs/en/channels) (to put texts into a live chat and answer its permission prompts), hooks, an MCP server, and the status line.

> [!IMPORTANT]
> **Run Claude Call on a dedicated Mac, like a spare Mac mini, not your everyday computer.** It opens a Terminal window for each chat and keeps them running, reopening any that close. It also runs a background service, writes files to your Mac (a `~/Claude-Call` folder, logs, and images you text it, saved to the temp folder and deleted after a day), and changes your SignalWire number's settings. On a computer you use for other things, that gets messy fast.

## Install

> [!WARNING]
> **The easy installer has not been tested on a real install.** This covers the DMG, the zip, and the one-line Terminal command. Only a practice run with activation switched off has been done, never a fresh Mac. If it fails, use the [manual setup](#tunnel-and-activation).

**Before you start:** a Mac with the Claude app (or Claude Code CLI) installed and signed in, and accounts with SignalWire, OpenAI, ngrok, and Claw Messenger. If this or another Mac has run Codex Call, [turn it off](#turn-off-codex-call-first) first.

1. [Download Claude-Call.dmg](https://github.com/Max-is-awsome/Claude-Call/releases/latest/download/Claude-Call.dmg) and open it.
2. Drag **Claude Call** onto **Applications**, then open it from Applications. The first time, macOS blocks it because Apple hasn't checked it: click **Done**, open **System Settings → Privacy & Security**, scroll down, click **Open Anyway**, and confirm. A Terminal window opens and the installer takes over.
3. Click **Choose .env file** to use keys you already have, or **Type them in**. [`.env.example`](.env.example) lists the names; the sections below say where to get each value.
4. Click **Install**, then **Connect number**.
5. Add your iPhone under [Claw Messenger Routes](https://www.clawmessenger.com/routes), open a new Terminal window, and type `claude`.

The installer downloads Node.js and ngrok if the Mac doesn't have them, copies Claude Call to `~/Claude-Call`, builds it, turns it on, and points your SignalWire number at it after asking (the old setting is saved in `data/`). Run it again any time to repair or update.

**Or paste one line into Terminal.** It replaces steps 1 and 2 and doesn't trigger the macOS block. It downloads the latest Claude Call and starts the same installer:

```sh
d=$(mktemp -d) && curl -fsSL https://github.com/Max-is-awsome/Claude-Call/releases/latest/download/Claude-Call.zip -o "$d/c.zip" && unzip -q "$d/c.zip" -d "$d" && bash "$d/Claude-Call/Install Claude Call.command"
```

## Start, use, and delete chats

**In short:** start chats by text, by phone, or in Terminal on the Mac that runs Claude Call. **Don't use the New button in a Claude app.** Delete chats in any Claude app or by text, but not on a phone call.

A full-feature chat is a **Terminal chat**: Claude Code running in a Terminal window on the Claude Call Mac, with Remote Control on. It also shows up in the Claude apps on your other devices, where you can read and type in it.

### Start a chat

| How you start it | Full Claude Call features? |
| --- | --- |
| Text `/session new` | ✅ Yes |
| Call and say “open a new chat” | ✅ Yes |
| Type `claude` in Terminal on the Claude Call Mac | ✅ Yes |
| **New** in the Claude desktop app on the Claude Call Mac | ❌ No. It makes a desktop app chat (see below). |
| **New** in a Claude app on another computer or phone, such as a MacBook | ❌ No, including when you pick a folder under **Remote Control**. |

`/session new` and “open a new chat” start the chat in the current chat's folder.

### What each kind of chat can do

| On the Claude Call Mac | Terminal chat | Desktop app chat |
| --- | --- | --- |
| Text it, or pick it with `/sessions` | ✅ | ❌ |
| Send it instructions on a call | ✅ | ❌ |
| Approve its permission requests with 👍 or 👎 | ✅ | ❌ |
| Change it with `/model` and `/effort` | ✅ | ❌ |
| Read and type in it from your other devices | ✅ | ❌ Not by default |
| Claude asks you questions by iMessage | ✅ | ✅ |
| `Done` text after a long turn you typed | ✅ | ✅ |
| Reopened automatically if it stops | ✅ | ❌ |

### Delete a chat

| What you do | What happens |
| --- | --- |
| Delete it in any Claude app, such as the desktop app on your MacBook | ✅ Claude Call closes it on the Mac within about a minute. |
| Text `/sessions`, then `delete` and its number (for example `delete 2`) | ✅ It closes on the Mac and stays closed. To clear it from your Claude apps' list, delete it there too. |
| Ask on a phone call | ❌ Calls can't delete chats. |
| Type `/exit`, close the window, or restart the Mac | ❌ Not deleting. The chat reopens in about a minute. |

Claude Call checks Terminal chats once a minute. It reopens a chat that stopped and restarts one whose Remote Control dropped. After three restarts in an hour it stops trying and texts you. A chat that never got a message has nothing to resume, so it isn't reopened.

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
3. Create a new token named **Claude Call**, with the Voice permission needed for Compatibility API calls and the Numbers permission so the installer can connect your number. Keep the project's existing tokens intact.
4. On the same page, select **Show** for the **Signing Key** and copy it. Do not reset it.
5. Enter these in the installer, or put them in a `.env` file for it to import:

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

Use your own ngrok account (put its authtoken in `NGROK_AUTHTOKEN`, unless ngrok is already signed in), or an existing Cloudflare tunnel (`CLOUDFLARED_TUNNEL_TOKEN`, with `cloudflared` installed).

Set `PUBLIC_WEBHOOK_URL` to a stable HTTPS URL on your ngrok account. `scripts/start.mjs` starts both ngrok and the bridge.

The installer connects your number for you. To do it by hand, save the number's previous voice handler, then set its **Voice** handler to a Compatibility/cXML webhook using **POST**, at:

```text
https://YOUR-TUNNEL-HOST/voice/inbound
```

Keep messaging settings and other numbers unchanged.

To install by hand instead of with the installer, install Node.js 22 or later and ngrok, then fill `.env` and activate from the repository folder:

```sh
npm ci
npm run setup
# fill .env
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

On a call, say things like "open a new chat," "switch to Opus 5.5 with high effort," "list my sessions," "what's the status?" or "how much usage do I have left?" You can't delete a chat on a call, and the answer to an instruction you give on a call isn't texted back; read it in the chat.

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
