------------------------- MODULE JudgeSessionTrace -------------------------
(* Is a recorded run of the real code a behaviour of JudgeSession?          *)
(* `Kind` is what the run was started for, and `Trace` what record-runs.mjs *)
(* saw from outside, one entry per change. The model may take steps nobody  *)
(* can see in between. TLC reports `NotYetReplayed` as violated exactly     *)
(* when it can follow the whole trace.                                      *)
EXTENDS JudgeSession, Sequences, RecordedRun

VARIABLES seen, agents

Profiles(open) == {b.profile : b \in open}

(* How many tests the run was about shows once it has a verdict. *)
Look(open, srv, dir, count, how, tests) ==
  [browsers |-> Profiles(open), server |-> srv, workspace |-> dir, agents |-> count, outcome |-> how,
   chosen |-> IF how \in {"judged", "kept"} THEN Cardinality(tests) ELSE 0]

Now == Look(browsers, server, folder, agents, outcome, chosen)

TraceInit == Init /\ setup = Kind /\ seen = 1 /\ agents = 0 /\ Now = Trace[1]

TraceNext ==
  /\ Next
  /\ agents' = IF cli' /\ ~cli THEN agents + 1 ELSE agents
  /\ IF Now' = Now
       THEN seen' = seen
       ELSE seen < Len(Trace) /\ Now' = Trace[seen + 1] /\ seen' = seen + 1

TraceSpec == TraceInit /\ [][TraceNext]_<<vars, seen, agents>>

NotYetReplayed == seen < Len(Trace)
=============================================================================
