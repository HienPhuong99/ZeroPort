import { rename, unlink, writeFile } from 'node:fs/promises'

let queue = Promise.resolve()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const RETRY_DELAYS = [20, 50, 100]

/**
 * Replaces `file` with what `make()` returns: whole or not at all, even across a crash or power cut (`flush`).
 * One at a time: two overlapping saves used to share the same .tmp file and left a mix of both behind.
 */
export function writeAtomic(file, make, ops = {}) {
  const doWrite = ops.writeFile ?? writeFile
  const doRename = ops.rename ?? rename
  const doUnlink = ops.unlink ?? unlink
  const tmp = file + '.tmp'
  const job = queue.then(async () => {
    const data = await make()
    try {
      await doWrite(tmp, data, { flush: true })
      for (let i = 0; ; i++) {
        try {
          await doRename(tmp, file)
          return
        } catch (err) {
          if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && i < RETRY_DELAYS.length) {
            await wait(RETRY_DELAYS[i])
            continue
          }
          throw err
        }
      }
    } catch (err) {
      await doUnlink(tmp).catch(() => {})
      throw err
    }
  })
  queue = job.catch(() => {}) // the caller gets the error; the next save still runs
  return job
}
