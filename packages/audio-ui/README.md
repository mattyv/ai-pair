# AI Pair Local Audio

With Remote SSH, install AI Pair 0.63.2 on the remote host and AI Pair Local
Audio 0.63.2 locally. Install and turn on Facepalm on the local machine, then
run `facepalm-daemon approve ai-pair` there. Pair Settings shows the local
Facepalm status and opens its local settings. This works with speech disabled,
cloud speech, or local speech. Camera frames and approval tokens stay local;
Facepalm does not need to be installed on the remote host. Both Pair extensions
must come from the same build bundle; install both and run **Developer:
Reload Window**. Recheck status inspects local approval and installation files
without starting Facepalm or activating the camera. An approval found is
distinct from a connection, which starts when a reading is requested. Settings
launch requests report failures; an accepted request may open behind VS Code.

Command reports distinguish approval from waiting for completion, and retain
commands left in the background after the wait limit. A later observed finish
reports the original run ID, exit status and bounded output tail. A timeout
means completion was not observed; it does not prove the command is still
alive or succeeded. **Show terminal** opens that run's owned terminal.

For terminals identified as Bash, multi-line commands use a one-line encoded
submission to avoid a reproduced VS Code shell-integration failure with
heredocs and pipes. Approval and reports show your original command. Other
shells keep their original submission behavior. Bash trap/debug context and
error line numbers can differ; normal shell state and exit status are kept.

On Windows and Linux, the defaults are **Alt+Q** to pause or resume,
**Alt+W** to raise or lower your hand or ask for help, and **Ctrl+Alt+Space** to
focus Reply. A granted hand shortcut focuses Reply. On macOS, the defaults
are **Ctrl+Shift+Q**, **Ctrl+Shift+W**,
and **Ctrl+Shift+Space**, respectively. Pair Settings opens VS
Code's Keyboard Shortcuts editor to customize these bindings. Desktop and
keyboard-layout shortcuts can intercept them; a focused terminal may need the
Pair commands in `terminal.integrated.commandsToSkipShell`.

A plain **Hand back** without a reply or attached selection preserves queued
navigator observations. A reply, attached selection, takeover or hand request
keeps its interruption behavior. A plain turn change keeps manual **Pause**
active until **Resume**. Typing then undoing to the last reported text
does not create a new typing-pause report; meaningful edits already reported
by an idle timeout still receive their later pause acknowledgement.

In Pair Settings, **Navigator commentary** controls how much the agent comments
while you take a turn: **Silent** for direct requests only, **Quiet** for
important issues and direct answers,
**Helpful** (default) for a first-pause acknowledgement and useful observations,
or **Coach** for more explanation and connections to earlier work. The choice
persists. Silent suppresses typing-pause wakeups; on other reports it guides
the agent, which may not follow it. Changing it wakes a waiting MCP `listen`
immediately; if the agent
is busy, its next `listen` returns with the update. Current speech and queued
actions keep playing. Direct requests are answered in every mode. Ongoing
commentary while writing
requires changing Silent to another mode. This guides
both text and spoken comments; the speaker control independently enables or
mutes audio. The model still decides whether an observation is useful.

Use the hand button to the left of Reply to request a chance to interject. The agent
finishes the current speech and safe action before handing you the floor. Press
it again while waiting to lower your hand; once the floor is yours, press it
to focus Reply. The panel shows "What's up?" and, when speech is available,
plays the same cue. Other pauses still apply.

Pair Settings offers **Take my turn when I start typing**, off by default.
When enabled, an eligible edit in the active editor takes your turn during a
live session. Undo, redo, tracked Pair edits and changes outside the active
editor do not automatically take it. Some edits from other extensions may be
attributed to you because VS Code does not identify every change author. Hand
back returns control to the agent; the button is yellow while you hold the turn.

While you hold the turn, the hand button and its shortcut ask the agent for
one hint about your current work. The agent may ask one focused question when
the context is unclear. You keep the turn, including in Silent mode.

On Linux, supported native playback coordinates with mcp-tts through its
per-user speech lock when both use the same cache directory. A busy lock can
wait up to 30 seconds; cancellation stops the wait. The lock stays held while
playback is paused and until the player exits. It does not serialize browser
fallback or other audio applications, and it does not promise a queue order.

The fixed voice prompt is generated on first use and cached in memory, without
conversation history. Relevant voice, synthesis, privacy or credential changes
invalidate it; the next use creates a new clip. Replays make no new synthesis
request. Generating a cloud clip may use account credits.

Pair narration connects relevant choices to earlier verified work; ask for a
teaching style for more concept explanations without compulsory exercises.

Optional **Speech context and delivery cues** can be enabled in Pair Settings.
For supported models, the provider receives up to three previously completed
agent utterances, bounded to 500 Unicode code points, to improve continuity.
Previous context requires OpenRouter Zero Data Retention; ordinary narration
and supported delivery cues remain available without it.
This is plain previous agent narration, not chat history; it is held only for
the current session. OpenRouter ElevenLabs v4 supports previous text and
delivery cues; v3, v3 conversational and v4 turbo support delivery cues only.
Other models use ordinary speech. This does not enable speech, change the
provider, add a microphone, or create a voice chat.
AI Pair Local Audio runs the Pair panel and speech on the local VS Code client.
Install it alongside AI Pair from the same
[GitHub release](https://github.com/mattyv/ai-pair/releases/latest), then reload
the window and reconnect the agent. In SSH, WSL, and container windows, install
this companion on the local client and AI Pair in the workspace. See the
[full guide](https://github.com/mattyv/ai-pair#readme) for setup and limitations.

The companion stores the ElevenLabs and OpenRouter keys locally through secure
VS Code prompts; saving a key does not enable speech. Cloud narration and
previews use account credits. OpenRouter models and advertised voices come from
the account, and a listed model can reject a selected format or voice. Its ZDR
filter requests ZDR routing, subject to account Safety Retention settings.
Keys and generated audio are not sent to the workspace extension.

Kokoro uses a pinned local model and requires a Linux x64 desktop with glibc
in the companion. GPU support is experimental with limited hardware testing.
On a Mac, local main-extension Kokoro can be used without the companion;
remote speech requires the companion. Cross-platform playback does not make
Kokoro available on every platform. Linux playback requires `pw-play`,
`pw-dump`, and `setpriv`; macOS and Windows playback helpers ship with it.

**Listening speed** adjusts local playback separately from synthesis speed;
rates other than 1 remain experimental. Agents can use `speech_mode: "continue"`
for narration over subsequent work; default `"wait"` finishes speech first.
The panel offers **Allow all for session** for commands and **Require command
approval** to clear grants. Speech readiness does not prove audible output.

The guided Pair demo includes the hand control and its fixed voice prompt,
using your current speech settings. It cleans up verified demo files after
completion; uncertain files or work you ask to keep are retained. If cleanup
cannot run, the demo reports the retained paths.

Navigator commentary uses the current speech setting. The main extension
reports programmer edits and return reasons, including in the current Pair
temporary file outside the workspace; this does not change audio routing.

On native Linux and macOS outputs, speech pauses when the selected output is
muted or set to zero volume, then resumes automatically when unmuted. Other
pauses remain in place. Set `aiPair.speech.pauseOnOutputMute` to false to turn
this off. Windows and browser fallback do not detect output mute. If the
initial mute check is unavailable, normal playback remains enabled.
