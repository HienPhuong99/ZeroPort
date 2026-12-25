import { rename, writeFile } from 'node:fs/promises'

let queue = Promise.resolve()
/**
 * Replaces `file` with what `make()` returns: whole or not at all, even across a crash or power cut (`flush`).
 * One at a time: two overlapping saves used to share the same .tmp file and left a mix of both behind.
 */
export function writeAtomic(file, make) {
  const job = queue.then(async () => {
    await writeFile(file + '.tmp', await make(), { flush: true })
    await rename(file + '.tmp', file)
  })
  queue = job.catch(() => {}) // the caller gets the error; the next save still runs
  return job
}
