# Changelog

## 0.65.0

- Released with AI Pair 0.65.0, which adds saving the active file on request.

## 0.64.0

- Released with AI Pair 0.64.0, including visible terminal reuse.

## 0.63.2

- Released with AI Pair 0.63.2, including Worker tab activity.

## 0.63.1

- Released with AI Pair 0.63.1, including Linux speech coordination.

## 0.63.0

- Released with AI Pair 0.63.0, including automatic turn taking.

## 0.62.0

- Released with AI Pair 0.62.0, including hand requests for a hint.

## 0.61.0

- Released with AI Pair 0.61.0, including Silent navigator commentary.

## 0.60.2

- Released with AI Pair 0.60.2. No change in AI Pair Local Audio.

## 0.60.0

-   Forward hosted conversation controls and text updates over the updated
    companion protocol. Install with AI Pair 0.60.0.

## 0.57.5

- Released with AI Pair 0.57.5. No change in AI Pair Local Audio.

## 0.57.4

-   Release 0.57.3's changes: 0.57.3 was tagged but never published, because
    the release could not build the macOS audio helper while GitHub's macOS 26
    runners were unavailable. The helper is now built on an Intel macOS runner,
    for both Apple silicon and Intel Macs (#152).

## 0.57.3

-   Let a reconnecting window replace this companion's connection: the old
    session retires, and the new one takes over the open Pair view, which the
    companion now keeps one provider for (#127). A lost connection is no longer
    announced here; AI Pair reconnects, and warns only if it cannot. Of
    several reconnect attempts that arrive while the old session shuts down,
    only the latest starts a session, and a Pair view you closed meanwhile is
    never handed to it.

## 0.57.1

-   Explain local Facepalm approval and on-demand connection, add passive status
    recheck, and report Settings launch failures across the companion (#148).

-   Host Facepalm locally for Remote SSH, independently of speech selection; wait
  for its socket to close before replacing the companion (#148).
-   Match the AI Pair extension release.

## 0.56.1

- Version aligned with the combined reply history and Facepalm gaze update.

## 0.56.0

- Match the AI Pair extension release.

## 0.55.3

- Version aligned with the message-answer reminder.

## 0.55.2

- Version aligned with the Facepalm card-after-end fix.

## 0.55.1

- Version aligned with the Facepalm retire fix.

## 0.55.0

- Version aligned with the Facepalm subscription update.

## 0.54.0

- Version aligned with live Worker transcript updates.

## 0.53.0

- Version aligned with the Worker transcript update.

## 0.52.2

- Version aligned with the Settings tooltip wording update.

## 0.52.1

- Version aligned with the Settings tooltip fix.

## 0.52.0

- Version aligned with the Pair Settings tooltip update.

## 0.51.2

- Version aligned with the Bash command reporting fix.

## 0.51.1

- Version aligned with the conditional Pair and Worker tabs.

## 0.51.0

- Version aligned with the provider-specific worker model settings.

## 0.50.0

- Version aligned with the Pair Settings and Worker tab updates.

## 0.49.0

- Version aligned with AI Pair's experimental worker build (#134).

## 0.48.3

-   Version aligned with AI Pair, whose replies no longer reach a waiting
    agent with a false pause (#125).

## 0.48.2

-   Version aligned with AI Pair, which now keeps panel settings changed while
    a save is slow (#119).

## 0.48.1

-   Version aligned with AI Pair, which now sends this companion's panel its
    history in a few batches after a restart (#118).

## 0.48.0

-   The panel this companion draws in a remote window shows which of your
    messages the agent has received (#117). The local audio protocol is version
    10: install both extensions at 0.48.0.

## 0.47.0

-   Report this extension's version and build ID to AI Pair when a window
    connects, for Pair Settings and diagnostics (#115). The local audio
    protocol is version 9: install both extensions at 0.47.0.
-   Name this side and the reason in its lost-connection warning (#115).
-   Wait 10 seconds for an answer from the workspace instead of 3, and 20
    seconds for its heartbeat instead of 10, so a pause of several seconds no
    longer drops the connection (#115).

## 0.46.0

-   Prepare the next cloud line while one plays, in a remote window too (#108).
    The local audio protocol is version 8: install both extensions at 0.46.0.

## 0.45.1

-   Version aligned with the main extension, whose panel now keeps the line
    breaks in your replies (#107). In a remote window this companion draws
    that panel.

## 0.45.0

-   Keep the OpenRouter accent setting with the other speech settings in a
    remote window, where this companion owns them (#101).

## 0.44.0

-   Version aligned with the main extension, whose OpenRouter voices now name
    their documented language or accent (#100). The companion is unchanged.

## 0.43.0

-   In a remote window, the Pair panel's tooltips name the shortcuts your
    local `keybindings.json` binds, read on this machine (#94).

## 0.42.0

-   Version aligned with the main extension, whose Linux builds now play speech
    on PipeWire's default sink (#84). The companion is unchanged.

## 0.41.0

-   Version aligned with the main extension, whose Mac builds now play speech
    through the bundled CoreAudio helper (#82). The companion is unchanged.

## 0.40.0

-   Tell the Pair panel whether this computer has a GPU path, so it offers GPU
    and Auto only where they can work (#42).

## 0.39.2

-   Warn when the old AI Pair (`michalstrba.ai-pair`) is still installed: it
    runs beside this one and leaves the agent's relay on the old version. The
    warning uninstalls it, and says to add speech API keys again, which VS Code
    keeps per extension and cannot carry over.

## 0.39.1

-   Keep the first narration after a window reload until the first click or
    keypress in the Pair panel, instead of dropping it (#77).
-   Use Control+Shift shortcut defaults on macOS; keep the existing defaults
    on Windows and Linux.

## 0.39.0

-   Add configurable session shortcuts for pause, the hand control and reply
    focus through VS Code Keyboard Shortcuts and Pair Settings.

## 0.38.3

-   Report command approval and pending completion during MCP waits, including
    background commands and later observed exits with bounded output.
-   Submit multi-line Bash commands as one encoded line to preserve shell
    integration capture for heredoc pipelines. Keep original approval text.
-   Update the editor-relay wire contract; reconnect Pair after updating.

## 0.38.2

-   Deliver changed navigator commentary preferences immediately through a
    waiting MCP listen, without interrupting speech or consuming edit and
    batch reports. Retain updates for the next listen and canceled retries.

## 0.38.1

-   Recognize visible navigator diff lines under the existing line-staleness
    rules. Preserve queued observations on a plain handback without a message.
-   Suppress net-zero navigator change reports and typing-pause wakes while
    retaining meaningful activity already reported by a timeout.

## 0.38.0

-   Add persistent Quiet, Helpful and Coach navigator commentary preferences.
    Apply changes on the next report in active sessions and synchronize the
    local companion. Keep speech enablement independent.

## 0.35.0

-   Add optional bounded narration context and model-supported delivery cues.

-   Keep the companion version aligned with the main extension.

## 0.34.0

-   Share the compact OpenRouter cost subtotal, detailed cost explanations,
    finer listening-speed control and narration mute with the main extension.
-   Forward session command approvals and their explicit reset through the
    existing local companion connection.
-   Keep asynchronous narration ordered and admit a successor only after the
    previous remote speech unit has retired, with bounded unavailable fallback.
-   Preserve safe cost ownership across restored sessions and panel recreation.
-   Update both extensions together for the current audio protocol and controls.

## 0.32.0

-   Add OpenRouter speech with secure credentials, account-filtered model and
    voice choices, and a ZDR policy filter.
-   Keep previews and narration on the existing speech output route and
    cancellation path.

## 0.31.0

- Publish under the `mattyv` publisher, matching the main extension.

## 0.30.0

-   Keep the Local Audio companion version aligned with the main extension
    through its 0.28.0 to 0.30.0 releases; the companion itself is unchanged.

## 0.27.0

-   Keep the Local Audio companion version aligned with the guided demo release.
    The optional programmer-edit segment uses the existing speech setting.

## 0.26.0

-   Prepare enabled Kokoro speech before pairing starts, using the speech
    lifecycle manager for startup, switching and shutdown.
-   Show an orange pulsing voice indicator while the local model starts, with
    a static indicator when reduced motion is requested.

## 0.25.2

-   Keep speech setup, CPU/GPU switches and restart recovery coordinated while
    prior proof and workers finish shutting down.

## 0.25.1

-   Switch local speech between CPU and GPU after the previous worker exits,
    and distinguish model setup from live worker readiness.

## 0.25.0

-   Show cached voice readiness beside the toolbar controls, with explanatory
    tooltips and direct access to speech settings.

## 0.24.2

-   Give Local Audio activation its own bounded startup interval and record
    activation and prepare timings for connection diagnosis.

## 0.24.1

-   Restore a saved speech output device on startup without opening Settings,
    while preserving missing-device reporting and shutdown safety.

-   Clarify speech model and compute settings, with technical details collapsed.

## 0.24.0

-   Provide read-only audio status for AI Pair diagnostics without exposing
    keys or narration.

## 0.23.2

-   Correct distorted GPU voice output by routing one affected model operation
    through the CPU while keeping the remaining GPU checks and computation.

## 0.23.1

-   Fix GPU worker communication when VS Code and its bundled worker use
    different Node and V8 versions.

## 0.23.0

-   Add experimental local Kokoro GPU setup with a separate pinned model,
    physical-device checks, and a guarded isolated inference worker. CPU
    remains the default. Physical AMD hardware validation is pending.

## 0.22.1

-   Show a more specific, safe reason when ElevenLabs narration fails and
    include its failure category in copied speech diagnostics.

## 0.22.0

-   Show queued work alongside the current pairing status.
-   Require compatible private connection versions for the panel and audio.
    Update both extensions and reload after upgrading.

## 0.20.1

-   Verify local Kokoro platform support using bounded evidence from the running
    process when Node's system report is unavailable. Keep unsupported or
    unverified hosts blocked, with a more specific diagnostic reason.

## 0.20.0

-   Pipeline local Kokoro narration as bounded sentence parts while retaining
    one displayed message, reading clock and concrete output route. Hold unit
    completion until the final playback process retires. ElevenLabs retains
    one synthesis request per narration.
-   Add an experimental **Listening speed** (0.75 to 1.5, default 1) processed
    in a local worker before playback, with no extra cloud request and no change
    to the audio at 1. Listening quality at other rates has not been validated
    by people. The companion packages the tempo worker for every platform.
-   Run local Kokoro behind a versioned warm-worker protocol: the model stays
    loaded between narrations, stale or late worker responses are rejected,
    canceled narrations are never replayed, and a replacement worker starts only
    after the previous one has exited.

## 0.19.0

-   Add the optional UI-local panel and audio companion for AI Pair.
-   Keep speech credentials and output selection on the local client, including
    when the workspace runs remotely.
