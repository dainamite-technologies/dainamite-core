# Lessons learned

Non-obvious, verified lessons from working on this repo: framework behaviour,
pitfalls, root causes. One file per area. Read the file for your area before you
start; add a lesson when you learn something the code and docs do not already
say. How to write and maintain entries:
[`../skills/lessons/SKILL.md`](../skills/lessons/SKILL.md).

| File | Area | Read when |
|---|---|---|
| [framework.md](framework.md) | Open Mercato framework | Any module work: routes, DI, events, UI, ACL, generators |
| [mikro-orm-zod.md](mikro-orm-zod.md) | MikroORM / Zod | Entities, queries, validators |
| [cpq.md](cpq.md) | `@dainamite/cpq` | Anything in `packages/cpq` |
| [billing.md](billing.md) | `@dainamite/billing`, `@dainamite/cpq-billing-connector` | Anything in `packages/billing` or the connector |
| [packaging.md](packaging.md) | Build, migrations, changesets, release | Any change in `packages/*`, entity changes, releases |
| [environment.md](environment.md) | Local env, dev server, Playwright, browser automation | Running the app, tests, smoke checks |

A new area gets its own file and a row in this table. Do not put lessons in
this README.

Entry format (newest first within a file):

```
- **<one-line lesson>** (YYYY-MM-DD, <PR / commit / file>)
  <why it matters / what to do instead, 1-3 lines>
```
