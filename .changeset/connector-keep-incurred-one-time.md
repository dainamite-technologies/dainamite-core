---
"@dainamite/cpq-billing-connector": patch
---

An Amend keeps a removed one-time billing item whose charge is already incurred. A plan change effective on the installation day used to end the removed one-time installation item the day before its start, so the installation was never billed. The amended subscriber now leaves a `one_time` item whose bill start is on or before the effective date as it is (`keepIncurredOneTime` in `lib/arcEndDate.ts`). A one-time item that would charge after the effective date still ends before its start. Cancel, supersede and terminate are unchanged.
