import { applyPlan, planToReport } from '#src/core/deliver/apply-plan';
import { DeployInput, DeployReport } from '#src/core/deliver/deploy.model';
import { LockWriter } from '#src/core/lock/lock-file.model';
import { planDeploy } from '#src/core/deliver/plan-deploy';
import { addTargetTag, previewTargetTag } from '#src/core/deliver/target-tag';

// plan first, then recheck each existing draft and verify each saved workflow
export async function deploy(input: DeployInput, lock: LockWriter): Promise<DeployReport> {
  const plan = await planDeploy(input);
  const report = await applyPlan(plan, input.client, lock, input.progress);
  return input.targetTag === undefined ? report : addTargetTag(report, plan.tags, input.client, input.targetTag, input.progress);
}

/** What deploy would do, from reads only: the plan as a report, with how many workflows would receive the target tag. */
export async function previewDeploy(input: DeployInput): Promise<DeployReport> {
  const plan = await planDeploy(input);
  const report = planToReport(plan);
  return input.targetTag === undefined ? report : previewTargetTag(report, plan.tags, input.targetTag);
}
