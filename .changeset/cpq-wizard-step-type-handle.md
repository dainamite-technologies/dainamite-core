---
"@dainamite/cpq": minor
---

Let app modules contribute wizard step types that the built-in wizard run page picks up. The wizard runner now renders each step through the UMES component handle `section:cpq.wizard.step.<type>`, so a module adds a step type with `defineWizardStepType({ type, component })` (from `@dainamite/cpq/modules/cpq/workflows/stepTypeOverrides`) in its generator-discovered `widgets/components.ts`. The handle can also wrap or replace a built-in step type. Types registered with `registerStepType` keep working as the fallback; the "unknown step type" notice names the handle.
