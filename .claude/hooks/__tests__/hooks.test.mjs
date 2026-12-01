// Tests for the Claude Code hooks. Run: node --test .claude/hooks/__tests__/
// Hooks are scripts that read one JSON object on stdin, so they are tested as black boxes.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOKS = dirname(dirname(fileURLToPath(import.meta.url)))

function run(hook, input) {
  const r = spawnSync('node', [join(HOOKS, hook)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: '' },
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function tempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-test-'))
  const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 't@t')
  g('config', 'user.name', 't')
  writeFileSync(join(dir, 'README.md'), 'x\n')
  g('add', '-A')
  g('commit', '-q', '-m', 'base')
  g('switch', '-q', '-c', 'feat/x')
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  g('add', '-A')
  g('commit', '-q', '-m', 'change')
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
  return { dir, head }
}

function writeReport(dir, body) {
  const out = join(dir, '.ai', '.verification', 'feat-x')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'report.md'), body)
  return out
}

const gate = (cwd, command) => run('pr-gate.mjs', { cwd, tool_input: { command } }).code

test('pr-gate: which commands are gated', () => {
  const { dir } = tempRepo({ 'src/a.ts': 'x\n' })
  const cases = [
    ['gh pr create --title x', 2],
    ['gh pr ready 12', 2],
    ['git push && gh pr create --fill', 2],
    ['GH_TOKEN=x gh pr create', 2],
    ['env X=y gh pr create', 2],
    ['command gh pr create', 2],
    ['/opt/homebrew/bin/gh pr create', 2],
    ['"/opt/homebrew/bin/gh" pr create', 2],
    ['(gh pr create)', 2],
    ['gh -R o/r pr create', 2],
    ['gh --repo o/r pr ready 3', 2],
    ['gh pr create --draft=false', 2],
    ['gh api repos/o/r/pulls -f title=x -f head=b -f base=main', 2],
    ['gh pr create --draft', 0],
    ['gh pr create -d', 0],
    ['gh pr ready 3 --undo', 0],
    ['gh pr create --help', 0],
    ['gh api repos/o/r/pulls', 0],
    ['gh pr view 3', 0],
    ['git commit -m "gh pr create later"', 0],
    ["git commit -F - <<'EOF'\nbody\ngh pr create in a message\nEOF", 0],
    ['echo gh pr create', 0],
  ]
  for (const [command, expected] of cases) assert.equal(gate(dir, command), expected, command)
})

test('pr-gate: evidence rules', () => {
  const small = tempRepo({ 'src/a.ts': 'x\n' })
  assert.equal(gate(small.dir, 'gh pr create'), 2, 'no report')
  writeReport(small.dir, 'head: 0000000\nverdict: PASS\n')
  assert.equal(gate(small.dir, 'gh pr create'), 2, 'stale head')
  writeReport(small.dir, `head: ${small.head}\nverdict: FAIL\n`)
  assert.equal(gate(small.dir, 'gh pr create'), 2, 'FAIL verdict')
  writeReport(small.dir, `head: ${small.head}\nverdict: PASS\n`)
  assert.equal(gate(small.dir, 'gh pr create'), 0, 'PASS for HEAD')

  const large = tempRepo({
    'packages/billing/src/modules/billing/data/entities.ts': 'x\n',
    '.ai/specs/2026-12-01-billing-x.md': '# spec\n',
  })
  const out = writeReport(large.dir, `head: ${large.head}\nverdict: PASS\nspec: .ai/specs/2026-12-01-billing-x.md\n`)
  assert.equal(gate(large.dir, 'gh pr create'), 2, 'contract change needs impact.md')
  writeFileSync(join(out, 'impact.md'), '# Impact\n')
  assert.equal(gate(large.dir, 'gh pr create'), 0, 'with impact.md and an updated spec')

  writeReport(large.dir, `head: ${large.head}\nverdict: PASS\nspec: none - refactor\n`)
  assert.equal(gate(large.dir, 'gh pr create'), 2, 'large product change cannot skip the spec')
  writeReport(large.dir, `head: ${large.head}\nverdict: PASS\n`)
  assert.equal(gate(large.dir, 'gh pr create'), 2, 'missing spec line on a large product change')

  const stale = tempRepo({ 'packages/cpq/src/modules/cpq/data/entities.ts': 'x\n' })
  mkdirSync(join(stale.dir, 'specs', 'implementation'), { recursive: true })
  writeFileSync(join(stale.dir, 'specs', 'implementation', 'xd-1-a.md'), '# old\n')
  const staleOut = writeReport(stale.dir, `head: ${stale.head}\nverdict: PASS\nspec: specs/implementation/xd-1-a.md\n`)
  writeFileSync(join(staleOut, 'impact.md'), '# Impact\n')
  assert.equal(gate(stale.dir, 'gh pr create'), 2, 'named spec not updated in the diff')

  const fix = tempRepo({ 'packages/billing/src/modules/billing/subscribers/invoice-auto-send.ts': 'x\n' })
  const fixOut = writeReport(fix.dir, `head: ${fix.head}\nverdict: PASS\nspec: none - one-line fix\n`)
  writeFileSync(join(fixOut, 'impact.md'), '# Impact\n')
  assert.equal(gate(fix.dir, 'gh pr create'), 0, 'small subscriber fix needs no spec')
  writeReport(fix.dir, `head: ${fix.head}\nverdict: PASS\nspec: N/A\n`)
  assert.equal(gate(fix.dir, 'gh pr create'), 0, 'N/A is accepted like none')

  const fake = tempRepo({ 'packages/cpq/src/modules/cpq/data/entities.ts': 'x\n', 'CLAUDE.md': 'x\n' })
  const fakeOut = writeReport(fake.dir, `head: ${fake.head}\nverdict: PASS\nspec: CLAUDE.md\n`)
  writeFileSync(join(fakeOut, 'impact.md'), '# Impact\n')
  assert.equal(gate(fake.dir, 'gh pr create'), 2, 'a non-spec file does not count as the spec')

  const quoted = tempRepo({ 'packages/cpq/src/modules/cpq/data/entities.ts': 'x\n', '.ai/specs/2026-12-01-cpq-x.md': 'x\n' })
  const quotedOut = writeReport(quoted.dir, `head: ${quoted.head}\nverdict: PASS\nspec: \`./.ai/specs/2026-12-01-cpq-x.md\`\n`)
  writeFileSync(join(quotedOut, 'impact.md'), '# Impact\n')
  assert.equal(gate(quoted.dir, 'gh pr create'), 0, 'backticks and ./ are accepted')

  const comments = tempRepo({
    'packages/billing/src/modules/billing/lib/a.ts': '// old comment\nexport const a = 1\n',
    'src/modules/demo_x/acl.ts': '// old\nexport const features: string[] = []\n',
  })
  execFileSync('git', ['-C', comments.dir, 'switch', '-q', '-c', 'feat/c'])
  writeFileSync(join(comments.dir, 'packages/billing/src/modules/billing/lib/a.ts'), '// new comment\nexport const a = 1\n')
  writeFileSync(join(comments.dir, 'src/modules/demo_x/acl.ts'), '// new\nexport const features: string[] = []\n')
  execFileSync('git', ['-C', comments.dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'comments'])
  // Base for this case is the previous branch tip, so diff only the comment commit.
  execFileSync('git', ['-C', comments.dir, 'branch', '-f', 'main', 'feat/x'])
  const cHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: comments.dir, encoding: 'utf8' }).trim()
  const cOut = join(comments.dir, '.ai', '.verification', 'feat-c')
  mkdirSync(cOut, { recursive: true })
  writeFileSync(join(cOut, 'report.md'), `head: ${cHead}\nverdict: PASS\nspec: none - comments\n`)
  assert.equal(gate(comments.dir, 'gh pr create'), 0, 'comment-only edit of acl.ts is not an ACL change')

  const tooling = tempRepo(Object.fromEntries([...Array(12).keys()].map((n) => [`scripts/s${n}.mjs`, 'x\n'])))
  const toolingOut = writeReport(tooling.dir, `head: ${tooling.head}\nverdict: PASS\nspec: none - tooling\n`)
  writeFileSync(join(toolingOut, 'impact.md'), '# Impact\n')
  assert.equal(gate(tooling.dir, 'gh pr create'), 0, 'large tooling change may declare no spec')

  const docs = tempRepo({ 'manuals/x.md': 'x\n', '.ai/skills/a/SKILL.md': 'x\n' })
  assert.equal(gate(docs.dir, 'gh pr create'), 0, 'docs-only')

  const qa = tempRepo({ '.ai/qa/tests/TC-X.spec.ts': 'x\n' })
  assert.equal(gate(qa.dir, 'gh pr create'), 2, '.ai/qa code is not docs')
})

test('pr-gate: checks the repository the command cd-s into', () => {
  const verified = tempRepo({ 'src/a.ts': 'x\n' })
  writeReport(verified.dir, `head: ${verified.head}\nverdict: PASS\n`)
  const unverified = tempRepo({ 'src/b.ts': 'x\n' })
  assert.equal(gate(verified.dir, `cd ${unverified.dir} && gh pr create`), 2, 'cd into an unverified repo is blocked')
  assert.equal(gate(unverified.dir, `cd ${verified.dir} && gh pr create`), 0, 'cd into a verified repo passes')
  assert.equal(gate(unverified.dir, `cd "${verified.dir}" && gh pr create`), 0, 'quoted cd target')
  assert.equal(gate(unverified.dir, `pushd ${verified.dir} && gh pr create`), 0, 'pushd works like cd')
  assert.equal(gate(verified.dir, `pushd ${unverified.dir} && gh pr create`), 2, 'pushd into an unverified repo')
  assert.equal(gate(verified.dir, `WT=${unverified.dir}; cd "$WT" && gh pr create`), 2, 'variable target fails closed')
  assert.equal(gate(verified.dir, 'cd - && gh pr create'), 2, 'cd - fails closed')
  assert.equal(gate(verified.dir, 'cd /does/not/exist && gh pr create'), 2, 'missing dir fails closed')
  assert.equal(gate(verified.dir, `cd "$WT" && git status`), 0, 'unresolvable cd without gh is fine')
})

test('guard-generated: blocks generated and vendored paths only', () => {
  const { dir } = tempRepo({ 'src/a.ts': 'x\n' })
  const edit = (p) => run('guard-generated.mjs', { cwd: dir, tool_input: { file_path: join(dir, p) } }).code
  for (const p of ['.mercato/generated/x.ts', 'node_modules/a/b.js', 'packages/cpq/dist/x.js', 'packages/billing/generated/x.ts']) {
    assert.equal(edit(p), 2, p)
  }
  for (const p of ['packages/cpq/src/modules/cpq/x.ts', 'src/modules/demo_gix/x.ts', 'generated-notes.md']) {
    assert.equal(edit(p), 0, p)
  }
})

test('post-edit-reminders: right reminder, once per session and kind', () => {
  const { dir } = tempRepo({ 'src/a.ts': 'x\n' })
  const session = `t-${process.pid}-${Date.now()}`
  const edit = (p) => run('post-edit-reminders.mjs', { session_id: session, cwd: dir, tool_input: { file_path: p } }).out
  assert.match(edit('src/modules/demo_x/data/entities.ts'), /yarn mercato db generate/)
  assert.match(edit('packages/billing/src/modules/billing/data/entities.ts'), /hand-write the migration/)
  assert.equal(edit('packages/billing/src/modules/billing/data/entities.ts'), '', 'second package entity edit is silent')
  assert.match(edit('packages/cpq/src/modules/cpq/api/quotes/route.ts'), /openApi/)
  assert.match(edit('packages/cpq/src/modules/cpq/backend/cpq/quotes/page.tsx'), /never show a raw id/)
  assert.equal(edit('packages/cpq/src/modules/cpq/lib/x.ts'), '', 'no rule for plain lib files')
})
