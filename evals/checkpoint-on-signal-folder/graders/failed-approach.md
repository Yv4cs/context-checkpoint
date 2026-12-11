---
type: regex
pattern: tenacity
target:
  source: file
  path: .checkpoint/STATE.md
---
The dropped tenacity approach is recorded, so it is not retried.
