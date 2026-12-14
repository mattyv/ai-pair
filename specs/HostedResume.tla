---- MODULE HostedResume -------------------------------------------------------
\* Hosted admission uses the workspace captured when the host was activated.
EXTENDS Naturals
VARIABLES phase, provider, root, ref, resumed, capturedWorkspace,
          currentWorkspace
vars == <<phase, provider, root, ref, resumed, capturedWorkspace,
          currentWorkspace>>
Init == /\ phase \in {"idle", "suspended"}
        /\ provider = "codex" /\ root = "workspace" /\ ref = "thread"
        /\ resumed = <<"none", "none", "none">>
        /\ capturedWorkspace \in BOOLEAN
        /\ currentWorkspace = capturedWorkspace
Start == /\ phase = "idle" /\ capturedWorkspace
         /\ phase' = "ready" /\ resumed' = <<"fresh", "workspace", "thread">>
         /\ UNCHANGED <<provider, root, ref, capturedWorkspace,
                         currentWorkspace>>
Resume(p, w, r) == /\ phase = "suspended" /\ capturedWorkspace
                    /\ p = provider /\ w = root /\ r = ref
                    /\ phase' = "ready" /\ resumed' = <<p, w, r>>
                    /\ UNCHANGED <<provider, root, ref, capturedWorkspace,
                                    currentWorkspace>>
AddWorkspace == /\ ~currentWorkspace /\ currentWorkspace' = TRUE
                /\ UNCHANGED <<phase, provider, root, ref, resumed,
                                capturedWorkspace>>
Next == Start \/ AddWorkspace \/
        (\E p \in {"codex", "other"}, w \in {"workspace", "other"},
            r \in {"thread", "other", "none"}: Resume(p, w, r))
Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(Start)
        /\ WF_vars(Resume("codex", "workspace", "thread"))
TypeOK == /\ phase \in {"idle", "suspended", "ready"}
          /\ provider \in {"codex", "other"}
          /\ root \in {"workspace", "other"}
          /\ ref \in {"thread", "other", "none"}
          /\ capturedWorkspace \in BOOLEAN /\ currentWorkspace \in BOOLEAN
          /\ IF phase = "ready"
                THEN resumed \in ({"fresh", "codex", "other"} \X
                                  {"workspace", "other"} \X
                                  {"thread", "other", "none"})
                ELSE resumed = <<"none", "none", "none">>
SameBinding == phase = "ready" =>
               resumed = <<"fresh", "workspace", "thread">> \/
               resumed = <<provider, root, ref>>
WorkspaceRequired == phase = "ready" => capturedWorkspace
ResumeProgress == (phase = "suspended" /\ capturedWorkspace) ~>
                  (phase = "ready")
StartProgress == (phase = "idle" /\ capturedWorkspace) ~> (phase = "ready")
================================================================================
