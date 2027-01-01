--------------------------- MODULE JudgeSession ---------------------------
(***************************************************************************)
(* One judge run with the claude or codex adapter, from its first browser  *)
(* to its last cleanup: the survey of the account, which decides what      *)
(* tests are judged, then one AI session per test, each in a browser of    *)
(* its own, with retries and with a signal that may arrive at any moment.  *)
(* A run may also keep the last verdict instead of judging again.          *)
(*                                                                         *)
(* Each action names the code it stands for. Files are under scripts/.     *)
(* The ten Boolean constants switch off one safeguard each; every one of   *)
(* them must then produce a counterexample (see check.mjs).                *)
(*                                                                         *)
(* Not in the model: the page, what an answer says apart from its claim,   *)
(* a test whose own session finds that it does not apply, a read-only test *)
(* in a plan that may write (one guard holds for the whole plan), and the  *)
(* other conditions for keeping a verdict (the same address, sentences and *)
(* account, and nothing forbidden seen on the way).                        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxTests,           \* tests on the page
  EnvBudget,          \* retries after an environment error (judgment.mjs executeWithRetries)
  AnswerBudget,       \* retries after an answer that is not usable
  RunnerCleansUp,     \* FALSE: the CLI process cleans up after itself, as the example wrapper does
  SurveyInBrowser,    \* FALSE: the survey gets no runner browser
  GuardsWhileRunning, \* FALSE: writes are only found in the recording afterwards
  SurveyReadOnly,     \* FALSE: the survey may write where the tests may
  ProofToLeaveOut,    \* FALSE: a test is left out because the agent says so
  EmptyIsNoPass,      \* FALSE: an account that no test fits has passed every test that fits it
  CloseBeforeNext,    \* FALSE: the survey's browser stays open while the next one opens
  StopIsRemembered,   \* FALSE: only the running CLI reacts to a signal
  EvidencePerAttempt, \* FALSE: a retry keeps the captures of the attempt before it
  StopBeatsVerdict    \* FALSE: a signal during the last cleanup is forgotten

VARIABLES
  setup,      \* what this run is: [survey, public, readOnly, tests, passed]
  pc,         \* where the runner is
  stage,      \* 0 during the survey, otherwise the test that is judged
  used,       \* retries spent on this session: [env, answer]
  browsers,   \* open runner browsers: [stage, profile]
  server,     \* the server for checkpoints and documents listens
  folder,     \* the workspace folder exists
  daemon,     \* an agent-browser daemon runs
  cli,        \* the AI CLI runs
  result,     \* how the current attempt ended
  killed,     \* the CLI was killed instead of ending by itself
  claim,      \* the agent claims a pass, or during the survey that tests do not fit
  shots,      \* the evidence of the attempt holds a capture
  fresh,      \* history: a capture was taken during this attempt
  chosen,     \* the tests to judge
  unproven,   \* history: tests were left out without a capture of the attempt that said so
  verdicts,   \* per test: [status, own], where own says that the capture is of the same attempt
  signal,     \* "none", "int" (Ctrl+C) or "term" (SIGTERM, SIGHUP)
  stopped,    \* the run remembers the signal
  late,       \* history: an agent was started after the signal
  wrote,      \* history: a write reached staging that was not allowed
  outcome     \* "running", "judged", "kept", "failed" or "interrupted"

vars == <<setup, pc, stage, used, browsers, server, folder, daemon, cli, result, killed, claim,
          shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

Tests == 1..MaxTests
All == 1..setup.tests
NoVerdict == [status |-> "none", own |-> FALSE]
Profile == IF setup.public THEN "temporary" ELSE "login"
Running == outcome = "running"
Steps == {"start", "open", "prepare", "serve", "space", "attach", "run", "unspace", "unserve", "close", "next", "end"}
Setups == {s \in [survey: BOOLEAN, public: BOOLEAN, readOnly: BOOLEAN, tests: Tests, passed: SUBSET Tests] :
             s.passed \subseteq 1..s.tests}

TypeOK ==
  /\ setup \in Setups
  /\ pc \in Steps
  /\ stage \in 0..MaxTests
  /\ used \in [env: Nat, answer: Nat]
  /\ browsers \subseteq [stage: 0..MaxTests, profile: {"login", "temporary"}]
  /\ {server, folder, daemon, cli, killed, claim, shots, fresh, unproven, stopped, late, wrote} \subseteq BOOLEAN
  /\ result \in {"none", "answer", "unusable", "environment", "defect", "interrupted"}
  /\ chosen \subseteq All
  /\ verdicts \in [Tests -> [status: {"none", "pass", "manual_review"}, own: BOOLEAN]]
  /\ signal \in {"none", "int", "term"}
  /\ outcome \in {"running", "judged", "kept", "failed", "interrupted"}

(* `passed` is what the last verdict of the page passed, and {} without one to keep. *)
Init ==
  /\ setup \in Setups
  /\ pc = "start" /\ stage = 0
  /\ used = [env |-> 0, answer |-> 0]
  /\ browsers = {} /\ server = FALSE /\ folder = FALSE /\ daemon = FALSE /\ cli = FALSE
  /\ result = "none" /\ killed = FALSE /\ claim = FALSE /\ shots = FALSE /\ fresh = FALSE
  /\ chosen = All /\ unproven = FALSE
  /\ verdicts = [t \in Tests |-> NoVerdict]
  /\ signal = "none" /\ stopped = FALSE /\ late = FALSE /\ wrote = FALSE
  /\ outcome = "running"

(* A new attempt starts with an empty result and the evidence of its own browser only. *)
Enter(s) ==
  /\ pc' = "open"
  /\ stage' = s
  /\ result' = "none" /\ killed' = FALSE /\ claim' = FALSE /\ fresh' = FALSE
  /\ shots' = (shots /\ ~EvidencePerAttempt)
  /\ UNCHANGED <<browsers, outcome>>

Finish(how) ==
  /\ pc' = "end" /\ outcome' = how
  /\ browsers' = IF CloseBeforeNext THEN browsers ELSE {}
  /\ UNCHANGED <<stage, result, killed, claim, fresh, shots>>

(* judge-agent-session.mjs untilStopped looks at the signal once more before a run counts. *)
FinishUnlessStopped(how) == Finish(IF stopped /\ StopBeatsVerdict THEN "interrupted" ELSE how)

(* judgment.mjs stillAnswers, and judge-verdict.mjs for a run without a check: no test is no pass. *)
IsPassOf(tests, passed) == (tests # {} \/ ~EmptyIsNoPass) /\ tests \subseteq passed

First(tests) == CHOOSE t \in tests : \A other \in tests : t <= other

(* run-hermes-page-judge.mjs judgeInSession, once it is settled which tests the run judges. *)
Proceed(tests) ==
  /\ chosen' = tests
  /\ IF IsPassOf(tests, setup.passed) THEN FinishUnlessStopped("kept")
     ELSE IF tests = {} THEN FinishUnlessStopped("judged")
     ELSE Enter(First(tests))

(* The survey runs when the page has documents for some accounts only. *)
Begin ==
  /\ Running /\ pc = "start"
  /\ IF setup.survey THEN Enter(0) /\ UNCHANGED chosen ELSE Proceed(All)
  /\ UNCHANGED <<setup, used, server, folder, daemon, cli, unproven, verdicts, signal, stopped, late, wrote>>

(* judge-agent-session.mjs runAgentInBrowser: the first throwIfAborted. *)
RefuseToOpen ==
  /\ Running /\ pc = "open" /\ stopped
  /\ result' = "interrupted" /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* judge-agent-session.mjs openRunnerBrowser. *)
OpenBrowser ==
  /\ Running /\ pc = "open" /\ ~stopped
  /\ browsers' = IF stage = 0 /\ ~SurveyInBrowser THEN browsers
                 ELSE browsers \cup {[stage |-> stage, profile |-> Profile]}
  /\ pc' = "prepare"
  /\ UNCHANGED <<setup, stage, used, server, folder, daemon, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* A stopped run reports the stop whatever failed: the catch of runAgentInBrowser. A "defect" is
   an error that is never retried: a bug, or something that only a person can mend, such as a
   program that is not installed (errors.mjs, lasting). *)
Failure == IF stopped THEN {"interrupted"} ELSE {"environment", "defect"}

LaunchFails ==
  /\ Running /\ pc = "open"
  /\ result' \in Failure /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-session.mjs launchIntoProfile: the browser is open while cookies, request guards
   and the trace are set up. A failure there closes it. *)
Prepare ==
  /\ Running /\ pc = "prepare"
  /\ pc' = "serve"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, daemon, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

PrepareFails ==
  /\ Running /\ pc = "prepare"
  /\ browsers' = {b \in browsers : b.stage # stage}
  /\ result' \in Failure /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, used, server, folder, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

HasBrowser == \E b \in browsers : b.stage = stage

(* qa-browser-tools.mjs startQaBrowserTools. Without a browser of its own a session has no tools. *)
StartServer ==
  /\ Running /\ pc = "serve"
  /\ server' = (stage # 0 \/ SurveyInBrowser)
  /\ pc' = "space"
  /\ UNCHANGED <<setup, stage, used, browsers, folder, daemon, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* judge-agent-session.mjs runSession: its throwIfAborted, then agent-workspace.mjs openAgentWorkspace. No
   event can come between the two: both run before the process returns to its event loop. *)
OpenWorkspace ==
  /\ Running /\ pc = "space"
  /\ IF stopped
       THEN result' = "interrupted" /\ pc' = "unserve" /\ folder' = FALSE
       ELSE result' = result /\ pc' = "attach" /\ folder' = TRUE
  /\ UNCHANGED <<setup, stage, used, browsers, server, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* The temp folder's path is too long for a socket, or the disk is full. *)
WorkspaceFails ==
  /\ Running /\ pc = "space" /\ ~stopped
  /\ result' \in Failure /\ pc' = "unserve"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* agent-workspace.mjs attachBrowser, then cli-agent-runner.mjs starts the CLI. *)
StartAgent ==
  /\ Running /\ pc = "attach"
  /\ HasBrowser \/ (stage = 0 /\ ~SurveyInBrowser)
  /\ daemon' = HasBrowser
  /\ cli' = TRUE /\ late' = (late \/ signal # "none")
  /\ pc' = "run"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, wrote, outcome>>

(* The daemon may already run when the attempt to attach fails, or when there is no CLI to start. *)
AttachFails ==
  /\ Running /\ pc = "attach"
  /\ daemon' \in BOOLEAN
  /\ result' \in {"environment", "defect"} /\ killed' = TRUE /\ pc' = "unspace"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, cli, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* ---- What the agent may do while it runs ---- *)

(* qa-browser-tools.mjs, action "capture". *)
Checkpoint ==
  /\ Running /\ cli /\ server /\ HasBrowser
  /\ shots' = TRUE /\ fresh' = TRUE
  /\ UNCHANGED <<setup, pc, stage, used, browsers, server, folder, daemon, cli, result, killed, claim, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-session.mjs: with blockMutations the request is aborted before it leaves the browser.
   judge-survey.mjs asks for that whatever the tests may do: an account page is where a plan is
   cancelled. *)
Guarded == GuardsWhileRunning /\ (setup.readOnly \/ (stage = 0 /\ SurveyReadOnly))

TryToWrite ==
  /\ Running /\ cli /\ HasBrowser /\ (setup.readOnly \/ stage = 0)
  /\ wrote' = (wrote \/ ~Guarded)
  /\ UNCHANGED <<setup, pc, stage, used, browsers, server, folder, daemon, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, outcome>>

(* ---- How the CLI ends: cli-agent-runner.mjs runProcess, agent-output.mjs finalizeAgentRun ---- *)

CliEnds(how, byForce) ==
  /\ Running /\ pc = "run" /\ cli
  /\ cli' = FALSE /\ result' = how /\ killed' = byForce /\ pc' = "unspace"
  /\ UNCHANGED <<setup, stage, used, browsers, server, folder, daemon, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

Answers == CliEnds("answer", FALSE) /\ claim' \in BOOLEAN
AnswersBadly == CliEnds("unusable", FALSE) /\ UNCHANGED claim
(* Also a survey that could not read the page: judge-survey.mjs assertReadable. *)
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
  /\ UNCHANGED <<setup, stage, used, browsers, server, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* The finally of runSession: browserTools.close, then session.close. A failure of a
   stopped run is reported as the stop. *)
StopServer ==
  /\ Running /\ pc = "unserve"
  /\ server' = FALSE
  /\ result' = IF stopped /\ result # "answer" THEN "interrupted" ELSE result
  /\ pc' = "close"
  /\ UNCHANGED <<setup, stage, used, browsers, folder, daemon, cli, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* qa-browser-session.mjs close captures the page once more, which may fail. *)
CloseBrowser ==
  /\ Running /\ pc = "close"
  /\ \E captures \in {FALSE, HasBrowser} : shots' = (shots \/ captures) /\ fresh' = (fresh \/ captures)
  /\ browsers' = IF stage = 0 /\ ~CloseBeforeNext THEN browsers
                 ELSE {b \in browsers : b.stage # stage}
  /\ pc' = "next"
  /\ UNCHANGED <<setup, stage, used, server, folder, daemon, cli, result, killed, claim, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* ---- What comes next ---- *)

(* judge-situation.mjs decideSituation: a test is left out only for a fact that a capture shows.
   Without one every test is judged. *)
MayChoose == IF claim /\ (shots \/ ~ProofToLeaveOut) THEN SUBSET All ELSE {All}

SurveyAnswered ==
  /\ stage = 0 /\ result = "answer"
  /\ \E tests \in MayChoose : Proceed(tests) /\ unproven' = (tests # All /\ ~fresh)
  /\ used' = [env |-> 0, answer |-> 0]
  /\ UNCHANGED verdicts

(* judge-verdict.mjs: a claimed pass stands only on a capture of the same attempt. *)
TestAnswered ==
  /\ stage # 0 /\ result = "answer"
  /\ verdicts' = [verdicts EXCEPT ![stage] = [status |-> IF claim /\ shots THEN "pass" ELSE "manual_review", own |-> fresh]]
  /\ used' = [env |-> 0, answer |-> 0]
  /\ LET left == {t \in chosen : t > stage}
     IN IF left = {} THEN FinishUnlessStopped("judged") ELSE Enter(First(left))
  /\ UNCHANGED <<chosen, unproven>>

(* judgment.mjs executeWithRetries, for the survey as for a test. Without a survey that answered
   nobody knows which tests to judge, so its last failure ends the run as well. *)
Retry(kind, budget) ==
  IF used[kind] < budget
    THEN used' = [used EXCEPT ![kind] = @ + 1] /\ Enter(stage)
    ELSE Finish("failed") /\ UNCHANGED used

Failed ==
  /\ result # "answer"
  /\ CASE result = "interrupted" -> Finish("interrupted") /\ UNCHANGED used
       [] result = "defect" -> Finish("failed") /\ UNCHANGED used
       [] result = "environment" -> Retry("env", EnvBudget)
       [] result = "unusable" -> Retry("answer", AnswerBudget)
  /\ UNCHANGED <<chosen, unproven, verdicts>>

Next_ ==
  /\ Running /\ pc = "next"
  /\ SurveyAnswered \/ TestAnswered \/ Failed
  /\ UNCHANGED <<setup, server, folder, daemon, cli, signal, stopped, late, wrote>>

(* ---- A signal, at any moment ---- *)

(* The handlers run in one go: judge-agent-session.mjs untilStopped remembers the signal, and
   while a workspace is open cli-agent-runner.mjs onSignal kills the CLI and closes it. *)
SignalArrives ==
  /\ Running /\ signal = "none"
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
  /\ UNCHANGED <<setup, stage, used, browsers, server, claim, shots, fresh, chosen, unproven, verdicts, late, wrote, outcome>>

(* Playwright's own handler closes every browser it launched, after ours have run. *)
PlaywrightCloses ==
  /\ Running /\ signal # "none" /\ browsers # {}
  /\ browsers' = {}
  /\ UNCHANGED <<setup, pc, stage, used, server, folder, daemon, cli, result, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote, outcome>>

(* On Ctrl+C Playwright then ends the process, if it had a browser open. The exit handlers of
   cli-agent-runner.mjs and qa-browser-session.mjs release what is left. *)
ProcessExits ==
  /\ Running /\ signal = "int" /\ browsers = {} /\ pc \in {"open", "prepare", "serve", "space", "attach", "unspace", "unserve", "close"}
  /\ pc' = "end" /\ outcome' = "interrupted" /\ result' = "interrupted"
  /\ cli' = FALSE /\ server' = FALSE
  /\ daemon' = (daemon /\ ~RunnerCleansUp)
  /\ folder' = (folder /\ ~RunnerCleansUp)
  /\ UNCHANGED <<setup, stage, used, browsers, killed, claim, shots, fresh, chosen, unproven, verdicts, signal, stopped, late, wrote>>

Terminated == ~Running /\ UNCHANGED vars

RunnerStep ==
  \/ Begin \/ RefuseToOpen \/ OpenBrowser \/ LaunchFails \/ Prepare \/ PrepareFails \/ StartServer \/ OpenWorkspace
  \/ WorkspaceFails \/ StartAgent \/ AttachFails \/ CloseWorkspace \/ StopServer \/ CloseBrowser \/ Next_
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

NoForbiddenWrite == ~wrote

PassNeedsOwnEvidence == \A t \in Tests : verdicts[t].status = "pass" => verdicts[t].own

LeftOutNeedsProof == ~unproven

RetryBound == used.env <= EnvBudget /\ used.answer <= AnswerBudget

StopIsFinal == ~late

StoppedIsNotJudged == outcome \in {"judged", "kept"} => signal = "none"

JudgedMeansEveryTest == outcome = "judged" => \A t \in chosen : verdicts[t].status # "none"

(* What a green run stands on: a test that passed, now or the last time. *)
IsGreen ==
  \/ outcome = "kept"
  \/ outcome = "judged" /\ IsPassOf(chosen, {t \in Tests : verdicts[t].status = "pass"})
GreenNeedsAPass ==
  IsGreen => \E t \in chosen : IF outcome = "kept" THEN t \in setup.passed ELSE verdicts[t].status = "pass"

KeptMeansEveryTest == outcome = "kept" => chosen \subseteq setup.passed

EventuallyEnds == <>(~Running)

-----------------------------------------------------------------------------
(* Not requirements: each is false, and its counterexample shows that the model reaches the case. *)

NeverPasses == \A t \in Tests : verdicts[t].status # "pass"
NeverJudgesTwoTests == ~(outcome = "judged" /\ setup.survey /\ Cardinality(chosen) = 2)
NeverLeavesATestOut == ~(outcome = "judged" /\ chosen # {} /\ chosen # All)
NeverFindsNoTest == ~(outcome = "judged" /\ chosen = {})
NeverKeepsAtOnce == ~(outcome = "kept" /\ ~setup.survey)
NeverKeepsAfterASurvey == ~(outcome = "kept" /\ setup.survey /\ chosen # All)
NeverUsesEveryRetry == ~(used.env = EnvBudget /\ used.answer = AnswerBudget /\ cli /\ stage # 0)
NeverUsesEveryRetryOfTheSurvey == ~(used.env = EnvBudget /\ used.answer = AnswerBudget /\ cli /\ stage = 0)
NeverInterruptedWhileRunning == ~(outcome = "interrupted" /\ killed /\ signal = "term")
NeverClaimsWithoutEvidence == ~(pc = "next" /\ result = "answer" /\ claim /\ ~shots /\ stage # 0)
NeverLeavesOutWithoutEvidence == ~(pc = "next" /\ result = "answer" /\ claim /\ ~shots /\ stage = 0)
=============================================================================
