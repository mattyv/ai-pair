# Extension design

How the extension looks and behaves for the programmer. The contract with the
agent is in [PROTOCOL.md](PROTOCOL.md), and the components and how they connect
are in [ARCHITECTURE.md](ARCHITECTURE.md). This document covers what the
programmer experiences.

Status: describes 0.2.0. Numbers marked *tunable* are initial guesses to be
adjusted by feel.

## Hosted conversation preview

When the preview setting is enabled, the idle panel offers **Start Codex
conversation**. Replies start or queue provider turns; public response text
updates in place. **Stop agent** requests a provider interruption separately
from the existing playback **Interrupt**. A stop request does not establish
that a turn ended, undo edits, or guarantee that a command already started has
stopped. Ending the conversation waits for the owned process to retire. If
retirement is unconfirmed, Pair retains ownership and refuses a successor.

A saved hosted conversation is tied to its provider, workspace and opaque
reference. After reload, the next reply attempts to resume it. An unavailable
or mismatched reference fails visibly instead of starting a different thread.
See [the preview guide](docs/hosted-conversation-preview.md) for its limits.

## Background worker preview

Enable the preview in VS Code User Settings. The main agent keeps the
conversation and speaks. It can grant one background worker permission to
drive visible edits for the current task. Interrupting or disabling the
setting revokes that permission. The Worker tab labels lifecycle activity
separately from original responses actually forwarded by the harness. When a
harness streams updates, each response grows in place. Its status and Cancel
control sit above the transcript.
See [Testing background workers](docs/worker-preview.md)
for the setup and current limits.

## Pair Settings

Conversation and Playback start expanded. Keyboard shortcuts, Commands,
Speech, and Diagnostics start collapsed. Pair remembers open sections when
the webview reloads. Choosing a speech provider opens its own controls.
The version information and Close button sit outside the disclosures.

Conversation contains the split-agent switch, the worker model preference,
and the amount of Worker activity shown in Pair.
The Pair and Worker tabs appear only while split agents are enabled.
Turning the setting off returns the view to the Pair conversation.

## Agent cursor

Rendered with decorations: a thin vertical bar in the agent's color, plus a
small name label. The agent's selection gets a background in the same color;
`point` highlights get a softer, distinct background.

The cursor's appearance shows the agent's state:

| State     | When                                               | Appearance                  |
|-----------|----------------------------------------------------|-----------------------------|
| typing    | playing `type`, `type_fast`, `move`, `select`, `delete` | agent color            |
| read      | reading pause after `say`                          | accent color, pulsing       |
| running   | a `run` command is executing                       | dimmed, label "- running"   |
| thinking  | queue empty, agent hasn't called yet               | dimmed                      |
| paused    | playback paused                                    | dashed, label "- paused"    |
| listening | agent is in `listen`, or up to `listenGraceMs` after one timed out empty | dotted, label "- listening" |
| navigator | programmer's turn                                  | dotted, label "- your turn" |

The **read** state is the important one: it tells the programmer to look at the
narration panel. Decorations can't animate, so the pulse is done by swapping
decoration types on a timer.

Colors are contributed as theme colors, so themes and users can override them.
The agent's color and the read color differ clearly in every kind of theme, so
the pulse is visible, and so is the difference between a selection and a
`point`. The name label's text has its own pair of colors, one for each color
the label takes, like a badge's foreground: dark on the bright colors of dark
themes, white on light themes' deeper orange.

## Narration panel

A webview in the secondary side bar (right), so its top lines up with the top of
the editor. Some eye travel is acceptable, since the cursor's color change and
the reading pause lead the eye there, but the current message must be highly
visible and nothing in the panel may move unexpectedly.

A Settings button stays available above the panel. The default layout, top to
bottom:

1.  **The band**, a full-width area on the editor's background, holding
    everything about now:
    -   **Its header**: the agent's state (a colored dot and a few words: *Agent
        is typing*, *Read this*, *Needs you*, *Your turn*, *Agent isn't
        listening* once it has made no call for a listen's timeout), and the
        controls, compact and quiet, as icons without fills: Pause/Resume,
        Interrupt, My turn, the speed, End. During the programmer's turn, Pause
        and Interrupt give way to Hand back, the one labeled control, since it's
        the main action then. The speed opens a menu of 0.4x to 3.0x. The
        agent's color is on the dot only, never on the controls.
    -   **The current message**, in large text (about 1.3 times the editor font,
        *tunable*), high contrast. Its **top edge is fixed**, right under the
        header; its height grows downward with the message length. A new message
        fades in, in sync with the cursor's read state. It stays at full
        strength while paused, since a pause is often for reading it. The code
        the agent pointed at before it is linked under it.
    -   **The reading pause** fills a thin ring around the status dot, so the
        pause feels intentional, while the dot takes the read color. The ring's
        rest is the same color, faded. Otherwise the dot shows no ring. In the
        read state after it, the dot breathes slowly. One cue, in one place,
        right above the message: no flash, no bar.
    -   **A command to allow**, when the agent plays a `run` (see Commands).
    -   **The reply box**, under the message. It's where the eye goes after
        reading, which is when the programmer replies. The band has room for two
        lines of message, so the reply box moves only for a longer one.
2.  **History**, below the band, newest first by default. Agent messages use the
    theme foreground; the programmer's replies are neutral bubbles on the right,
    keeping the line breaks they typed, outlined and labeled *waiting* until a
    report carries them to the agent (#117); commands are soft terminal rows
    with their outcomes; turn changes, interrupts and session boundaries are
    faint dividers. When Facepalm (a standalone local service) read the
    programmer's reaction to a question or a proposed change, a card asks "How
    were you feeling just then?" with one button per feeling, its own read
    already picked; a click sends the pick and the card replies with thanks,
    never showing the reading's ID. The Settings dialog also offers oldest
    first: history then appears above the band, with the current message and
    reply at the bottom.
    Sending a message reveals the newest edge; incoming entries follow it when
    already there and preserve the reader's place when reading older history. A
    message moves out of the band when filed, with its code link, so it appears
    once in time order.

Without a session, the band has no header: it says there's no session and how to
start one, and after a session, how it ended, with the agent's summary. While a
session is suspended (its agent disconnected, or the window reloaded), the band
keeps its history, a divider says so, and the status reads *Suspended: waiting
for the agent* until the agent's `start` resumes it. In every message, code
spans that name a file (`game.ts`, `src/server.ts`) open it, found by name if it
isn't a path from the workspace's root, and URLs open in the browser. File and
code references are mono and quietly underlined, taking the link color only on
hover.

**The panel follows whatever theme is set**, today's or a future one, without
knowing any theme. Every color is one of the theme's tokens (the editor's and
side bar's backgrounds, its buttons, inputs, links and borders), or the theme's
foreground mixed into what's behind it: muted text, hairlines, soft fills and
code are the foreground at fixed strengths, so they recede the same way on a
dark theme and a light one. It doesn't rely on how a theme relates its tokens:
the editor's background may be lighter, darker or the same as the side bar's
(the band's hairline marks it either way), and some themes set
`descriptionForeground` to the foreground. High contrast themes get text at full
strength and their contrast border in place of hairlines. The controls are the
theme's too: icon buttons hover like its toolbar icons, and Run and Allow for
session are its primary and secondary buttons, with their hover colors and
borders. Their tooltips are the panel's own, in the theme's hover colors, shown
after a moment's hover or on keyboard focus, since native tooltips show
unreliably in a webview. A control with a keyboard shortcut names it in its
tooltip, as the programmer's keybindings bind it: Pause (Space, Alt+Q), Raise
hand (Alt+W), with macOS's modifier symbols on a Mac; the empty reply box names
its shortcut in its placeholder. A command left unbound shows no key. The
agent's colors are theme colors too (see Agent cursor).

Behavior:

-   **Typing in the reply box pauses playback**, the way a pair stops when you
    start talking. Clearing it resumes. Sending the reply delivers a `message`
    event and ends any pause, so the agent's answer plays
    right away. (Pausing on focus alone would leave playback paused after
    sending, while the box still has focus.) The Settings choice **Finish
    current action first** waits for the action boundary before
    delivering the reply and stopping later work. Interrupt and editor edits
    still stop immediately. The reply moves no view: a file the
    programmer closed stays closed, and the tab they switched to stays in front,
    with the selection they made (#125).
-   With text in the reply box, "Hand back" hands back the turn with it as the
    message.
-   **Sharing a selection.** While the programmer has code selected in the
    editor, a line above the reply box says *With selection
    `src/server.ts:12-18`*: the reply (or "Hand back") takes the selection
    along. **x** leaves it out; the next selection brings the line back. The
    selection is sent once. *Ask the Agent About the Selection* in the editor's
    context menu focuses the reply box.
-   **Commands.** When the agent plays a `run`, the band shows the command under
    the current message, with **Run**, **Allow for session** (the same command
    won't ask again until the session ends) and **Skip** (unless
    `aiPair.confirmCommands` is off), with the cursor in its read state and the
    status *Needs you*. The command runs in an *AI Pair* terminal and the
    history records its exit code. Revealing a terminal preserves focus.
    Later commands can reuse it while it remains idle in the same directory.
-   **Space pauses and resumes** while the panel has focus, except in the reply
    box. It never presses the focused button (after a click, that could be End);
    Enter still does.
-   The command *AI Pair: Reply to the Agent* focuses the reply box from the
    editor; bind it to a key of your choice.
-   During the programmer's turn the band's header says *Your turn*, and the
    agent navigates: its comments appear as the current message as usual. The
    hand button asks for one hint without handing back the turn, including in
    Silent mode. An opt-in setting takes the turn on an eligible active-editor
    edit. The Hand back button is yellow while the programmer holds the turn.
    Settings offers **Navigator commentary**: Silent, Quiet, Helpful (default),
    or Coach. This sets the requested cadence for text and voice together; the
    audio control stays independent. Conversation requests override the saved
    preference for the session.

### Optional spoken narration

Speech is off by default. Settings offers Kokoro locally and ElevenLabs through
an explicit cloud provider choice. Every short message of the coding agent is
spoken, so the programmer can follow with their eyes on the code and hears
when the agent needs them; the agent can keep one silent, and a message too
long to speak is shown only (#41). The written text always remains visible.
Voice speed is independent
of code pace and the reading timer. Both reading and speech must finish before
playback advances, so audio cannot rush a held reading interval.

Kokoro compute defaults to CPU. The experimental GPU option uses a separate
pinned model and an isolated local worker. Settings discloses the additional
model download and displays the requested mode, actual backend and setup
status. Auto may use CPU when GPU verification fails; explicit GPU does not
silently fall back. The GPU path remains subject to physical AMD validation.
On Apple silicon, GPU runs the shipped q8 model on ONNX Runtime's Core ML
execution provider instead, with no extra model (#42). Settings offers GPU and
Auto only on a computer with a GPU path; elsewhere they are disabled and the
status says to choose CPU.

For ElevenLabs, Settings explains that selected text and previews leave the
machine and consume account credits. Add or replace a key through VS Code's
native masked prompt, then load account voices and choose one. No preview plays
automatically. The key stays in SecretStorage; the panel sees only whether a key
exists. Voice availability depends on the account and Preview may report an
access or credit limit. Opening Settings never synthesizes audio.

For OpenRouter, each voice in the list shows its ID, then the language or accent
its provider documents, such as `bf_emma (British English)`; a voice whose
provider documents none, ElevenLabs's included, shows its bare ID. The ID is
what is stored and sent (#100). **Accent** offers None or an accent, sent as an
audio tag such as `[Australian accent]` before each line, preview included, to a
model that takes audio tags; for any other model the field is disabled and says
why, since that model would read the tag aloud. The panel's text and the
narration context never hold the tag (#101). The raised-hand "What's up?" gets
the accent too. Audio tags the agent writes itself, a short run of letters in
brackets such as `[whispers]`, are hidden from the panel's narration and history
and sent to the model as written; brackets in code spans or with digits or
symbols stay.

**Prepare the next line while one plays**, a box under speech context, on by
default, asks a cloud voice for the next line while the current one plays, so
lines follow without a gap (#108). Its note says that the next line is sent
before it is shown and that a line prepared but not played is still charged.

Immediate replies, Stop, provider changes and key changes invalidate current
cloud audio. A deferred reply waits until the current action ends.
An aborted request may already have consumed credits. Cloud failures leave the
text readable and do not approve commands, finish the reading timer, or switch
providers. Pause retains the current unit while its request deadline continues;
late audio from a canceled unit cannot play.

## Playback

### Timing

Every number lives in one place, [`timing.ts`](packages/core/src/timing.ts), for
calibration. The `aiPair.timing` setting overrides any of them without a
rebuild. All are milliseconds at normal speed (*tunable*).

**Typing.** Quick within words, a small pause as each word starts, longer after
punctuation, brackets and newlines, the way people actually type:

| Moment                                               | Pause          |
|------------------------------------------------------|----------------|
| between characters within a word                     | 55, +/-25%     |
| extra as a word starts (non-alphanumeric -> alphanumeric) | +110      |
| extra after `,` `;` `:`                              | +90            |
| extra after an opening `(` `[` `{`                   | +70            |
| extra after a newline                                | +350           |
| leading indentation                                  | instant        |

`type_fast` plays the same rhythm at a quarter of the delays. Leading
indentation appears instantly because that's what the programmer's own editor
would do; watching spaces being typed is noise.

**Cognitive switches.** The pause comes *after* a change, so the programmer can
take it in before anything happens there:

| After...                                         | Pause | Why                          |
|--------------------------------------------------|-------|------------------------------|
| a move within 15 lines in the same file          | 450   | eyes find the cursor again   |
| a move farther, or to another file               | 900   | the view changed: re-orient  |
| a selection appears                              | 700   | read what's about to change  |
| a deletion                                       | 300   | register what's gone         |
| a `point` highlight                              | 400   | find the highlighted code    |

Plus a 150 ms beat *before* a move or a selection, so it doesn't look
instantaneous.

When text follows the cursor marker in a `type`, the cursor steps back to the
marker after typing it all, like a nearby move: the beat before it, so the
programmer sees the close typed before the cursor leaves it, and the pause after
it. `type_fast` shortens both by the same factor as its typing. With nothing
after the cursor marker, the cursor is already in place and there's neither.

**Reading.** After a `say`: characters times 47 ms, at least 1500 ms, with no
upper bound, so a long message gets its full time (#109). At the default that is
about 220 words a minute.

**Speed.** The panel's speed menu (0.4x, 0.6x, 1.0x, 1.5x, 2.0x, 3.0x) scales
all of it together, immediately, even mid-typing, except the reading pause. It's
the `aiPair.speed` setting, which takes any value from 0.25 to 4. The reading
menu next to it scales only the reading pause: `aiPair.readingSpeed`, with the
same range (#109).

**Toolbar layout.** Keep status readable as the panel narrows, and wrap the
existing controls onto additional rows. Only one pace, reading-speed or
code-display menu is open at a time. Keep its options within the viewport,
with scrolling when needed, so the bottom composer does not hide choices.
Escape closes the menu and returns focus to its trigger.

**Code playback.** A separate toolbar dropdown and Settings offer Typing (the
default), Lines, and Blocks. A selection takes effect at the next typing
action. Lines and
Blocks insert and highlight groups, then give each a reading pause. The main
pace and reading speed scale these code pauses, and the reading ring can finish
or hold one. Groups are limited to 240 Unicode code points; blocks also have at
most four logical lines. Atomic edits remain indivisible even when one exceeds a
group bound. Follow mode keeps the highlighted group in view during its pause.

**Calibration.** *AI Pair: Calibrate Reading Speed* (or the agent's `calibrate`
tool, with a passage of its own) announces a passage in the panel; `go` shows it
and starts the clock, `x` stops it. The rate, elapsed time over the passage's
characters, is written to `aiPair.timing` in the user settings, and playback,
held while the passage is read, resumes only once the player has the new rate
(specs/Calibration.tla). Any other reply cancels (#109).

### Undo

Each editing action is one undo stop: characters are applied as successive edits
without undo stops between them, with stops at the action's boundaries.

### Follow mode

During the agent's turn:

-   The view follows the agent cursor across files, as the agent types, deletes,
    moves, selects and points. Nothing else moves the view: not a `say`, and not
    the programmer's edits shifting the cursor.
-   **After a `point`, it follows the pointed code instead**, so the narration
    about it plays while it's in view. The next action at the cursor (a move, a
    selection, typing or a deletion) brings the view back to the cursor; after a
    far `point`, with the pause of a far move first.
-   What the view follows is kept in the **middle half of the viewport**. When
    it gets into the top or bottom quarter, or out of view, the view scrolls to
    put it **a third of the way down**, roughly level with the narration panel's
    current message. So typing downward scrolls every 40% of a viewport or so,
    not on every keystroke, and every jump lands in the same place. At the top
    of a file, it sits as low as the file lets it.
-   The view **glides** there, easing out over half a second for a short jump,
    10 ms more for each line it scrolls, up to 1.5 s, divided by the playback
    speed like every other duration (#123). So the programmer sees which way the
    code went, and can slow the glide down to follow a long jump.
    `aiPair.timing` sets the three numbers: `glideMs`, `glidePerLineMs`, and
    `glideMaxMs`. It moves a line at a time, since that's how the extension API
    scrolls. With `editor.smoothScrolling` on, VS Code animates it instead, at
    its own pace, whatever the speed.
-   The viewport's height comes from the lines VS Code shows. Near the end of a
    file those stop at its last line, short of the viewport's bottom, and a zoom
    or a resize there changes nothing VS Code reports. So a scroll there first
    centers the target, which VS Code can do knowing its viewport, and measures
    the height from where it landed, then goes on to a third.
-   Playback **pauses automatically** when the programmer switches to another
    editor or scrolls what the view follows out of view. Scrolling caused by
    follow mode itself is ignored.
-   **Resume always brings the view back** to what it follows first, then
    playback continues. A reply ends the pause too, but leaves the view where
    the programmer put it (#125); the agent's next edit shows its file.

### Saving

Files edited through the protocol are saved when a batch ends, and before a
command the batch runs, so the command sees them.

When you ask Pair to save your own edits, it saves the active workspace
file on the agent's turn. A clean file needs no write. A conflict or an
unavailable file stops the batch before any following command. Resolve
conflicts in VS Code before trying again.

## Changes outside the protocol

During a session, files that change on disk without going through the protocol
(the agent's native tools, or anything else) are marked:

-   a badge on the file in the explorer,
-   an entry in the narration history ("`package.json` changed outside the
    editor") with a link to the diff against git's index, or to the file outside
    git. Files changed within half a second of each other share one entry ("3
    files changed outside the editor: ..."), so a bulk rename or a branch switch
    is one line.

The mark clears when the programmer opens the file or the diff. The extension
can't tell the agent's native edits from other tools (git, formatters), so the
wording stays neutral.

A file watcher sees saves too, reports them late, and may report several writes
as one. So once a group of changes settles, each file is read, and marked only
if it differs from the text VS Code last wrote to it (a save, or a file `show`
created) or the programmer last saw in it (`specs/Outside.tla`). Files under
`.git` and `node_modules` aren't marked.

## Open questions

-   **Panel placement.** Secondary side bar by default; is it wide enough for
    large text, or should the panel be an editor-group webview?
-   **Type-to-pause.** Does pausing when the programmer starts typing a reply
    feel natural, or does it surprise?
