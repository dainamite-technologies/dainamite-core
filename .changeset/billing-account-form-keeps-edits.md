---
'@dainamite/billing': patch
---

The billing account edit form keeps what the operator typed when a save is refused (for example a renewal grace of 30). Before, the form reset itself to the stored account on every page re-render, so the refused value and the other edits were gone after the error message.
