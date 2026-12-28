import { StableName } from '#src/core/compile/workflow.model';
import { draft_hash } from '#src/core/deliver/draft.rules';
import { N8nWorkflow, WorkflowId } from '#src/core/n8n/n8n.model';

export function saved_hashes(managed: Map<StableName, WorkflowId>, previous: readonly N8nWorkflow[]): Map<StableName, string> {
  const hashes = new Map<StableName, string>();
  for (const [name, id] of managed) {
    const draft = previous.find((item) => item.id === id);
    if (draft) {
      hashes.set(name, draft_hash(draft));
    }
  }
  return hashes;
}

export function saved_lock(entries: Record<string, string>, previous: readonly N8nWorkflow[], instance = 'https://n8n.example.com'): string {
  const records = Object.fromEntries(Object.entries(entries).map(([name, n8nId]) => {
    const draft = previous.find((item) => item.id === n8nId);
    return [name, { n8nId, draftHash: draft === undefined ? undefined : draft_hash(draft) }];
  }));
  return `${JSON.stringify({ version: 1, instances: { [instance]: records } }, null, 2)}\n`;
}
