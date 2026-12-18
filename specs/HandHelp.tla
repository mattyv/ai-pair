---- MODULE HandHelp -----------------------------------------------------------
EXTENDS Naturals

CONSTANTS CorrectRoute
VARIABLES turn, hand, help, paused, manual
vars == <<turn, hand, help, paused, manual>>

Init == /\ turn = "agent" /\ hand = FALSE /\ help = FALSE
        /\ paused = FALSE /\ manual = FALSE

Switch == /\ turn' = IF turn = "agent" THEN "programmer" ELSE "agent"
          /\ hand' = FALSE /\ paused' = manual
          /\ UNCHANGED <<help, manual>>

Request == /\ IF turn = "programmer" /\ CorrectRoute
              THEN /\ help' = TRUE /\ hand' = hand /\ paused' = paused
              ELSE /\ hand' = TRUE /\ paused' = TRUE /\ help' = help
           /\ UNCHANGED <<turn, manual>>

Deliver == /\ help /\ help' = FALSE
           /\ UNCHANGED <<turn, hand, paused, manual>>

Release == /\ hand /\ hand' = FALSE /\ paused' = manual
           /\ UNCHANGED <<turn, help, manual>>

Manual == /\ manual' = ~manual /\ paused' = (manual' \/ hand)
          /\ UNCHANGED <<turn, hand, help>>

Next == Switch \/ Request \/ Deliver \/ Release \/ Manual
Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver)
TypeOK == /\ turn \in {"agent", "programmer"} /\ hand \in BOOLEAN
          /\ help \in BOOLEAN /\ paused \in BOOLEAN /\ manual \in BOOLEAN
NoProgrammerHold == turn = "programmer" => ~hand /\ paused = manual
HelpDelivered == help ~> ~help
================================================================================
