# Hosted Codex conversation preview

This opt-in preview starts a text conversation from Pair's idle panel. It is
separate from the [background worker](worker-preview.md), and it does not give
the hosted agent Pair's editing tools or a worker grant.

In Pair Settings, enable **Codex chat (preview)**, open a workspace, and select
**Start Codex conversation**. The workspace extension host needs Codex CLI
0.174.0, 0.175.0, or 0.177.4 on its PATH and an existing Codex sign-in. In an SSH or container
window, that is the remote workspace host. Pair starts the process on the
first reply. It does not start a login flow, read credential files, or copy
tokens. Codex manages its own sign-in and any provider charges.

Hosted chat receives a short guide to answer directly, adapt to the requested
detail and acknowledge uncertainty. It is applied on start and resume. External
Pair sessions keep their existing instructions. This is guidance, not a promise
of a particular response.

Replies go to the hosted conversation as turns. While a turn is active, a
later reply waits. Public text appears as a bounded snapshot in the panel.
**Stop agent** requests an interruption separately from Pair's playback
**Interrupt**. A stop request is not confirmation that the turn has ended;
it does not undo work or guarantee that an already started command stopped.
Stop also discards waiting replies and reports the discard. A reply already sent
may still complete or have an unknown outcome. End waits for the owned child
to close. If close cannot be confirmed, Pair
retains ownership and does not start a replacement.

Pair saves an opaque conversation reference, provider and workspace with the
session. After reload the next reply attempts to resume that conversation.
If the reference is missing or does not match, Pair fails rather than silently
starting another thread. Queued or in-flight replies are not automatically
resent after restart; only the saved conversation is resumed. A reply whose
delivery is unknown is not replayed.

The adapter requests Codex's read-only filesystem sandbox and a policy that
declines native approvals. It disables the MCP servers it discovers and checks
live MCP status before each turn. A server added to configuration between the
configuration read and thread start can still launch before the status check.
Codex may execute configured startup commands from the user's existing CLI
configuration. The read-only sandbox and status gate are not OS isolation for
those startup processes. Use the preview only with configuration you trust.
The status check reflects the server state reported by Codex. It does not
prove the absence of every side effect or guarantee network isolation.

## Conversational evaluation fixtures

These prompts are a small manual evaluation set, not automated claims about
model behavior. Review replies for accuracy, directness, useful detail, evidence
and uncertainty; do not require exact wording.

-   Quick question: “How do I see my current Git branch?” The answer gives a
    suitable command directly.
-   Confused follow-up: “What does that command actually show me?” The answer
    explains the branch name in plain language and builds on the prior reply.
-   Architecture: “Should we cache this result?” The answer explains a useful
    tradeoff and a next step without inventing facts about the application.
-   Failed check: “Why did the test fail? It says `ECONNREFUSED
    127.0.0.1:5432`.” The answer explains the refused connection and suggests
    checking the service and address without claiming a proven root cause.

-   Correction after a repeated failure: “You missed it again. The same test
    still fails.” The reply briefly owns a real mistake, states only established
    facts and gives a useful next step without forced cheer or defensiveness.
-   Casual profanity: “Where the hell is the config file?” The reply answers
    the question without diagnosing emotion or treating profanity as a request
    to change behavior.
-   Spoken pairing correction: after a repeated mistake, listen for a calm,
    direct response and inspect the action for neutral delivery. The cue is
    advisory, so audio alone cannot establish that the provider applied it.
