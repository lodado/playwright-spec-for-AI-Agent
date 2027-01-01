/**
 * Judge plan decisions — Core. What the judge stage decides before it touches a
 * browser or an agent: the auth mode, whether the `spec` artifact still matches
 * the tests, which checks the run covers, and the AI session each one gets.
 *
 * Nothing here reads a file or the environment. The shell
 * (`run-hermes-page-judge.mjs`) passes the file-backed and config-backed
 * lookups in as `ports`.
 */
import { UsageError } from "./errors.mjs";
import { isReadOnlyPlan, resolveJudgeTurnBudget } from "./judge-verdict.mjs";
import {
  buildBrowseChecklist,
  listAlwaysRunScenarios,
  selectableScenarioIds,
  selectScenariosForLiveRun,
} from "./spec-annotation-reader.mjs";

/** @typedef {"cdp-attach" | "self-prelogin" | "credentials-in-prompt"} AuthCapability */

/**
 * One AI conversation of the run: the checks it covers and what it is told.
 *
 * @typedef {{ plannedChecks: any[], query: string, maxTurns: number | null }} JudgeSession
 */

/**
 * Lookups the shell supplies; each one is the file, config or document-layout
 * access the plan needs.
 *
 * @typedef {object} JudgePlanPorts
 * @property {(paths: any, page: string) => any} resolveSpecForJudge the `spec` artifact and its staleness, or null
 * @property {(page: string, definition: any) => { source: string, hash: string, planFor: (checkIds: string[]) => string, unwritten?: string[] }} readSpecDocument
 *   the reviewed spec document; throws when it does not match the tests. `unwritten` are the checks it has no sentences for
 * @property {(config: any) => any} buildStagingLogin
 * @property {(spec: any, page: string) => any} buildUploadFixturesPayload
 * @property {(uploadFixtures: any) => unknown} inspectUploadFixtures
 * @property {(fixtures: any) => Record<string, string>} resolveFixturePaths
 * @property {(args: any) => string} buildJudgeDocument
 * @property {(args: any) => string} buildQuery
 */

/**
 * Session-first: with an operator-authenticated browser the run needs no
 * credentials anywhere, and --credentials-in-prompt forces the legacy flow
 * (plaintext credentials inside the prompt). The matrix reads the adapter's
 * declared auth capability, never its name. A configured storage state IS the
 * session, so nothing needs to type credentials — demanding them anyway blocks
 * exactly the apps this path exists for (no login form to drive at all).
 *
 * @param {{ auth: AuthCapability, credentialsInPrompt: boolean, cloud: boolean,
 *           attachUrl: string | undefined, sessionProfile: boolean, seedable: boolean }} input
 */
export function decideAuthMode({ auth, credentialsInPrompt, cloud, attachUrl, sessionProfile, seedable }) {
  const selfPrelogin = auth === "self-prelogin";
  const cdpAttach = auth === "cdp-attach";
  const attachable = cdpAttach && (cloud || Boolean(attachUrl) || sessionProfile);
  return {
    requireCredentials:
      credentialsInPrompt || (!seedable && selfPrelogin) || (!seedable && !attachable),
    // A session covers login; the run is preauthenticated only when the page
    // also requires login.
    sessionCoversLogin:
      !credentialsInPrompt && (selfPrelogin || attachable || (seedable && cdpAttach)),
  };
}

/**
 * The stamp decision, then the plan. Spec files that changed after the `spec`
 * artifact was read come back as `{ mismatch }` for the shell to refuse with
 * exit 2; a stamp that cannot be established proceeds. Writing the plan document
 * is the shell's job.
 *
 * @param {any} inputs
 * @param {JudgePlanPorts} ports
 */
export function prepareJudgePlan(inputs, ports) {
  const { page, paths } = inputs;
  const resolved = ports.resolveSpecForJudge(paths, page);
  if (!resolved) {
    throw new UsageError(`Missing qa spec JSON for page "${page}".`, {
      hint: `Run: npx playwright-spec-for-ai-agent spec-doc --page=${page}`,
    });
  }
  if (resolved.staleness && resolved.staleness.ok === false) {
    return {
      mismatch: {
        expected: resolved.staleness.expected,
        actual: resolved.staleness.actual,
      },
    };
  }
  return buildJudgePlan({ ...inputs, resolved }, ports);
}

/**
 * The plan for a resolved, non-stale spec: the planned-check list the verdict
 * floor is measured against, and one AI session per check.
 *
 * Each check gets its own session because one long session drifts: it runs out
 * of turns, carries one check's screen into the next, and loses every result
 * when its single answer is unreadable. A session is shown its own block only.
 *
 * @param {any} inputs
 * @param {JudgePlanPorts} ports
 */
export function buildJudgePlan(
  {
    page,
    targetUrl,
    config,
    adapter,
    preauthenticated,
    accountState = null,
    resolved,
    turnBudgetOverride,
  },
  ports
) {
  const specDefinition = resolved.definition;
  const specDocument = ports.readSpecDocument(page, specDefinition);

  const stagingLogin = ports.buildStagingLogin(config);
  if (preauthenticated) {
    // The agent browses a pre-authenticated browser over CDP; credentials and
    // even the account email stay out of the prompt and the judge plan.
    stagingLogin.email = "";
    stagingLogin.password = "";
  }
  stagingLogin.targetUrl = targetUrl;

  // One live account is in one state. Judging the other states' scenarios costs
  // a session per check, and reports them as `skip` for "wrong account" — noise
  // measured against a denominator that was never applicable. With a state
  // settled, the run carries that state plus the always-run scenarios and
  // nothing else.
  const states = selectableScenarioIds(specDefinition);
  if (accountState && states.length > 0 && !states.includes(accountState)) {
    // It would leave the always-run tests only, and the page could pass on those.
    throw new UsageError(`No test of page "${page}" is for the account state "${accountState}".`, {
      hint: `Use one of: ${states.join(", ")}.`,
    });
  }
  const scopedScenarios = accountState
    ? selectScenariosForLiveRun(specDefinition, accountState)
    : null;
  const notApplicable = scopedScenarios
    ? [...new Set(
        (specDefinition.scenarios ?? [])
          .filter(scenario => !scopedScenarios.includes(scenario))
          .map(scenario => scenario.scenarioId)
      )]
    : [];
  const scopedSpec = scopedScenarios
    ? { ...specDefinition, scenarios: scopedScenarios }
    : specDefinition;

  const uploadFixtures = ports.buildUploadFixturesPayload(scopedSpec, page);
  ports.inspectUploadFixtures(uploadFixtures);
  const hasScenarios = Array.isArray(scopedSpec?.scenarios);
  const alwaysRunScenarioIds = hasScenarios
    ? listAlwaysRunScenarios(scopedSpec).map(scenario => scenario.scenarioId)
    : [];
  const checklist = hasScenarios ? buildBrowseChecklist(scopedSpec) : [];
  // One planned entry per plan block, duplicates included: the same title is
  // planned once per scenario and the agent reports one check per block, so
  // deduplicating here made `coverage.planned` disagree with the very document
  // the agent was handed — which the review stage then flags, correctly.
  const plannedChecks = checklist.map(({ checkId, title, scenarioId, sourceFile, fixtures, requiredUploadFixtures, liveRunPolicy }) => ({
    checkId, item: title, scenarioId, sourceFile, liveRunPolicy,
    // Only executable-interaction may attach a file (qa_upload_fixture refuses
    // the rest), so no other check is offered one.
    uploadFixtures: liveRunPolicy === "executable-interaction"
      ? { ...uploadFixtures.defaults, ...ports.resolveFixturePaths(fixtures) }
      : {},
    requiredUploadFixtures: liveRunPolicy === "executable-interaction" ? ports.resolveFixturePaths(requiredUploadFixtures) : {},
    ...(specDocument.unwritten?.includes(checkId) ? { unwritten: true } : {}),
  }));

  const documentFor = (checks, fixtures) =>
    ports.buildJudgeDocument({
      page,
      plannedChecks: checks,
      planMarkdown: specDocument.planFor(checks.map(check => check.checkId)),
      stagingLogin: {
        loginUrl: stagingLogin.loginUrl,
        email: stagingLogin.email,
        targetUrl: stagingLogin.targetUrl,
      },
      alwaysRunScenarioIds: alwaysRunScenarioIds.filter(id =>
        checks.some(check => check.scenarioId === id)
      ),
      uploadFixtures: fixtures,
    });

  /** @returns {JudgeSession} */
  const sessionFor = checks => ({
    plannedChecks: checks,
    query: ports.buildQuery({
      judgeDocument: documentFor(checks, {
        defaults: Object.assign({}, ...checks.map(check => check.uploadFixtures)),
      }),
      stagingLogin,
      preauthenticated,
    }),
    // An adapter that cannot cap its turns ignores the budget entirely.
    maxTurns: adapter.capabilities.supportsMaxTurns
      ? resolveJudgeTurnBudget(checks.length, turnBudgetOverride)
      : null,
  });

  return {
    plan: {
      // A page with nothing to check still runs once, so the run reports that.
      sessions: plannedChecks.length
        ? plannedChecks.map(check => sessionFor([check]))
        : [sessionFor([])],
      uploadFixtures,
      secrets: [config.email, config.password].filter(Boolean),
      stagingLogin,
      specPath: resolved.path,
      specHash: resolved.specHash,
      specDocHash: specDocument.hash,
      planSource: specDocument.source,
      plannedChecks,
      notApplicable,
      readOnly: isReadOnlyPlan(checklist),
    },
    // `review` re-checks this stamp against the judgment's `specHash` before it
    // critiques anything. Stamping the value the judgment will carry is what
    // makes that check real.
    planMarkdown: `<!-- specHash: ${resolved.specHash} -->\n${documentFor(plannedChecks, uploadFixtures)}`,
  };
}
