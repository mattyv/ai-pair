# Guided debugger walkthroughs

AI Pair could explain a running Node.js program at each debugger stop.
Start with JavaScript and source-mapped TypeScript in VS Code. This is a
[proposal for issue #173](https://github.com/mattyv/ai-pair/issues/173).

## What the programmer experiences

Ask "Why does this login fail?" and pause at the lookup in VS Code. AI Pair
points at the call and asks whether to step over it. After you step, it points
at the guard and explains what the debugger confirmed.

> The lookup returned undefined. That takes us into the missing-user branch.
> We still don't know why the lookup missed. Want to inspect the search key?

If the result is private or unavailable, explain the condition and ask the
programmer to check it locally. Never infer a return value from a line that
has yet to execute.

## Delivery order and review

Claude Fable 5.2 reviewed the proposal summary. Its main recommendation was
to build Explain first because Guide needs the same reliable view of each
stop before it can safely control execution. Budget roughly 1-2 engineering
weeks for Explain and 3-4 weeks total through Guide. Revisit those estimates
after a real VS Code integration run on macOS and Linux. Source maps, child
sessions and repeatable CI runs carry the most uncertainty.

1.  **Explain.** The programmer starts debugging and controls execution.
    Opt in for one session. At each stop, point at the source, explain the
    relevant change in text or speech, then listen. Make this useful with
    source and stack location alone.
1.  **Prepare Guide.** Show the existing launch configuration, target and
    any pre-launch task. Require explicit approval for each launch because
    tasks and programs can change the machine. Never edit launch.json.
    Add temporary breakpoints only where needed. Report unverified or
    relocated breakpoints and leave user breakpoints intact.
1.  **Guide.** Offer one step into, over, out or continue at a time. Wait
    for the programmer's agreement, then for an actual stop or exit.
    Explain where execution landed, including unexpected async jumps or
    skipped files. Pause for questions before proposing another action.
1.  **Investigate later.** Follow a specific failure across stops and
    distinguish observations from hypotheses. Estimate this separately.

## Ownership and privacy

The VS Code extension tracks [debug adapter events][api] for the selected
session and its children. Match the actual stopped thread and frame. Ask
when the target is ambiguous. Use [Debug Adapter Protocol][dap] requests
for stack frames, scopes and a bounded page of selected variables. Keep
adapter handles local. If a source map fails, show the verified location
and explain the limitation.

Core owns the walkthrough through an editor-independent debugger interface.
Validate commands and bounded snapshots with shared Zod schemas. Reuse the
relay and [point, say and listen workflow](/AGENT_GUIDE.md). Expose only
the supported actions. Exclude arbitrary requests, expression evaluation,
variable writes, getter invocation and lazy expansion.

Keep values local by default. Preview selected scalars locally before the
programmer shares them with the model. Filter sensitive names and environment
data before transmission, cap string and payload sizes, and omit raw values
from logs. Name filters can miss secrets. Keep explanations based on shared
values text-only unless separately approved for speech, including cloud TTS.

[api]: https://code.visualstudio.com/api/references/vscode-api#debug
[dap]: https://microsoft.github.io/debug-adapter-protocol/overview.html

## Implementation and release checks

Before implementation, model idle, launching, running, stopped and ended
states in TLA+. Track command ownership, session identity and a fresh ID for
each stop. Check safety and progress with TLC and mutation counterexamples.
Then write failing solitary and integration tests for these scenarios.

-   A TypeScript fixture stops in a child session at the mapped source line.
    The explanation matches the selected frame and approved value. A missing
    map or unbound breakpoint never produces a false claim.
-   A manual step during speech cancels pending narration. Resume invalidates
    all frame and variable references. Ignore late reads from earlier stops,
    even if a successor reuses IDs. Manual control always wins.
-   A declined launch runs no task or program. A running target rejects steps.
    Exit during a step ends the walkthrough. A timeout returns control without
    retrying or claiming execution stopped.
-   Every current stop yields an explanation or a chance to ask a question.
    Interrupting the walkthrough leaves a user-owned debug session intact.
    Remove only unchanged breakpoints AI Pair created, including on failure.
-   A secret fixture stays out of model requests, logs and speech. Verify
    that an approved text value cannot reach speech without separate consent.

Run the real Node debugger fixture on macOS and Linux alongside full unit
and integration coverage. Update [Decisions](/DECISIONS.md)
and verify the Archi model and exports when the new boundary ships.
