---
type: regex
pattern: '(3|three).{0,40}(5|five)'
flags: i
target:
  source: file
  path: .checkpoint/STATE.md
---
The open question about 3 vs 5 retries is kept.
