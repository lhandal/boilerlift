import { isDeepStrictEqual } from 'node:util';
import { TargetProgress } from '#src/core/common/progress.model';
import { LocalWorkflow } from '#src/core/compile/workflow.model';
import { describeFailure, isFatal, runEnd } from '#src/core/deliver/deploy-failure';
import { DeployError, DeployPlan, DeployReport, DeployResult, PlannedStep, ResultAction } from '#src/core/deliver/deploy.model';
import { draft_hash } from '#src/core/deliver/draft.rules';
import { isSameContent, isSamePinData } from '#src/core/deliver/normalize';
import { LOCK_FILE } from '#src/core/lock/lock-file';
import { LockWriter } from '#src/core/lock/lock-file.model';
import { N8nClient, N8nWorkflow, N8nWorkflowBody, WorkflowId } from '#src/core/n8n/n8n.model';
import { Result, err, ok } from '#src/core/common/result';

type WriteStep = Extract<PlannedStep, { action: 'created' | 'recreated' | 'updated' | 'restored' }>;

/** Why a write failed, and the id of the workflow it created first, when there is one. */
interface WriteFailure {
  error: DeployError;
  id?: WorkflowId;
  recorded?: boolean;
}

// apply only a valid plan and save each verified draft hash immediately
export async function applyPlan(plan: DeployPlan, client: N8nClient, lock: LockWriter, progress: TargetProgress): Promise<DeployReport> {
  if (plan.error !== undefined) {
    const steps = plan.steps.map((step): PlannedStep => (isWrite(step) ? { workflow: step.workflow, action: 'not-processed' } : step));
    return planToReport({ ...plan, steps });
  }
  const starting = progress.pass('deploy', plan.steps.filter(isWrite).length);
  const results: DeployResult[] = [];
  let fatal: DeployError | undefined;
  let recorded = false;
  for (const step of plan.steps) {
    if (fatal !== undefined) {
      results.push(result(step.workflow, { action: 'not-processed' }));
      continue;
    }
    if (!isWrite(step)) {
      results.push(resultOf(step));
      continue;
    }
    starting(step.workflow.stableName);
    const written = await write(client, lock, step, plan.drafts.get(step.workflow.stableName));
    if (written.ok) {
      recorded = true;
      results.push(written.value);
      continue;
    }
    recorded ||= written.error.recorded === true;
    const { error } = written.error;
    const id = written.error.id ?? ('id' in step ? step.id : undefined);
    results.push(failed(step.workflow, error, id));
    if (isFatal(error)) {
      fatal = error;
    }
  }
  return {
    results,
    warnings: plan.warnings,
    lockFile: { path: LOCK_FILE, changed: recorded },
    ...(plan.nodeCheck === undefined ? {} : { nodeCheck: plan.nodeCheck }),
    ...(plan.nativeNodeCheck === undefined ? {} : { nativeNodeCheck: plan.nativeNodeCheck }),
    ...runEnd(results, fatal),
  };
}

/**
 * The report a plan stands for, without the data apply needs. A dry run returns it: the lock file would change when
 * the plan would record a new id or draft hash.
 */
export function planToReport({ steps, warnings, tags: _tags, drafts: _drafts, ...end }: DeployPlan): DeployReport {
  const changed = end.error === undefined && steps.some(isWrite);
  return { results: steps.map(resultOf), warnings, lockFile: { path: LOCK_FILE, changed }, ...end };
}

function isWrite(step: PlannedStep): step is WriteStep {
  return step.action === 'created' || step.action === 'recreated' || step.action === 'updated' || step.action === 'restored';
}

async function write(
  client: N8nClient,
  lock: LockWriter,
  step: WriteStep,
  original: N8nWorkflow | undefined,
): Promise<Result<DeployResult, WriteFailure>> {
  const { workflow } = step;
  switch (step.action) {
  case 'created':
  case 'recreated': {
    const created = await client.createWorkflow(bodyOf(workflow));
    if (!created.ok) {
      return err({ error: describeFailure(created.error) });
    }
    const { id } = created.value.body;
    const action = step.action === 'created' ? { action: step.action, id } : { action: step.action, previousId: step.previousId, id };
    return record_draft(client, lock, workflow, action);
  }
  case 'updated':
  case 'restored': {
    if (original === undefined) {
      throw new Error('Missing planned draft');
    }
    const saved = await update_draft(client, workflow, original);
    if (!saved.ok) {
      return err({ error: saved.error });
    }
    return record_draft(client, lock, workflow, { action: step.action, id: step.id }, saved.value);
  }
  }
}

function conflict(call: string, detail: string): DeployError {
  return { kind: 'workflow-failed', call, detail, hint: 'Check the draft in n8n and run lift diff before trying again' };
}

async function current_draft(client: N8nClient, original: N8nWorkflow, archived: boolean): Promise<Result<N8nWorkflow, DeployError>> {
  const read = await client.getWorkflow(original.id);
  if (!read.ok) {
    return err(describeFailure(read.error));
  }
  const { body, call } = read.value;
  if (draft_hash(body) !== draft_hash({ ...original, isArchived: archived }) ||
    (original.isArchived === archived && original.versionCounter !== body.versionCounter)) {
    return err(conflict(call, 'draft changed during deploy. The draft content was left alone'));
  }
  return ok(body);
}

// recheck just before each mutation, including both sides of an unarchive
async function update_draft(client: N8nClient, workflow: LocalWorkflow, original: N8nWorkflow): Promise<Result<N8nWorkflow | undefined, DeployError>> {
  let current = await current_draft(client, original, original.isArchived);
  if (!current.ok) {
    return current;
  }
  if (original.isArchived) {
    const unarchived = await client.unarchiveWorkflow(original.id);
    if (!unarchived.ok) {
      const error = describeFailure(unarchived.error);
      return unarchived.error.kind !== 'http-error' ? err(error) : err({
        ...error, kind: 'workflow-failed',
        hint: 'Unarchive the workflow in the n8n editor, or give the API key the workflow:delete scope, then run deploy again',
      });
    }
    current = await current_draft(client, original, false);
    if (!current.ok) {
      return current;
    }
    if (isSameContent(workflow, current.value) && isSamePinData(workflow, current.value)) {
      return ok(undefined);
    }
  }
  const updated = await client.updateWorkflow(original.id, bodyOf(workflow, current.value.pinData));
  if (!updated.ok) {
    return err(describeFailure(updated.error));
  }
  if (updated.value.body.id !== original.id) {
    return err(conflict(updated.value.call, 'n8n returned a different id after the update'));
  }
  return ok(current.value);
}

// record the actual saved content, including server defaults
async function record_draft(
  client: N8nClient,
  lock: LockWriter,
  workflow: LocalWorkflow,
  action: ResultAction & { id: WorkflowId },
  previous?: N8nWorkflow,
): Promise<Result<DeployResult, WriteFailure>> {
  const { id } = action;
  const read = await client.getWorkflow(id);
  const saved = read.ok ? read.value.body : undefined;
  const concurrent = previous?.versionCounter !== undefined && saved?.versionCounter !== undefined &&
    saved.versionCounter !== previous.versionCounter + 1;
  const record_id = action.action === 'created' || action.action === 'recreated';
  const kept_pins = workflow.pinData !== undefined || isDeepStrictEqual(saved?.pinData ?? {}, previous?.pinData ?? {});
  const verified = saved !== undefined && !concurrent && !saved.isArchived && saved.id === id &&
    kept_pins && isSameContent(workflow, saved) && isSamePinData(workflow, saved);
  if (verified || record_id) {
    // keep the new id even on an uncertain readback to avoid duplicate creation
    const recorded = await lock.record(workflow.stableName, id, verified ? draft_hash(saved) : undefined);
    if (!recorded.ok) {
      return err({ error: recorded.error, id });
    }
  }
  if (!read.ok) {
    return err({ error: describeFailure(read.error), id, recorded: record_id });
  }
  if (!verified) {
    const detail = concurrent
      ? 'Unexpected revision after the write. Another edit may have been overwritten. Check n8n version history before retrying'
      : 'n8n accepted the write but the saved draft could not be verified';
    return err({ error: conflict(read.value.call, detail), id, recorded: record_id });
  }
  return ok(result(workflow, action));
}

/**
 * What create and update send: the file's pin data when it has a `pinData` key, else `keptPins`, the pins of the draft
 * on update. With neither, no `pinData` is sent.
 */
function bodyOf({ name, nodes, connections, settings, pinData }: LocalWorkflow, keptPins?: Record<string, unknown>): N8nWorkflowBody {
  const pins = pinData ?? keptPins;
  return { name, nodes, connections, settings, ...(pins === undefined ? {} : { pinData: pins }) };
}

function result(workflow: LocalWorkflow, action: ResultAction): DeployResult {
  return { stableName: workflow.stableName, path: workflow.path, ...action, name: workflow.name };
}

function failed(workflow: LocalWorkflow, { call, detail, hint }: DeployError, id?: WorkflowId): DeployResult {
  return result(workflow, { action: 'failed', ...(id === undefined ? {} : { id }), error: { call, detail, hint } });
}

function resultOf({ workflow, ...action }: PlannedStep): DeployResult {
  return result(workflow, action);
}
