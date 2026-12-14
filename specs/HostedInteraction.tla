---- MODULE HostedInteraction --------------------------------------------------
\* Hosted text sessions do not expose Pair's navigator controls.
VARIABLES owner, turn, attention
vars == <<owner, turn, attention>>
Init == /\ owner \in {"hosted", "external"}
        /\ turn = "agent" /\ attention = FALSE
TakeTurn == /\ owner = "external" /\ turn = "agent" /\ turn' = "programmer"
            /\ UNCHANGED <<owner, attention>>
RequestAttention == /\ owner = "external" /\ ~attention /\ attention' = TRUE
                    /\ UNCHANGED <<owner, turn>>
HandBack == /\ owner = "external" /\ turn = "programmer" /\ turn' = "agent"
            /\ UNCHANGED <<owner, attention>>
SuspendHosted == /\ owner = "hosted" /\ owner' = "hostedSuspended"
                 /\ UNCHANGED <<turn, attention>>
ResumeHosted == /\ owner = "hostedSuspended" /\ owner' = "hosted"
                /\ UNCHANGED <<turn, attention>>
ClearAttention == /\ attention /\ attention' = FALSE
                  /\ UNCHANGED <<owner, turn>>
Next == TakeTurn \/ RequestAttention \/ HandBack \/ ClearAttention
        \/ SuspendHosted \/ ResumeHosted
Spec == Init /\ [][Next]_vars /\ WF_vars(HandBack) /\ WF_vars(ClearAttention)
TypeOK == /\ owner \in {"hosted", "hostedSuspended", "external"}
          /\ turn \in {"agent", "programmer"} /\ attention \in BOOLEAN
HostedControlsQuiet ==
    owner \in {"hosted", "hostedSuspended"} =>
        (turn = "agent" /\ ~attention)
Status == CASE owner = "hosted" -> "chat ready"
            [] owner = "hostedSuspended" -> "chat suspended"
            [] OTHER -> "pair"
HostedStatusAccurate ==
    /\ (owner = "hosted" => Status = "chat ready")
    /\ (owner = "hostedSuspended" => Status = "chat suspended")
ExternalHandback ==
    (owner = "external" /\ turn = "programmer") ~> (turn = "agent")
================================================================================
