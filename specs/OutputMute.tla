---- MODULE OutputMute ---------------------------------------------------------
EXTENDS Integers, TLC

CONSTANTS MaxGeneration
VARIABLES generation, pending, retiring, enabled, manual, muted, checked,
                              wanted, playing, disposed
vars == <<generation, pending, retiring, enabled, manual, muted, checked,
                              wanted, playing, disposed>>

Init == /\ generation = 0 /\ pending = -1 /\ retiring = FALSE /\ enabled =
                              TRUE /\ manual = FALSE
        /\ muted = FALSE /\ checked = FALSE /\ wanted = FALSE /\ playing =
            FALSE /\ disposed = FALSE
TypeOK == /\ generation \in 0..MaxGeneration
          /\ pending \in {-1} \cup (0..MaxGeneration)
          /\ retiring \in BOOLEAN /\ enabled \in BOOLEAN /\ manual \in BOOLEAN
              /\ muted \in BOOLEAN /\ checked \in BOOLEAN
          /\ wanted \in BOOLEAN /\ playing \in BOOLEAN /\ disposed \in BOOLEAN
Start == /\ ~disposed /\ ~wanted /\ wanted' = TRUE /\ playing' = (checked /\
                              ~manual /\ ~muted)
         /\ UNCHANGED <<generation, pending, retiring, enabled, manual, muted,
             checked, disposed>>
Cancel == /\ wanted /\ wanted' = FALSE /\ playing' = FALSE
          /\ UNCHANGED <<generation, pending, retiring, enabled, manual,
              muted, checked, disposed>>
ManualPause == /\ ~disposed /\ ~manual /\ manual' = TRUE /\ playing' = FALSE
               /\ UNCHANGED <<generation, pending, retiring, enabled, muted,
                   checked, wanted, disposed>>
ManualResume == /\ ~disposed /\ manual /\ manual' = FALSE
                /\ playing' = (wanted /\ checked /\ ~muted)
                /\ UNCHANGED <<generation, pending, retiring, enabled, muted,
                    checked, wanted, disposed>>
Request == /\ ~disposed /\ enabled /\ wanted /\ pending = -1 /\ pending' =
                              generation
           /\ UNCHANGED <<generation, retiring, enabled, manual, muted,
               checked, wanted, playing, disposed>>
Select(same) == /\ ~disposed /\ generation < MaxGeneration
                /\ generation' = generation + 1 /\ muted' = IF same THEN muted
                    ELSE FALSE
                /\ checked' = ~enabled /\ playing' = (wanted /\ ~enabled /\
                    ~manual /\ ~muted')
                /\ UNCHANGED <<pending, retiring, enabled, manual, wanted,
                    disposed>>
Toggle == /\ ~disposed /\ generation < MaxGeneration /\ enabled' = ~enabled
          /\ generation' = generation + 1 /\ muted' = FALSE /\ checked' =
              enabled
          /\ playing' = (wanted /\ enabled /\ ~manual)
          /\ UNCHANGED <<pending, retiring, manual, wanted, disposed>>
Suspend == /\ ~disposed /\ ~wanted /\ generation < MaxGeneration
           /\ generation' = generation + 1
           /\ UNCHANGED <<pending, retiring, enabled, manual, muted, checked,
               wanted, playing, disposed>>
Complete(value) == /\ pending # -1 /\ ~retiring /\ retiring' = TRUE
                   /\ IF ~disposed /\ pending = generation
                         THEN /\ muted' = value
                              /\ checked' = TRUE
                              /\ playing' = (wanted /\ ~manual /\ ~value)
                         ELSE UNCHANGED <<muted, checked, playing>>
                   /\ UNCHANGED <<generation, pending, enabled, manual,
                       wanted, disposed>>
Event(value) == /\ pending # -1 /\ ~retiring /\ ~disposed /\ pending =
                              generation
                /\ muted' = value /\ checked' = TRUE /\ playing' = (wanted /\
                    ~manual /\ ~value)
                /\ UNCHANGED <<generation, pending, retiring, enabled, manual,
                    wanted, disposed>>
Timeout == /\ pending # -1 /\ ~retiring /\ retiring' = TRUE
           /\ IF ~disposed /\ pending = generation /\ ~checked
                 THEN /\ checked' = TRUE
                      /\ playing' = (wanted /\ ~manual /\ ~muted)
                 ELSE UNCHANGED <<checked, playing>>
           /\ UNCHANGED <<generation, pending, enabled, manual, muted, wanted,
               disposed>>
Close == /\ pending # -1 /\ retiring /\ pending' = -1 /\ retiring' = FALSE
         /\ UNCHANGED <<generation, enabled, manual, muted, checked, wanted,
             playing, disposed>>
Dispose == /\ ~disposed /\ disposed' = TRUE /\ playing' = FALSE
           /\ UNCHANGED <<generation, pending, retiring, enabled, manual,
               muted, checked, wanted>>
Next == Start \/ Cancel \/ ManualPause \/ ManualResume \/ Request \/
        Select(TRUE) \/ Select(FALSE) \/ Toggle \/ Suspend \/ Event(TRUE) \/
        Event(FALSE) \/ Complete(TRUE) \/ Complete(FALSE) \/ Timeout \/ Close \/
        Dispose
Spec == Init /\ [][Next]_vars /\ WF_vars(Request) /\ WF_vars(Event(TRUE) \/
        Event(FALSE) \/ Timeout) /\ WF_vars(Close)
PauseSafety == (manual \/ muted \/ ~checked \/ disposed) => ~playing
ReadyProgress == (wanted /\ checked /\ ~manual /\ ~muted /\ ~disposed) =>
                              playing
NoUnwantedPlayback == playing => wanted
RetirementOwned == retiring => pending # -1
MuteProgress == [](retiring => <> (pending = -1))
InitialObservation == []((~disposed /\ wanted /\ enabled /\ ~checked) => <>
                              (checked \/ disposed \/ ~enabled \/ ~wanted))
NoIdleRequest == [][~wanted /\ pending = -1 /\ pending' # -1 => FALSE]_vars
SameRouteRetains == [][Select(TRUE) /\ muted => muted']_vars
CurrentOnly == [][pending # -1 /\ (disposed \/ pending # generation) /\
                              ~retiring /\ retiring'
                  => /\ muted' = muted /\ checked' = checked /\ playing' =
                      playing]_vars
================================================================================
