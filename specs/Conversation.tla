---- MODULE Conversation -------------------------------------------------------
\* Proposed hosted child lifecycle; one queued message, two generations.
EXTENDS Naturals
VARIABLES phase, gen, owner, enabled, queued, delivery, turn, ref, visible,
                 resumed
vars == <<phase, gen, owner, enabled, queued, delivery, turn, ref, visible,
                 resumed>>
Init == /\ phase = "idle" /\ gen = 0 /\ owner = 0 /\ enabled = FALSE
        /\ queued = FALSE /\ delivery = "none" /\ turn = FALSE
        /\ ref = "none" /\ visible = 0 /\ resumed = "none"
Enable == /\ ~enabled /\ enabled' = TRUE
          /\ UNCHANGED <<phase, gen, owner, queued, delivery, turn, ref,
                 visible, resumed>>
Queue == /\ enabled /\ ~queued /\ delivery \in {"none", "sent", "done"}
         /\ queued' = TRUE
         /\ delivery' = (IF delivery = "none" THEN "queued" ELSE delivery)
         /\ UNCHANGED <<phase, gen, owner, enabled, turn, ref, visible,
                 resumed>>
Start == /\ enabled /\ queued /\ phase = "idle" /\ owner = 0 /\ gen < 2
         /\ (ref = "none" \/ resumed = ref)
         /\ gen' = gen + 1 /\ owner' = gen + 1 /\ phase' = "starting"
         /\ UNCHANGED <<enabled, queued, delivery, turn, ref, visible, resumed>>
Ready == /\ phase = "starting" /\ phase' = "ready"
         /\ UNCHANGED <<gen, owner, enabled, queued, delivery, turn, ref,
                 visible, resumed>>
Send == /\ phase = "ready" /\ queued /\ enabled /\ delivery # "unknown"
        /\ queued' = FALSE /\ delivery' = "sent" /\ phase' = "running"
        /\ turn' = TRUE /\ ref' = "thread"
        /\ UNCHANGED <<gen, owner, enabled, visible, resumed>>
Interrupt == /\ phase = "running" /\ phase' = "interrupting"
             /\ queued' = FALSE
             /\ UNCHANGED <<gen, owner, enabled, delivery, turn,
                 ref, visible, resumed>>
StopStarting == /\ phase \in {"starting", "ready", "interrupting"}
                /\ queued
                /\ queued' = FALSE
                /\ delivery' = IF delivery = "queued" THEN "none"
                               ELSE delivery
                /\ UNCHANGED <<phase, gen, owner, enabled, turn, ref,
                               visible, resumed>>
End == /\ phase \in {"running", "interrupting"} /\ turn
       /\ turn' = FALSE /\ phase' = "ready" /\ delivery' = "done"
       /\ UNCHANGED <<gen, owner, enabled, queued, ref, visible, resumed>>
Event(id) == /\ id = owner /\ id = gen /\ phase \in {"running", "interrupting"}
             /\ visible' = id
             /\ UNCHANGED <<phase, gen, owner, enabled, queued, delivery,
                 turn, ref, resumed>>
\* Retiring invalidates the live turn; unknown does not acknowledge its end.
Retire == /\ phase \in {"starting", "ready", "running", "interrupting"}
          /\ phase' = "retiring" /\ turn' = FALSE
          /\ delivery' = IF delivery = "sent" THEN "unknown" ELSE delivery
          /\ UNCHANGED <<gen, owner, enabled, queued, ref, visible, resumed>>
Block == /\ phase = "retiring" /\ phase' = "blocked"
         /\ UNCHANGED <<gen, owner, enabled, queued, delivery, turn, ref,
                 visible, resumed>>
Close == /\ phase \in {"retiring", "blocked"} /\ phase' = "idle" /\ owner' = 0
         /\ resumed' = "none"
         /\ UNCHANGED <<gen, enabled, queued, delivery, turn, ref, visible>>
Disable == /\ enabled /\ enabled' = FALSE /\ queued' = FALSE
           /\ delivery' = IF delivery = "queued" THEN "none" ELSE
                          IF delivery = "sent" THEN "unknown" ELSE delivery
           /\ phase' = (IF owner = 0 THEN "idle" ELSE "retiring")
           /\ turn' = FALSE
           /\ UNCHANGED <<gen, owner, ref, visible, resumed>>
Reset == /\ phase = "ready" /\ delivery = "done"
         /\ delivery' = "none"
         /\ UNCHANGED <<phase, gen, owner, enabled, queued, turn, ref,
                 visible, resumed>>
Resume(candidate) ==
  /\ phase = "idle" /\ ref = "thread" /\ resumed = "none"
  /\ resumed' = IF candidate = ref THEN candidate ELSE "failed"
  /\ UNCHANGED <<phase, gen, owner, enabled, queued, delivery, turn, ref,
                 visible>>
Next == Reset \/ (\E candidate \in {"thread", "other"}: Resume(candidate))
        \/ Enable \/ Queue \/ Start \/ Ready \/ Send \/ Interrupt
        \/ StopStarting \/ End
        \/ (\E id \in 1..2: Event(id)) \/ Retire \/ Block \/ Close \/ Disable
Spec == Init /\ [][Next]_vars /\ WF_vars(Close)
TypeOK == /\ phase \in {"idle", "starting", "ready", "running",
                 "interrupting", "retiring", "blocked"}
          /\ gen \in 0..2 /\ owner \in 0..2 /\ enabled \in BOOLEAN
          /\ queued \in BOOLEAN /\ turn \in BOOLEAN
          /\ delivery \in {"none", "queued", "sent", "done", "unknown"}
          /\ ref \in {"none", "thread"} /\ visible \in 0..2
          /\ resumed \in {"none", "thread", "failed"}
ResumeSameRefOrFail == resumed \in {"none", "failed", ref}
ResumeBeforeStart == [][(gen' > gen /\ ref # "none") =>
                       resumed = ref]_vars
StaleSilent == [][(visible' # visible) => (visible' = gen /\ owner = gen
                       /\ owner # 0)]_vars
OneChild == (owner = 0) <=> (phase = "idle")
OwnerCurrent == owner # 0 => owner = gen
BlockedRetainsOwner == phase = "blocked" => owner # 0
InterruptIsNotEnd == phase = "interrupting" => turn
StopDropsWaiting ==
    [][(phase = "running" /\ phase' = "interrupting") => ~queued']_vars
UnknownNotReplayed == [][delivery = "unknown" => delivery' = "unknown"]_vars
QueuedRetirementCloses == (queued /\ phase \in {"retiring", "blocked"}) ~>
                           (phase = "idle" \/ ~queued)
================================================================================
