---- MODULE TerminalReuse ------------------------------------------------------
(******************************************************************************)
(* One owned terminal and one request. Selection reserves a candidate; a     *)
(* foreign start can arrive before submission. Exposure protects cleanup,     *)
(* while foreign use separately disqualifies reuse.                           *)
(******************************************************************************)
EXTENDS Naturals

CONSTANTS
    GuardFlight, GuardForeign, RecheckForeign, ReuseEligible, GuardDirectory

VARIABLES
    mode, exposed, inFlight, foreign, sameDirectory, phase, selected, reused
vars == <<mode, exposed, inFlight, foreign, sameDirectory,
          phase, selected, reused>>

TypeOK ==
    /\ mode \in {"idle", "busy", "untracked", "exited"}
    /\ exposed \in BOOLEAN
    /\ inFlight \in BOOLEAN
    /\ foreign \in BOOLEAN
    /\ sameDirectory \in BOOLEAN
    /\ phase \in {"waiting", "selected", "submitted"}
    /\ selected \in BOOLEAN
    /\ reused \in BOOLEAN

Init ==
    /\ mode \in {"idle", "busy", "untracked", "exited"}
    /\ exposed \in BOOLEAN
    /\ inFlight \in BOOLEAN
    /\ foreign = FALSE
    /\ sameDirectory \in BOOLEAN
    /\ phase = "waiting"
    /\ selected = FALSE
    /\ reused = FALSE

Eligible == mode = "idle" /\ ~inFlight /\ ~foreign /\ sameDirectory

ForeignStart ==
    /\ phase # "submitted" /\ ~foreign
    /\ foreign' = TRUE
    /\ exposed' = IF GuardForeign THEN TRUE ELSE exposed
    /\ UNCHANGED <<mode, inFlight, sameDirectory, phase, selected, reused>>

Select ==
    /\ phase = "waiting"
    /\ phase' = "selected"
    /\ selected' = (mode = "idle" /\ (~GuardFlight \/ ~inFlight) /\
                     (~GuardForeign \/ ~foreign) /\
                     (~GuardDirectory \/ sameDirectory) /\ ReuseEligible)
    /\ UNCHANGED <<mode, exposed, inFlight, foreign, sameDirectory, reused>>

Submit ==
    /\ phase = "selected"
    /\ phase' = "submitted"
    /\ reused' = (selected /\ (~RecheckForeign \/ ~foreign))
    /\ UNCHANGED <<mode, exposed, inFlight, foreign, sameDirectory, selected>>

Next == ForeignStart \/ Select \/ Submit
Spec == Init /\ [][Next]_vars /\ WF_vars(Select) /\ WF_vars(Submit)

ProtectedNotReused == (phase = "submitted" /\ reused) => Eligible
EligibleReused == (phase = "submitted" /\ Eligible) => reused
ForeignProtected == foreign => exposed
AttemptCompletes == <>(phase = "submitted")
================================================================================
