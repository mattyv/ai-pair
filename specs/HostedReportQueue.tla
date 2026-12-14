---- MODULE HostedReportQueue --------------------------------------------------
\* Hosted text sessions do not accumulate external relay report events.
EXTENDS Naturals
VARIABLES owner, events, stopped
vars == <<owner, events, stopped>>
Init == /\ owner \in {"hosted", "external"}
        /\ events = 0 /\ stopped = FALSE
ObserveEdit == /\ events < 2
               /\ events' = IF owner = "hosted" THEN events ELSE events + 1
               /\ UNCHANGED <<owner, stopped>>
Stop == /\ ~stopped /\ events < 2 /\ stopped' = TRUE
        /\ events' = IF owner = "hosted" THEN events ELSE events + 1
        /\ UNCHANGED owner
ResetStop == /\ stopped /\ stopped' = FALSE /\ UNCHANGED <<owner, events>>
Drain == /\ owner = "external" /\ events > 0 /\ events' = 0
         /\ UNCHANGED <<owner, stopped>>
Next == ObserveEdit \/ Stop \/ ResetStop \/ Drain
Spec == Init /\ [][Next]_vars /\ WF_vars(Drain)
TypeOK == /\ owner \in {"hosted", "external"} /\ events \in 0..2
          /\ stopped \in BOOLEAN
HostedNoReports == owner = "hosted" => events = 0
ExternalReportsDrain == (owner = "external" /\ events > 0) ~> (events = 0)
================================================================================
