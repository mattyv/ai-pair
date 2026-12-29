---- MODULE SaveActive ---------------------------------------------------------
EXTENDS Naturals
CONSTANTS Files, NoFile, SaveDuringRehearsal, StopOnFailure,
          RequireAgentTurn, ForceOverwrite
VARIABLES active, dirty, eligible, turn, phase, stopped, result, saved,
          commands, overwrite, pairEdited
vars == <<active, dirty, eligible, turn, phase, stopped, result, saved,
          commands, overwrite, pairEdited>>
TypeOK ==
    /\ active \in Files \cup {NoFile}
    /\ dirty \subseteq Files
    /\ eligible \subseteq Files
    /\ turn \in {"agent", "programmer"}
    /\ phase \in {"rehearsal", "save", "command", "done"}
    /\ stopped \in BOOLEAN
    /\ result \in {"none", "ok", "save_failed", "wrong_turn"}
    /\ saved \subseteq Files
    /\ commands \in 0..1
    /\ overwrite \in BOOLEAN
    /\ pairEdited \subseteq Files
Init ==
    /\ active \in Files \cup {NoFile}
    /\ dirty \subseteq Files
    /\ eligible \subseteq Files
    /\ turn \in {"agent", "programmer"}
    /\ phase = "rehearsal"
    /\ stopped = FALSE
    /\ result = "none"
    /\ saved = {}
    /\ commands = 0
    /\ overwrite = FALSE
    /\ pairEdited \subseteq Files

\* Rehearsal validates the action without invoking the editor.
Rehearse ==
    /\ phase = "rehearsal"
    /\ phase' = "save"
    /\ saved' = IF SaveDuringRehearsal THEN eligible ELSE saved
    /\ UNCHANGED <<active, dirty, eligible, turn, stopped, result, commands,
                   overwrite, pairEdited>>

\* Active selection and programmer edits may change before playback.
ChooseActive(file) ==
    /\ phase = "save"
    /\ active' = file
    /\ UNCHANGED <<dirty, eligible, turn, phase, stopped, result, saved,
                   commands, overwrite, pairEdited>>
ProgrammerEdit(file) ==
    /\ phase = "save"
    /\ dirty' = dirty \cup {file}
    /\ UNCHANGED <<active, eligible, turn, phase, stopped, result, saved,
                   commands, overwrite, pairEdited>>

\* Clean eligible documents succeed without a write; a dirty save can fail.
Save(success) ==
    /\ phase = "save"
    /\ LET allowed == turn = "agent" \/ ~RequireAgentTurn
           available == active \in eligible
           ok == allowed /\ available /\ (active \notin dirty \/ success)
       IN /\ result' = IF ~allowed THEN "wrong_turn"
                       ELSE IF ok THEN "ok" ELSE "save_failed"
          /\ stopped' = (~ok /\ StopOnFailure)
          /\ phase' = IF ~ok /\ StopOnFailure THEN "done" ELSE "command"
          /\ saved' = IF ok /\ active \in dirty THEN saved \cup {active}
                      ELSE saved
          /\ dirty' = IF ok THEN dirty \ {active} ELSE dirty
          /\ overwrite' = (ForceOverwrite /\ available /\ ~success)
    /\ UNCHANGED <<active, eligible, turn, commands, pairEdited>>
Command ==
    /\ phase = "command"
    /\ commands' = commands + 1
    /\ phase' = "done"
    /\ UNCHANGED <<active, dirty, eligible, turn, stopped, result, saved,
                   overwrite, pairEdited>>
\* Existing end-of-batch autosave remains limited to Pair-edited files.
AutosavedFiles ==
    pairEdited \ (IF result = "save_failed" THEN {active} ELSE {})

AutoSave ==
    /\ phase = "done"
    /\ AutosavedFiles # {}
    /\ saved' = saved \cup AutosavedFiles
    /\ dirty' = dirty \ AutosavedFiles
    /\ pairEdited' = {}
    /\ UNCHANGED <<active, eligible, turn, phase, stopped, result, commands,
                   overwrite>>
Next == Rehearse \/ (\E f \in Files \cup {NoFile} : ChooseActive(f))
        \/ (\E f \in Files : ProgrammerEdit(f))
        \/ (\E success \in BOOLEAN : Save(success)) \/ Command \/ AutoSave
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Rehearse) /\ WF_vars(Save(TRUE))
            /\ WF_vars(Save(FALSE)) /\ WF_vars(Command)
Finishes == <> (phase = "done")

NoRehearsalEffects == [][Rehearse => saved' = saved]_vars
AgentTurnOnly ==
    [][Save(TRUE) /\ turn # "agent" => result' = "wrong_turn"]_vars
ActiveOnly == [][Save(TRUE) => saved' \subseteq saved \cup {active}]_vars
CleanNoOp == [][Save(TRUE) /\ active \in eligible /\ active \notin dirty
                => saved' = saved]_vars
FailureStops ==
    result = "save_failed" => stopped /\ phase = "done" /\ commands = 0
NoOverwrite == ~overwrite
SavesDirtyActive == [][Save(TRUE) /\ turn = "agent" /\ active \in eligible
                      /\ active \in dirty => active \in saved']_vars
AutoSavePairEdits == [][AutoSave => AutosavedFiles \subseteq saved']_vars
NoRetry == result = "save_failed" => active \notin saved
================================================================================
