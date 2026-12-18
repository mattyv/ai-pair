---- MODULE AutoTakeTurn -------------------------------------------------------
EXTENDS Naturals

CONSTANTS Atomic
VARIABLES turn, edit, turnEvent, interrupt, report, eligible
vars == <<turn, edit, turnEvent, interrupt, report, eligible>>

Init == /\ turn = "agent" /\ edit = FALSE /\ turnEvent = FALSE
        /\ interrupt = FALSE /\ report = FALSE /\ eligible = FALSE

Arm == /\ ~edit /\ eligible' = TRUE
       /\ UNCHANGED <<turn, edit, turnEvent, interrupt, report>>

Type == /\ ~edit /\ edit' = TRUE /\ interrupt' = TRUE
        /\ turn' = IF eligible /\ Atomic THEN "programmer" ELSE turn
        /\ turnEvent' = (eligible /\ Atomic)
        /\ UNCHANGED <<report, eligible>>

Deliver == /\ edit /\ ~report /\ report' = TRUE
           /\ UNCHANGED <<turn, edit, turnEvent, interrupt, eligible>>

Done == /\ report /\ UNCHANGED vars

Next == Arm \/ Type \/ Deliver \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver)
TypeOK == /\ turn \in {"agent", "programmer"} /\ edit \in BOOLEAN
          /\ turnEvent \in BOOLEAN /\ interrupt \in BOOLEAN
          /\ report \in BOOLEAN /\ eligible \in BOOLEAN
AtomicEvidence == eligible /\ edit =>
                  turn = "programmer" /\ turnEvent /\ interrupt
EventuallyReported == edit ~> report
================================================================================
