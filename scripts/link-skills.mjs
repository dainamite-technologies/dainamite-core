#!/usr/bin/env node
// Makes .claude/skills a link to .ai/skills (the single source of truth for skills).
// Git stores it as a symlink; on Windows without symlink support the checkout turns it
// into a plain file, so run `yarn skills:link` once after cloning. Uses a junction on Windows.
import { existsSync, lstatSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const link = join(root, '.claude', 'skills')
const target = join(root, '.ai', 'skills')
const check = process.argv.includes('--check')

const stat = existsSync(link) || isBrokenLink(link) ? lstatSync(link) : null
const ok = stat?.isSymbolicLink() && resolve(dirname(link), readlinkSync(link)) === target

if (check) {
  if (!ok) {
    console.error('.claude/skills must be a symlink to ../.ai/skills. Run: yarn skills:link')
    process.exit(1)
  }
  console.log('.claude/skills -> ../.ai/skills OK')
  process.exit(0)
}

if (ok) {
  console.log('.claude/skills already links to .ai/skills')
  process.exit(0)
}
if (stat) {
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    console.error('.claude/skills is a real directory (a copy). Move it away first; .ai/skills is the source of truth.')
    process.exit(1)
  }
  rmSync(link, { force: true })
}
if (process.platform === 'win32') symlinkSync(target, link, 'junction')
else symlinkSync('../.ai/skills', link, 'dir')
console.log('Linked .claude/skills -> .ai/skills')

function isBrokenLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}
