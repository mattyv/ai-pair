---- MODULE OutputMuteInitial --------------------------------------------------
EXTENDS Naturals
VARIABLES observed, snapshot, newer, muted, delivered
vars == <<observed, snapshot, newer, muted, delivered>>

Init == /\ observed = FALSE /\ snapshot = FALSE /\ newer = FALSE
        /\ muted = FALSE /\ delivered = FALSE
First(value) == /\ ~observed /\ observed' = TRUE /\ snapshot' = value
                /\ muted' = value /\ UNCHANGED <<newer, delivered>>
Event(value) == /\ observed /\ ~delivered /\ newer' = TRUE /\ muted' = value
                /\ UNCHANGED <<observed, snapshot, delivered>>
Deliver == /\ observed /\ ~delivered /\ delivered' = TRUE
           /\ muted' = IF newer THEN muted ELSE snapshot
           /\ UNCHANGED <<observed, snapshot, newer>>
Next == First(TRUE) \/ First(FALSE) \/ Event(TRUE) \/ Event(FALSE) \/ Deliver
Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver)
TypeOK == /\ observed \in BOOLEAN /\ snapshot \in BOOLEAN /\ newer \in BOOLEAN
          /\ muted \in BOOLEAN /\ delivered \in BOOLEAN
LatestWins == [][newer /\ ~delivered /\ delivered' => muted' = muted]_vars
Delivery == [](observed => <>delivered)
================================================================================
