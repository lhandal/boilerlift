import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { acquire_deploy } from '#src/services/fs/deploy-lock';

describe('local deploy guard', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'deploy-test-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test('Should allow exactly one writer when two checkouts deploy to the same instance', async () => {
    const url = 'https://n8n.example.com';

    const runs = await Promise.all([
      acquire_deploy(home, join(home, 'first'), [url]),
      acquire_deploy(home, join(home, 'second'), [url + '/']),
    ]);

    expect(runs.filter((run) => run.ok)).toHaveLength(1);
    expect(await readdir(home)).toHaveLength(2);
    for (const run of runs) {
      if (run.ok) await run.value();
    }
    expect(await readdir(home)).toEqual([]);
  });

  test('Should protect the shared lock file when target urls differ', async () => {
    const file = join(home, 'boilerlift.lock.json');
    const first = await acquire_deploy(home, file, ['https://one.example.com']);

    const second = await acquire_deploy(home, file, ['https://two.example.com']);

    expect(second.ok).toBe(false);
    if (first.ok) await first.value();
    expect(await readdir(home)).toEqual([]);
  });
});
