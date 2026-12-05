---- MODULE ScrollPause --------------------------------------------------------
EXTENDS Naturals
VARIABLES enabled, paused, cause
vars == <<enabled, paused, cause>>
TypeOK == /\ enabled \in BOOLEAN
          /\ paused \in BOOLEAN
          /\ cause \in {"none", "scroll", "file"}

Init == /\ enabled = TRUE /\ paused = FALSE /\ cause = "none"
Set(value) == /\ enabled' = value /\ cause' = "none" /\ UNCHANGED paused
Scroll == /\ paused' = enabled /\ cause' = "scroll" /\ UNCHANGED enabled
SwitchFile == /\ paused' = TRUE /\ cause' = "file" /\ UNCHANGED enabled
Next == (\E value \in BOOLEAN : Set(value)) \/ Scroll \/ SwitchFile
Spec == Init /\ [][Next]_vars
ScrollMatchesSetting == cause = "scroll" => paused = enabled
FileAlwaysPauses == cause = "file" => paused
================================================================================
