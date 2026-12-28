import { createHash } from 'node:crypto';
import { isRecord } from '#src/core/common/is-record';
import { N8nWorkflow } from '#src/core/n8n/n8n.model';

// compare two server drafts, including settings the local workflow leaves out
export function draft_hash(draft: N8nWorkflow): string {
  const { id, isArchived, name, nodes, connections, settings, pinData = {}, nodeGroups = [], description = null } = draft;
  const text = JSON.stringify({ id, isArchived, name, nodes, connections, settings, pinData, nodeGroups, description }, (_, value: unknown): unknown =>
    isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value,
  );
  return createHash('sha256').update(text).digest('hex');
}

// bind a review to this instance, workflow and revision
export function review_hash(instance: string, name: string, draft: N8nWorkflow): string {
  const scope = [instance, name, draft.versionId, draft.versionCounter, draft_hash(draft)];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
