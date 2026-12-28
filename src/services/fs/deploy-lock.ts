import { createHash } from 'node:crypto';
import { mkdir, realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from '#src/core/common/is-record';
import { Result, err, ok } from '#src/core/common/result';

// protect the shared file and the same instance across separate checkouts
export async function acquire_deploy(
  home: string, file: string, instances: readonly string[],
): Promise<Result<() => Promise<void>, { reason: string }>> {
  const held: string[] = [];
  const release = async (): Promise<void> => {
    await Promise.all(held.splice(0).map((path) => rmdir(path)));
  };
  const shared = await realpath(file).catch(() => file);
  const keys = new Set([shared, ...instances.map((url) => new URL(url).href)]);
  for (const key of keys) {
    const hash = createHash('sha256').update(key).digest('hex');
    const path = join(home, `.boilerlift-deploy-${hash}.lock`);
    try {
      await mkdir(path, { mode: 0o700 });
      held.push(path);
    } catch (error) {
      await release();
      const reason = isRecord(error) && error.code === 'EEXIST'
        ? `Another deploy may be running. Check for an active deploy before removing a stale lock at ${path}`
        : `Cannot create the deploy lock at ${path}. Check access to your home directory`;
      return err({ reason });
    }
  }
  return ok(release);
}
