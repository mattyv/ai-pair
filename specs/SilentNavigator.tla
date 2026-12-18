---- MODULE SilentNavigator ----------------------------------------------------
EXTENDS Naturals

CONSTANTS GuardSilent, DeliverQuestion

VARIABLES mode, edit, ready, timer, call, wake, reported, bad, lost

vars == <<mode, edit, ready, timer, call, wake, reported, bad, lost>>

Init == /\ mode = "talk" /\ edit = FALSE /\ ready = FALSE /\ timer = FALSE
        /\ call = FALSE /\ wake = "none" /\ reported = FALSE
        /\ bad = FALSE /\ lost = FALSE

Edit == /\ edit' = TRUE /\ ready' = FALSE
        /\ timer' = (mode # "silent" \/ ~GuardSilent)
        /\ UNCHANGED <<mode, call, wake, reported, bad, lost>>

Silent == /\ mode = "talk" /\ mode' = "silent"
          /\ ready' = FALSE /\ timer' = FALSE
          /\ UNCHANGED <<edit, call, wake, reported, bad, lost>>

Talk == /\ mode = "silent" /\ mode' = "talk" /\ timer' = edit
        /\ ready' = FALSE /\ UNCHANGED <<edit, call, wake, reported, bad, lost>>

Fire == /\ timer /\ timer' = FALSE /\ ready' = edit
        /\ UNCHANGED <<mode, edit, call, wake, reported, bad, lost>>

Listen == /\ ~call /\ call' = TRUE
          /\ UNCHANGED <<mode, edit, ready, timer, wake, reported, bad, lost>>

Pause == /\ call /\ ready /\ (mode # "silent" \/ ~GuardSilent)
         /\ call' = FALSE /\ edit' = FALSE /\ ready' = FALSE
         /\ wake' = "pause" /\ reported' = TRUE
         /\ bad' = (bad \/ mode = "silent")
         /\ UNCHANGED <<mode, timer, lost>>

Timeout == /\ call /\ call' = FALSE /\ wake' = "timeout"
           /\ edit' = IF mode = "silent" THEN edit ELSE FALSE
           /\ reported' = IF mode = "silent" THEN reported
                          ELSE (reported \/ edit)
           /\ UNCHANGED <<mode, ready, timer, bad, lost>>

Question == /\ call /\ call' = FALSE /\ wake' = "question"
            /\ reported' = (reported \/ (edit /\ DeliverQuestion))
            /\ edit' = FALSE /\ lost' = (lost \/ (edit /\ ~DeliverQuestion))
            /\ UNCHANGED <<mode, ready, timer, bad>>

Next == Edit \/ Silent \/ Talk \/ Fire \/ Listen \/ Pause \/ Timeout \/ Question
Spec == Init /\ [][Next]_vars /\ WF_vars(Listen) /\ SF_vars(Question)

TypeOK == /\ mode \in {"talk", "silent"} /\ edit \in BOOLEAN
          /\ ready \in BOOLEAN /\ timer \in BOOLEAN /\ call \in BOOLEAN
          /\ reported \in BOOLEAN /\ bad \in BOOLEAN /\ lost \in BOOLEAN
          /\ wake \in {"none", "pause", "timeout", "question"}
NoSilentPause == ~bad
QuestionKeepsEdits == ~lost
QuestionDelivers == edit ~> ~edit
================================================================================
