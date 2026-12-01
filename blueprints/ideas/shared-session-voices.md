# Shared speech for other sessions, one voice each

An idea from 2026-12-01, not a plan: offer AI Pair's speech as an MCP tool any
Claude session can use, with one shared queue so sessions never talk over each
other, and a voice of its own for each session, kept until it ends.

## The idea

-   **One speech owner, many clients.** The extension, or the Local Audio
    companion in a remote window, stays the only thing that plays audio. A
    `speak` tool on the `pair-mcp` relay lets any session queue a line, paired
    or not.
-   **One queue.** Lines play one at a time, taking turns between sessions so a
    busy one cannot drown out the rest. The pairing session goes first.
-   **Sticky voices.** A session's first line gives it a voice that is neither
    the pairing voice nor one another live session holds: another Kokoro voice,
    or a variant of one in pitch or speed. It keeps that voice until it
    disconnects, and then the voice returns to the pool.
-   **Short and interruptible.** Lines have a length cap, and the panel's pause
    and interrupt act on whoever is speaking.

## Spec first

A TLA+ model of the queue and voice assignment, with these properties:

- Only one line plays at a time.
- A session keeps its voice for its whole life.
- No two live sessions share a voice.
- Every queued line is eventually played or dropped (liveness).

## Open questions

-   May another session's line cut into the pairing session's narration, or
    only fill the gaps between its lines?
-   Do other sessions' lines show in the Pair panel, labeled by session, or are
    they only heard?
-   When the voice pool runs out, does a new session share a voice with an older
    one, or is it refused?

## Effort

Medium. A quick version is a few days; done to this repository's bar (spec with
mutations, 100 percent unit and integration coverage on macOS and Linux, docs)
it is one to two weeks. Most of the parts exist: local Kokoro with dozens of
voices, ElevenLabs and OpenRouter, voice and output selection, the companion as
the one audio owner, and the relay. The real work:

-   Fitting other sessions around pairing narration, which already prepares
    lines ahead and can be paused and interrupted.
-   A light, speech-only connection to the relay, which today means a pairing
    session, and noticing when that session ends so its voice is freed.

## Prior art

Checked on 2026-12-01 from listings and READMEs, not code. None found assigns
each session its own voice automatically.

-   A [Claude Code speech server on Glama][glama] queues lines from many Claude
    Code sessions to one audio output without overlap, and starts each message
    with its project name. It does not give each session its own voice.
-   [Soliloquy][soliloquy] loads one Kokoro model and lets later sessions
    connect to it. Its `speak` tool takes a voice, but each session picks its
    own. It is macOS only.
-   [blacktop/mcp-tts][blacktop] queues requests one after another, and
    [fellowgeek/mcp-speak][mcp-speak] has a strict first-in-first-out queue and
    per-agent voice personalities. In both, the voice comes from the call or
    the config.
-   [kokoro-tts-mcp][kokoro-tts-mcp] has a queue that can be stopped and
    cleared, and [speakup-mcp][speakup] uses local Piper voices with a `stop`
    tool.
-   [VoiceMode][voicemode] does two-way voice conversations. For several agents
    it hands the conversation from one to another, with different voices so the
    handoff is audible, and lets only one talk at a time: turn-taking by
    convention, not a shared queue.

What would be new here: the automatic per-session voice, the pairing session's
priority, the panel's pause and interrupt over every speaker, and other
sessions' lines labeled in the panel.

[glama]: https://glama.ai/mcp/servers/b2h3r4kjbx
[soliloquy]: https://pypi.org/project/soliloquy-tts/0.2.6/
[blacktop]: https://github.com/blacktop/mcp-tts
[mcp-speak]: https://github.com/fellowgeek/mcp-speak
[kokoro-tts-mcp]: https://glama.ai/mcp/servers/scottschram/kokoro-tts-mcp
[speakup]: https://github.com/zachswift615/speakup-mcp
[voicemode]: https://github.com/mbailey/voicemode
