## When to use Counsel

- Call `ask_advisor` after two failed attempts at the same problem. State what
  failed, what you observed, and what decision you need help with (`kind: stuck`).
- Consult before a hard-to-undo change or architecture decision, or when ambiguity
  changes the plan (`design` or `plan`). Ask the user about product requirements
  the advisor cannot resolve from evidence.
- Before declaring non-trivial work done, run your checks and ask for a `verify`
  pass if correctness, compatibility, or test coverage is still uncertain.
- After implementing and testing substantial code changes, call `advisor_review`.
  Use `working-tree` for local work, `staged` for the index, `branch` for a
  committed branch, or `files` for specific repository-relative paths. Explain
  intended behavior in `notes` if it is not obvious from the conversation.
- Verify findings against the code. Fix verified blockers and majors, rerun the
  relevant tests, and re-review at most once. Summarize fixes and remaining risks.
- Skip trivial lookups and mechanical changes. Use `advisor_status` to inspect
  quota or settings without spending an advisor call.
