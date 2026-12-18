---- MODULE WorkerActivityView -------------------------------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxEvents, GuardActivity, GuardOutput, GuardEmpty, GuardLabel,
          GuardPair, EnableProgress
VARIABLES history, displayed, pair, guidance
vars == <<history, displayed, pair, guidance>>
Kinds == {"started", "progress", "editing", "batchDone", "completed",
          "stopped", "output"}
Label(kind) == IF kind = "output" THEN "message" ELSE "activity"
Project(events) == [i \in 1..Len(events) |-> <<Label(events[i]), events[i]>>]

Init == /\ history = <<>> /\ displayed = <<>> /\ pair = <<>>
        /\ guidance = TRUE

Publish(kind) ==
    /\ EnableProgress /\ kind \in Kinds /\ Len(history) < MaxEvents
    /\ history' = Append(history, kind)
    /\ displayed' =
        IF (kind = "output" /\ GuardOutput) \/
           (kind # "output" /\ GuardActivity)
        THEN Append(displayed, <<IF GuardLabel THEN Label(kind) ELSE "message",
                                  kind>>)
        ELSE displayed
    /\ pair' = IF kind = "output" /\ GuardPair THEN pair ELSE Append(pair, kind)
    /\ guidance' = IF GuardEmpty THEN FALSE ELSE guidance

Reload ==
    /\ displayed' = Project(history)
    /\ guidance' = (history = <<>>)
    /\ UNCHANGED <<history, pair>>

Next == Reload \/ (\E kind \in Kinds: Publish(kind))
Spec == Init /\ [][Next]_vars /\ WF_vars(\E kind \in Kinds: Publish(kind))

TypeOK == /\ history \in Seq(Kinds)
          /\ displayed \in Seq({"activity", "message"} \X Kinds)
          /\ pair \in Seq(Kinds) /\ guidance \in BOOLEAN
AllVisible == displayed = Project(history)
OutputNotActivity == \A i \in 1..Len(displayed):
    (displayed[i][2] = "output") <=> (displayed[i][1] = "message")
EmptyTruth == guidance <=> (history = <<>>)
NoOutputInPair == \A i \in 1..Len(pair): pair[i] # "output"
SomeActivity == <> (Len(history) > 0)
================================================================================
