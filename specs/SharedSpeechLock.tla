---- MODULE SharedSpeechLock ---------------------------------------------------
EXTENDS Naturals, FiniteSets, TLC
CONSTANTS Clients, WaitBound, GuardExclusive, GuardRetire, EnableProgress
VARIABLES state, owner, ticks, overlap, held
vars == <<state, owner, ticks, overlap, held>>
Init == /\ state = [c \in Clients |-> "idle"]
        /\ owner = "none" /\ ticks = [c \in Clients |-> 0] /\ overlap = FALSE
        /\ held = [c \in Clients |-> FALSE]
Request(c) == /\ state[c] = "idle"
              /\ state' = [state EXCEPT ![c] = "waiting"]
              /\ ticks' = [ticks EXCEPT ![c] = 0]
              /\ UNCHANGED <<owner, overlap, held>>
Acquire(c) == /\ state[c] = "waiting" /\ (owner = "none" \/ ~GuardExclusive)
              /\ state' = [state EXCEPT ![c] = "playing"]
              /\ overlap' = (overlap \/ owner # "none")
              /\ owner' = c /\ held' = [held EXCEPT ![c] = TRUE]
              /\ UNCHANGED ticks
Pause(c) == /\ state[c] = "playing" /\ state' = [state EXCEPT ![c] = "paused"]
            /\ UNCHANGED <<owner, ticks, overlap, held>>
Resume(c) == /\ state[c] = "paused" /\ state' = [state EXCEPT ![c] = "playing"]
             /\ UNCHANGED <<owner, ticks, overlap, held>>
Cancel(c) == /\ state[c] \in {"waiting", "playing", "paused"}
             /\ state' = [state EXCEPT ![c] = "stopping"]
             /\ owner' = IF ~GuardRetire /\ owner = c THEN "none" ELSE owner
             /\ UNCHANGED <<ticks, overlap, held>>
Tick(c) == /\ EnableProgress /\ state[c] = "waiting" /\ ticks[c] < WaitBound
           /\ ticks' = [ticks EXCEPT ![c] = @ + 1]
           /\ UNCHANGED <<state, owner, overlap, held>>
Timeout(c) == /\ state[c] = "waiting" /\ ticks[c] = WaitBound
              /\ state' = [state EXCEPT ![c] = "stopping"]
              /\ UNCHANGED <<owner, ticks, overlap, held>>
Finish(c) == /\ state[c] = "playing"
             /\ state' = [state EXCEPT ![c] = "stopping"]
             /\ owner' = IF ~GuardRetire THEN "none" ELSE owner
             /\ UNCHANGED <<ticks, overlap, held>>
Reap(c) == /\ state[c] = "stopping"
           /\ state' = [state EXCEPT ![c] = "done"]
           /\ owner' = IF owner = c THEN "none" ELSE owner
           /\ held' = [held EXCEPT ![c] = FALSE]
           /\ UNCHANGED <<ticks, overlap>>
Next == \E c \in Clients: Request(c) \/ Acquire(c) \/ Pause(c) \/ Resume(c) \/
                          Cancel(c) \/ Tick(c) \/ Timeout(c) \/
                          Finish(c) \/ Reap(c)
Spec == Init /\ [][Next]_vars /\ \A c \in Clients:
        WF_vars(Tick(c)) /\ WF_vars(Timeout(c)) /\
        WF_vars(Acquire(c)) /\ WF_vars(Reap(c))
TypeOK == /\ state \in [Clients -> {"idle", "waiting", "playing",
                                    "paused", "stopping", "done"}]
          /\ owner \in Clients \cup {"none"}
          /\ ticks \in [Clients -> 0..WaitBound]
          /\ held \in [Clients -> BOOLEAN]
Exclusive == ~overlap
HeldThroughRetirement == \A c \in Clients: held[c] => owner = c
WaitResolves == \A c \in Clients:
                (state[c] = "waiting") ~> (state[c] # "waiting")
================================================================================
