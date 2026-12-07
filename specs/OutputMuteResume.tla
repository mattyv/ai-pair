---- MODULE OutputMuteResume ---------------------------------------------------
EXTENDS Naturals

VARIABLES paused, pending, watchdog
vars == <<paused, pending, watchdog>>

Init == /\ paused = TRUE /\ pending = FALSE /\ watchdog = FALSE
Resume == /\ paused /\ ~pending /\ paused' = FALSE /\ pending' = TRUE
          /\ UNCHANGED watchdog
Pause == /\ ~paused /\ paused' = TRUE /\ watchdog' = FALSE
         /\ UNCHANGED pending
Continue == /\ pending /\ pending' = FALSE /\ watchdog' = ~paused
            /\ UNCHANGED paused
Next == Resume \/ Pause \/ Continue
Spec == Init /\ [][Next]_vars /\ WF_vars(Continue)
TypeOK == /\ paused \in BOOLEAN /\ pending \in BOOLEAN /\ watchdog \in BOOLEAN
PausedHasNoWatchdog == paused => ~watchdog
Continuation == [](pending => <>~pending)
================================================================================
