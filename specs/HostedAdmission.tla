---- MODULE HostedAdmission ----------------------------------------------------
\* Hosted ownership covers the active, suspended, and retiring session.
EXTENDS Naturals
VARIABLES owner, stored, call
vars == <<owner, stored, call>>
Init == /\ owner = "none" /\ stored = "none" /\ call = "none"
StartHosted == /\ owner = "none" /\ owner' = "hosted"
               /\ stored' = "hosted" /\ UNCHANGED call
StartExternal == /\ owner = "none" /\ owner' = "external"
                 /\ stored' = "external" /\ UNCHANGED call
ExternalCall == /\ owner = "external" /\ call' = "external"
                /\ UNCHANGED <<owner, stored>>
ClearCall == /\ call # "none" /\ call' = "none" /\ UNCHANGED <<owner, stored>>
Reload == /\ owner \in {"hosted", "external"}
          /\ owner' = IF stored = "hosted"
                        THEN "hostedSuspended" ELSE "externalSuspended"
          /\ call' = "none" /\ UNCHANGED stored
ResumeHosted == /\ owner = "hostedSuspended" /\ owner' = "hosted"
                /\ UNCHANGED <<stored, call>>
ResumeExternal == /\ owner = "externalSuspended" /\ owner' = "external"
                  /\ UNCHANGED <<stored, call>>
Suspend == /\ owner = "hosted" /\ owner' = "suspending"
           /\ call' = "none" /\ UNCHANGED stored
SuspendedAfterClose == /\ owner = "suspending" /\ owner' = "hostedSuspended"
                       /\ UNCHANGED <<stored, call>>
EndDuringSuspend == /\ owner = "suspending" /\ owner' = "retiring"
                    /\ UNCHANGED <<stored, call>>
Retire == /\ owner \in {"hosted", "hostedSuspended"} /\ owner' = "retiring"
          /\ call' = "none" /\ UNCHANGED stored
Closed == /\ owner \in {"retiring", "external", "externalSuspended"}
          /\ owner' = "none" /\ stored' = "none" /\ call' = "none"
StaleRelay == /\ owner \in {"hosted", "hostedSuspended",
                             "suspending", "retiring"}
              /\ UNCHANGED vars
Next == EndDuringSuspend \/ Suspend \/ SuspendedAfterClose \/ StaleRelay
        \/ StartHosted \/ StartExternal \/ ExternalCall \/ ClearCall \/ Reload
        \/ ResumeHosted \/ ResumeExternal \/ Retire \/ Closed
Spec == Init /\ [][Next]_vars /\ WF_vars(Closed) /\ WF_vars(SuspendedAfterClose)
TypeOK == /\ owner \in {"none", "hosted", "hostedSuspended",
                       "suspending", "retiring", "external",
                       "externalSuspended"}
          /\ stored \in {"none", "hosted", "external"}
          /\ call \in {"none", "external"}
HostedExclusive ==
    owner \in {"hosted", "hostedSuspended", "suspending", "retiring"}
        => call = "none"
HostedOwnerHeld == [][(owner \in {"hosted", "hostedSuspended", "suspending"}) =>
    (owner' \in {"hosted", "hostedSuspended", "suspending", "retiring"})]_vars
SuspensionCloses ==
    (owner = "suspending") ~> (owner \in {"hostedSuspended", "none"})
RetirementCloses == (owner = "retiring") ~> (owner = "none")
================================================================================
