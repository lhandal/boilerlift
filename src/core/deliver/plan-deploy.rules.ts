import { LocalWorkflow, StableName } from '#src/core/compile/workflow.model';
import { Result, err, ok } from '#src/core/common/result';
import { describeFailure, draftsUnsupported, isFatal, runEnd } from '#src/core/deliver/deploy-failure';
import { ApiSpec, DeployError, DeployInput, DeployPlan, DeployWarning, PlannedStep } from '#src/core/deliver/deploy.model';
import { draft_hash, review_hash } from '#src/core/deliver/draft.rules';
import { isSameContent, isSamePinData } from '#src/core/deliver/normalize';
import { DRAFT_PARAM, n8nVersionOf } from '#src/core/n8n/n8n-api';
import { ApiAnswer, ApiFailure, N8nTag, N8nWorkflow, WorkflowId } from '#src/core/n8n/n8n.model';

/**
 * What the API spec read means for deploy: the n8n version it gives when the instance supports drafts, or the error that stops the plan
 * before any workflow (ADR 0003). An HTTP error on the spec counts as no draft support; any other failure keeps its own
 * meaning (`describeFailure`).
 */
export function decideSpec(spec: Result<ApiAnswer<string>, ApiFailure>): Result<ApiSpec, DeployError> {
  if (!spec.ok) {
    const failure = spec.error;
    return err(failure.kind === 'http-error' ? draftsUnsupported(failure.call, failure.status) : describeFailure(failure));
  }
  const { call, body } = spec.value;
  return body.includes(DRAFT_PARAM) ? ok({ call, n8nVersion: n8nVersionOf(body) }) : err(draftsUnsupported(call));
}

/** A plan that stopped on `error` before any workflow. */
export function stoppedPlan(error: DeployError): DeployPlan {
  return { steps: [], drafts: new Map(), warnings: [], tags: new Map(), ...runEnd([], error) };
}

/** Whether a failed draft read stops the plan: the workflows after it are not read. A 404 or another HTTP error does not. */
export function stopsReading(failure: ApiFailure): boolean {
  return isFatal(describeFailure(failure));
}

/** The workflows in the order deploy reads, plans and applies them: by stable name. */
export function byStableName(workflows: LocalWorkflow[]): LocalWorkflow[] {
  return [...workflows].sort((a, b) => a.stableName.localeCompare(b.stableName));
}

// refuse unreviewed changes before planning an update or restore
export function decideSteps(
  workflows: LocalWorkflow[],
  managed: ReadonlyMap<StableName, WorkflowId>,
  drafts: ReadonlyMap<StableName, Result<ApiAnswer<N8nWorkflow>, ApiFailure>>,
  { draftHashes, expectedDraft, instance = '' }: Pick<DeployInput, 'draftHashes' | 'expectedDraft' | 'instance'> = {},
): DeployPlan {
  const originals = new Map<StableName, N8nWorkflow>();
  const warnings: DeployWarning[] = [];
  const steps: PlannedStep[] = [];
  const tags = new Map<StableName, N8nTag[]>();
  let fatal: DeployError | undefined;
  for (const workflow of byStableName(workflows)) {
    if (fatal !== undefined) {
      steps.push({ workflow, action: 'not-processed' });
      continue;
    }
    const id = managed.get(workflow.stableName);
    if (id === undefined) {
      if (expectedDraft !== undefined) {
        steps.push(missing_draft(workflow));
        continue;
      }
      steps.push({ workflow, action: 'created' });
      continue;
    }
    const draft = drafts.get(workflow.stableName);
    if (draft === undefined) {
      steps.push({ workflow, action: 'not-processed' });
      continue;
    }
    if (draft.ok) {
      const { body, call } = draft.value;
      const same = isSameContent(workflow, body) && isSamePinData(workflow, body);
      const expected = expectedDraft ?? draftHashes?.get(workflow.stableName);
      const current = expectedDraft === undefined ? draft_hash(body) : review_hash(instance, workflow.stableName, body);
      if (body.id !== id) {
        steps.push(failedStep(workflow, { kind: 'workflow-failed', call, detail: 'n8n returned a different workflow id', hint: 'Check the target and its workflow id' }, id));
        continue;
      }
      if ((!same || body.isArchived || expectedDraft !== undefined) && current !== expected) {
        steps.push(failedStep(workflow, {
          kind: 'workflow-failed', call,
          detail: expected === undefined ? 'no saved draft hash for this workflow' : 'draft changed since the last deploy or review',
          hint: `Run lift diff and review the draft in n8n, including settings. After reconciling, use --expect-draft ${workflow.stableName}:${review_hash(instance, workflow.stableName, body)} on this target`,
        }, id));
        continue;
      }
      originals.set(workflow.stableName, body);
      tags.set(workflow.stableName, body.tags);
      if (body.isArchived) {
        warnings.push({ kind: 'restored', stableName: workflow.stableName, id });
        steps.push({ workflow, action: 'restored', id });
      } else {
        steps.push({ workflow, action: same ? 'skipped' : 'updated', id });
      }
      continue;
    }
    if (draft.error.kind === 'http-error' && draft.error.status === 404) {
      steps.push(expectedDraft === undefined ? { workflow, action: 'recreated', previousId: id } : missing_draft(workflow));
      continue;
    }
    const error = describeFailure(draft.error);
    steps.push(failedStep(workflow, error, id));
    if (isFatal(error)) {
      fatal = error;
    }
  }
  return { steps, warnings, tags, drafts: originals, ...runEnd(steps, fatal) };
}

function missing_draft(workflow: LocalWorkflow): PlannedStep {
  return failedStep(workflow, {
    kind: 'workflow-failed', call: 'check reviewed draft', detail: 'the reviewed workflow is missing',
    hint: 'Check the target and lock file before deploying',
  });
}

function failedStep(workflow: LocalWorkflow, { call, detail, hint }: DeployError, id?: WorkflowId): PlannedStep {
  return { workflow, action: 'failed', ...(id === undefined ? {} : { id }), error: { call, detail, hint } };
}
