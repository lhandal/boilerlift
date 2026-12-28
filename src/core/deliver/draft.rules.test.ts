import { describe, expect, test } from 'vitest';
import { fakeLocalWorkflow } from '#src/core/compile/workflow.fake';
import { draft_hash, review_hash } from '#src/core/deliver/draft.rules';
import { fakeN8nWorkflow } from '#src/core/n8n/n8n.fake';

describe('draft hash', () => {
  test('Should ignore key order and publication metadata when the content is unchanged', () => {
    const draft = fakeN8nWorkflow(fakeLocalWorkflow('daily'), { settings: { b: 2, a: 1 } });

    const hash = draft_hash({ ...draft, settings: { a: 1, b: 2 }, activeVersionId: null, versionCounter: 42 });

    expect(hash).toBe(draft_hash(draft));
  });

  test('Should detect a change when only the pins, groups, description or archive flag differ', () => {
    const draft = fakeN8nWorkflow(fakeLocalWorkflow('daily'));

    const hashes = [
      draft_hash(draft),
      draft_hash({ ...draft, pinData: { Start: [{ json: {} }] } }),
      draft_hash({ ...draft, nodeGroups: [{ id: 'group' }] }),
      draft_hash({ ...draft, description: 'updated' }),
      draft_hash({ ...draft, isArchived: true }),
    ];

    expect(new Set(hashes).size).toBe(hashes.length);
  });

  test('Should require a new review when the instance, stable name or revision changes', () => {
    const draft = fakeN8nWorkflow(fakeLocalWorkflow('daily'));

    const hashes = [
      review_hash('dev', 'daily', draft),
      review_hash('prod', 'daily', draft),
      review_hash('dev', 'other', draft),
      review_hash('dev', 'daily', { ...draft, versionCounter: 12 }),
    ];

    expect(new Set(hashes).size).toBe(hashes.length);
  });
});
