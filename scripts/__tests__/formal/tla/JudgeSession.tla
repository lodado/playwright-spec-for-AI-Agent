--------------------------- MODULE JudgeSession ---------------------------
(***************************************************************************)
(* One judge run with the claude or codex adapter, from its first browser  *)
(* to its last cleanup: account-state detection, then one AI session per   *)
(* test, each in a browser of its own, with retries and with a signal that *)
(* may arrive at any moment.                                               *)
(*                                                                         *)
(* Each action names the code it stands for. Files are under scripts/.     *)
(* The seven Boolean constants switch off one safeguard each; every one of *)
(* them must then produce a counterexample (see check.mjs).                *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxSessions,        \* AI sessions that judge a test
  EnvBudget,          \* retries after an environment error (judgment.mjs RETRY_BUDGET)
  AnswerBudget,       \* retries after an answer that is not usable
  RunnerCleansUp,     \* FALSE: the CLI process cleans up after itself, as the example wrapper does
  DetectInBrowser,    \* FALSE: detection gets no runner browser, as before this change
  GuardsWhileRunning, \* FALSE: writes are only found in the recording afterwards
  CloseBeforeNext,    \* FALSE: the detection browser stays open while the next one opens
  StopIsRemembered,   \* FALSE: only the running CLI reacts to a signal
  EvidencePerAttempt, \* FALSE: a retry keeps the checkpoints of the attempt before it
  StopBeatsVerdict    \* FALSE: a signal during the last cleanup is forgotten

VARIABLES
  setup,      \* what this run is: [detect, public, readOnly, sessions]
  pc,         \* where the runner is
  stage,      \* 0 while detecting, otherwise the number of the test session
  attempt,    \* counts agent sessions over the whole run
  used,       \* retries spent on this session: [env, answer]
  browsers,   \* open runner browsers: [stage, profile]
  server,     \* the checkpoint server listens
  folder,     \* the workspace folder exists
  daemon,     \* an agent-browser daemon runs
  cli,        \* the AI CLI runs
  result,     \* how the current attempt ended
  killed,     \* the CLI was killed instead of ending by itself
  claim,      \* the agent claims a pass
  shots,      \* checkpoints in the evidence of the current attempt
  captured,   \* history: attempts during which a checkpoint was taken
  verdicts,   \* per test session: [status, attempt]
  signal,     \* "none", "int" (Ctrl+C) or "term" (SIGTERM, SIGHUP)
  stopped,    \* the run remembers the signal
  late,       \* history: an agent was started after the signal
  wrote,      \* history: a write reached staging in a read-only run
  outcome     \* "running", "judged", "failed" or "interrupted"

vars == <<setup, pc, stage, attempt, used, browsers, server, folder, daemon, cli, result, killed,
          claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

Stages == 1..MaxSessions
MaxAttempts == 1 + MaxSessions * (1 + EnvBudget + AnswerBudget)
NoVerdict == [status |-> "none", attempt |-> 0]
Profile == IF setup.public THEN "temporary" ELSE "login"
Running == outcome = "running"
Steps == {"start", "open", "prepare", "serve", "space", "attach", "run", "unspace", "unserve", "close", "next", "end"}

TypeOK ==
  /\ setup \in [detect: BOOLEAN, public: BOOLEAN, readOnly: BOOLEAN, sessions: Stages]
  /\ pc \in Steps
  /\ stage \in 0..MaxSessions
  /\ attempt \in 0..MaxAttempts
  /\ used \in [env: 0..EnvBudget, answer: 0..AnswerBudget]
  /\ browsers \subseteq [stage: 0..MaxSessions, profile: {"login", "temporary"}]
  /\ {server, folder, daemon, cli, killed, claim, stopped, late, wrote} \subseteq BOOLEAN
  /\ result \in {"none", "answer", "unusable", "environment", "defect", "interrupted"}
  /\ shots \subseteq 1..MaxAttempts
  /\ captured \subseteq 1..MaxAttempts
  /\ verdicts \in [Stages -> [status: {"none", "pass", "manual_review"}, attempt: 0..MaxAttempts]]
  /\ signal \in {"none", "int", "term"}
  /\ outcome \in {"running", "judged", "failed", "interrupted"}

Init ==
  /\ setup \in [detect: BOOLEAN, public: BOOLEAN, readOnly: BOOLEAN, sessions: Stages]
  /\ pc = "start" /\ stage = 0 /\ attempt = 0
  /\ used = [env |-> 0, answer |-> 0]
  /\ browsers = {} /\ server = FALSE /\ folder = FALSE /\ daemon = FALSE /\ cli = FALSE
  /\ result = "none" /\ killed = FALSE /\ claim = FALSE
  /\ shots = {} /\ captured = {}
  /\ verdicts = [s \in Stages |-> NoVerdict]
  /\ signal = "none" /\ stopped = FALSE /\ late = FALSE /\ wrote = FALSE
  /\ outcome = "running"

(* A new attempt starts with an empty result and the evidence of its own browser only. *)
Enter(s) ==
  /\ pc' = "open"
  /\ stage' = s
  /\ attempt' = attempt + 1
  /\ result' = "none" /\ killed' = FALSE /\ claim' = FALSE
  /\ shots' = IF EvidencePerAttempt THEN {} ELSE shots

(* run-hermes-page-judge.mjs judgeInSession: detection first when there is a state to choose. *)
Begin ==
  /\ Running /\ pc = "start"
  /\ Enter(IF setup.detect THEN 0 ELSE 1)
  /\ UNCHANGED <<setup, used, browsers, server, folder, daemon, cli, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* judge-agent-session.mjs runAgentInBrowser: the first throwIfAborted. *)
RefuseToOpen ==
  /\ Running /\ pc = "open" /\ stopped
  /\ result' = "interrupted" /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, daemon, cli, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* judge-agent-session.mjs openRunnerBrowser. *)
OpenBrowser ==
  /\ Running /\ pc = "open" /\ ~stopped
  /\ browsers' = IF stage = 0 /\ ~DetectInBrowser THEN browsers
                 ELSE browsers \cup {[stage |-> stage, profile |-> Profile]}
  /\ pc' = "prepare"
  /\ UNCHANGED <<setup, stage, attempt, used, server, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* A stopped run reports the stop whatever failed: the catch of runAgentInBrowser. A "defect" is
   an error that is nobody's environment and is never retried. *)
Failure == IF stopped THEN {"interrupted"} ELSE {"environment", "defect"}

LaunchFails ==
  /\ Running /\ pc = "open"
  /\ result' \in Failure /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, daemon, cli, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-session.mjs launchIntoProfile: the browser is open while cookies, request guards
   and the trace are set up. A failure there closes it. *)
Prepare ==
  /\ Running /\ pc = "prepare"
  /\ pc' = "serve"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

PrepareFails ==
  /\ Running /\ pc = "prepare"
  /\ browsers' = {b \in browsers : b.stage # stage}
  /\ result' \in Failure /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, attempt, used, server, folder, daemon, cli, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-tools.mjs startQaBrowserTools: only a session that judges a test files checkpoints. *)
StartServer ==
  /\ Running /\ pc = "serve"
  /\ server' = (stage > 0)
  /\ pc' = "space"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* runAgentInBrowser's second throwIfAborted, then agent-workspace.mjs openAgentWorkspace. No
   event can come between the two: both run before the process returns to its event loop. *)
OpenWorkspace ==
  /\ Running /\ pc = "space"
  /\ IF stopped
       THEN result' = "interrupted" /\ pc' = "unserve" /\ folder' = FALSE
       ELSE result' = result /\ pc' = "attach" /\ folder' = TRUE
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, daemon, cli, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

HasBrowser == \E b \in browsers : b.stage = stage

(* agent-workspace.mjs attachBrowser, then cli-agent-runner.mjs starts the CLI. *)
StartAgent ==
  /\ Running /\ pc = "attach"
  /\ HasBrowser \/ (stage = 0 /\ ~DetectInBrowser)
  /\ daemon' = HasBrowser
  /\ cli' = TRUE /\ late' = (late \/ signal # "none")
  /\ pc' = "run"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, result, killed, claim, shots, captured, verdicts, signal, stopped, wrote, outcome>>

(* The daemon may already run when the attempt to attach fails. *)
AttachFails ==
  /\ Running /\ pc = "attach"
  /\ daemon' \in BOOLEAN
  /\ result' = "environment" /\ killed' = TRUE /\ pc' = "unspace"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, cli, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* ---- What the agent may do while it runs ---- *)

(* qa-browser-tools.mjs, action "capture". *)
Checkpoint ==
  /\ Running /\ cli /\ server /\ HasBrowser
  /\ shots' = shots \cup {attempt}
  /\ captured' = captured \cup {attempt}
  /\ UNCHANGED <<setup, pc, stage, attempt, used, browsers, server, folder, daemon, cli, result, killed, claim, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-session.mjs: with blockMutations the request is aborted before it leaves the browser. *)
TryToWrite ==
  /\ Running /\ cli /\ HasBrowser /\ setup.readOnly
  /\ wrote' = (wrote \/ ~GuardsWhileRunning)
  /\ UNCHANGED <<setup, pc, stage, attempt, used, browsers, server, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, outcome>>

(* ---- How the CLI ends: cli-agent-runner.mjs runProcess, agent-output.mjs finalizeAgentRun ---- *)

CliEnds(how, byForce) ==
  /\ Running /\ pc = "run" /\ cli
  /\ cli' = FALSE /\ result' = how /\ killed' = byForce /\ pc' = "unspace"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, folder, daemon, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

Answers == CliEnds("answer", FALSE) /\ claim' \in BOOLEAN
AnswersBadly == CliEnds("unusable", FALSE) /\ UNCHANGED claim
Crashes == CliEnds("environment", FALSE) /\ UNCHANGED claim
TimesOut == CliEnds("environment", TRUE) /\ UNCHANGED claim

(* ---- Cleanup ---- *)

(* agent-workspace.mjs close, in the finally of cli-agent-runner.mjs inWorkspace. *)
CloseWorkspace ==
  /\ Running /\ pc = "unspace"
  /\ LET cleaned == RunnerCleansUp \/ ~killed
     IN /\ daemon' = (daemon /\ ~cleaned)
        /\ folder' = (folder /\ ~cleaned)
  /\ pc' = "unserve"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* The finally of runAgentInBrowser: browserTools.close, then session.close. A failure of a
   stopped run is reported as the stop. *)
StopServer ==
  /\ Running /\ pc = "unserve"
  /\ server' = FALSE
  /\ result' = IF stopped /\ result # "answer" THEN "interrupted" ELSE result
  /\ pc' = "close"
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, folder, daemon, cli, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

CloseBrowser ==
  /\ Running /\ pc = "close"
  /\ browsers' = IF stage = 0 /\ ~CloseBeforeNext THEN browsers
                 ELSE {b \in browsers : b.stage # stage}
  /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, attempt, used, server, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* ---- What comes next ---- *)

Finish(how) ==
  /\ pc' = "end" /\ outcome' = how
  /\ browsers' = IF CloseBeforeNext THEN browsers ELSE {}
  /\ UNCHANGED <<stage, attempt, result, killed, claim, shots>>

(* judge-verdict.mjs: a claimed pass stands only on a checkpoint of the same attempt. *)
Verdict == [status |-> IF claim /\ shots # {} THEN "pass" ELSE "manual_review", attempt |-> attempt]

(* judgment.mjs executeWithRetries; detection is never retried, its failure means "judge every state". *)
Next_ ==
  /\ Running /\ pc = "next"
  /\ CASE result = "interrupted" ->
            Finish("interrupted") /\ UNCHANGED <<used, verdicts>>
       [] stage = 0 /\ result # "interrupted" ->
            Enter(1) /\ UNCHANGED <<used, verdicts, browsers, outcome>>
       [] stage > 0 /\ result = "answer" ->
            /\ verdicts' = [verdicts EXCEPT ![stage] = Verdict]
            /\ used' = [env |-> 0, answer |-> 0]
            /\ IF stage < setup.sessions
                 THEN Enter(stage + 1) /\ UNCHANGED <<browsers, outcome>>
                 \* judge-agent-session.mjs untilStopped looks at the signal once more.
                 ELSE Finish(IF stopped /\ StopBeatsVerdict THEN "interrupted" ELSE "judged")
       [] stage > 0 /\ result = "defect" ->
            Finish("failed") /\ UNCHANGED <<used, verdicts>>
       [] stage > 0 /\ result = "environment" ->
            /\ UNCHANGED verdicts
            /\ IF used.env < EnvBudget
                 THEN used' = [used EXCEPT !.env = @ + 1] /\ Enter(stage) /\ UNCHANGED <<browsers, outcome>>
                 ELSE Finish("failed") /\ UNCHANGED used
       [] stage > 0 /\ result = "unusable" ->
            /\ UNCHANGED verdicts
            /\ IF used.answer < AnswerBudget
                 THEN used' = [used EXCEPT !.answer = @ + 1] /\ Enter(stage) /\ UNCHANGED <<browsers, outcome>>
                 ELSE Finish("failed") /\ UNCHANGED used
  /\ UNCHANGED <<setup, server, folder, daemon, cli, captured, signal, stopped, late, wrote>>

(* ---- A signal, at any moment ---- *)

(* The handlers run in one go: judge-agent-session.mjs untilStopped remembers the signal, and
   while a workspace is open cli-agent-runner.mjs onSignal kills the CLI and closes it. *)
SignalArrives ==
  /\ Running /\ signal = "none" /\ pc # "start"
  /\ signal' \in {"int", "term"}
  /\ stopped' = StopIsRemembered
  /\ IF folder
       THEN /\ cli' = FALSE
            /\ killed' = TRUE
            /\ daemon' = (daemon /\ ~RunnerCleansUp)
            /\ folder' = ~RunnerCleansUp
            /\ IF pc \in {"attach", "run"}
                 THEN result' = "interrupted" /\ pc' = "unspace"
                 ELSE UNCHANGED <<result, pc>>
       ELSE UNCHANGED <<cli, killed, daemon, folder, result, pc>>
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, server, claim, shots, captured, verdicts, late, wrote, outcome>>

(* Playwright's own handler closes every browser it launched, after ours have run. *)
PlaywrightCloses ==
  /\ Running /\ signal # "none" /\ browsers # {}
  /\ browsers' = {}
  /\ UNCHANGED <<setup, pc, stage, attempt, used, server, folder, daemon, cli, result, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote, outcome>>

(* On Ctrl+C Playwright then ends the process, if it had a browser open. The exit handlers of
   cli-agent-runner.mjs and qa-browser-session.mjs release what is left. *)
ProcessExits ==
  /\ Running /\ signal = "int" /\ browsers = {} /\ pc \in {"open", "prepare", "serve", "space", "attach", "unspace", "unserve", "close"}
  /\ pc' = "end" /\ outcome' = "interrupted" /\ result' = "interrupted"
  /\ cli' = FALSE /\ server' = FALSE
  /\ daemon' = (daemon /\ ~RunnerCleansUp)
  /\ folder' = (folder /\ ~RunnerCleansUp)
  /\ UNCHANGED <<setup, stage, attempt, used, browsers, killed, claim, shots, captured, verdicts, signal, stopped, late, wrote>>

Terminated == ~Running /\ UNCHANGED vars

RunnerStep ==
  \/ Begin \/ RefuseToOpen \/ OpenBrowser \/ LaunchFails \/ Prepare \/ PrepareFails \/ StartServer \/ OpenWorkspace
  \/ StartAgent \/ AttachFails \/ CloseWorkspace \/ StopServer \/ CloseBrowser \/ Next_
CliEnd == Answers \/ AnswersBadly \/ Crashes \/ TimesOut
AgentActs == Checkpoint \/ TryToWrite

Next == RunnerStep \/ CliEnd \/ AgentActs \/ SignalArrives \/ PlaywrightCloses \/ ProcessExits \/ Terminated

(* Assumptions for "every run ends": the runner keeps taking steps, and a CLI that does nothing
   is ended by its timeout. Nothing is assumed about the agent, or about signals. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(RunnerStep) /\ WF_vars(CliEnd)

-----------------------------------------------------------------------------
(* Requirements *)

NoLeak == ~Running => browsers = {} /\ ~server /\ ~folder /\ ~daemon /\ ~cli

OneProfileHolder == Cardinality({b \in browsers : b.profile = "login"}) <= 1

BrowseNeedsBrowser == (cli /\ signal = "none") => HasBrowser

NoWriteOnReadOnly == ~wrote

PassNeedsOwnEvidence == \A s \in Stages : verdicts[s].status = "pass" => verdicts[s].attempt \in captured

RetryBound == used.env <= EnvBudget /\ used.answer <= AnswerBudget /\ attempt <= MaxAttempts

StopIsFinal == ~late

StoppedIsNotJudged == outcome = "judged" => signal = "none"

JudgedMeansEveryTest == outcome = "judged" => \A s \in 1..setup.sessions : verdicts[s].status # "none"

EventuallyEnds == <>(~Running)

-----------------------------------------------------------------------------
(* Not requirements: each is false, and its counterexample shows that the model reaches the case. *)

NeverPasses == \A s \in Stages : verdicts[s].status # "pass"
NeverJudgesTwoTests == ~(outcome = "judged" /\ setup.sessions = 2 /\ setup.detect)
NeverUsesEveryRetry == ~(used.env = EnvBudget /\ used.answer = AnswerBudget /\ cli)
NeverInterruptedWhileRunning == ~(outcome = "interrupted" /\ killed /\ signal = "term")
NeverClaimsWithoutEvidence == ~(result = "answer" /\ claim /\ shots = {} /\ stage > 0)
=============================================================================
