import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from '@playwright/test'

/**
 * Cross-worker lock for integration specs that change, or depend on,
 * organization-wide settings (billing settings, CPQ settings) or run
 * organization-wide jobs.
 *
 * Playwright workers are separate processes that share one app and one
 * organization: a spec that switches `prepaidFundingMode`, the close document,
 * the tax point, the unfunded-days policy, grace days or
 * `allowFutureProcessingDates` changes what every other running spec sees,
 * and two specs that remember and restore the same field can leave the
 * organization in a changed state. Every such spec holds this lock from its
 * `beforeAll` (before it remembers the settings) to the end of its `afterAll`
 * (after it restores them), so they run one at a time while the rest of the
 * suite stays parallel. With one worker it never waits.
 *
 * The lock is a directory created atomically next to the OS temp files,
 * keyed by BASE_URL (two apps never block each other). A lock left by a
 * worker that died is taken over once its process is gone.
 *
 * Identical copies live in the `billing`, `cpq` and `cpq-billing-connector`
 * integration helpers (a package's tests do not import another package's
 * test files). They share LOCK_NAME, so billing, CPQ and connector specs
 * exclude each other: keep the copies in sync.
 */

const LOCK_NAME = 'dainamite-it-org-settings'
const WAIT_MS = 10 * 60_000
const POLL_MS = 200
/** An owner file is written right after the directory: a younger directory without it is being taken. */
const FRESH_MS = 5_000

let held = false

function lockDir(): string {
  const target = process.env.BASE_URL?.trim() || 'http://localhost:3000'
  const key = createHash('sha256').update(target).digest('hex').slice(0, 16)
  return path.join(tmpdir(), `${LOCK_NAME}-${key}.lock`)
}

function ownerFile(dir: string): string {
  return path.join(dir, 'owner')
}

function isStale(dir: string): boolean {
  let pid = 0
  try {
    pid = Number(readFileSync(ownerFile(dir), 'utf8').trim())
  } catch {
    try {
      return Date.now() - statSync(dir).mtimeMs > FRESH_MS
    } catch {
      return false
    }
  }
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function tryTake(dir: string): boolean {
  try {
    mkdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    if (isStale(dir)) rmSync(dir, { recursive: true, force: true })
    return false
  }
  writeFileSync(ownerFile(dir), String(process.pid))
  return true
}

function releaseOnExit(): void {
  if (held) rmSync(lockDir(), { recursive: true, force: true })
}
process.once('exit', releaseOnExit)

/**
 * Waits for the lock (up to 10 minutes; the calling hook's timeout is raised
 * to match). Call it first in `beforeAll`.
 */
export async function acquireOrgSettingsLock(): Promise<void> {
  if (held) return
  test.setTimeout(WAIT_MS + 60_000)
  const dir = lockDir()
  const deadline = Date.now() + WAIT_MS
  while (!tryTake(dir)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the organization settings lock (${dir})`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  held = true
}

/** Releases the lock. Call it last in `afterAll`, after the settings are restored. */
export function releaseOrgSettingsLock(): void {
  if (!held) return
  held = false
  const dir = lockDir()
  try {
    if (readFileSync(ownerFile(dir), 'utf8').trim() !== String(process.pid)) return
  } catch {
    return
  }
  rmSync(dir, { recursive: true, force: true })
}
