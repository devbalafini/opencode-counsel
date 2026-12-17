# Changelog

## 0.1.1

- Keep ordinary assignments, type declarations, and Bearer documentation intact while redacting credentials.
- Accept review JSON surrounded by prose and try the next advisor when a reply is unusable. Major or blocker findings override an approval.
- Add `maxOutputTokens`, with a larger default for reviews and guidance when an unusable reply appears to have hit the limit.
- Keep quoted ignored paths, Basic authorization credentials, and escaped dotenv secrets out of advisor requests. Invalid plugin options block consultations.
- Skip malformed model IDs during failover, accept valid reviews after example objects, and bound advisor cleanup during cancellation and unload.
- Skip clean files during working-tree review and omit files restored unchanged after staged deletion.
- Update development dependency overrides to address the reported audit advisories.

## 0.1.0

- OpenCode V2 strategic advice, structured Git diff review, and session status.
- Live configuration, a TUI model picker, and server slash commands.
- Tool-free advisor children, ordered failover, cancellation, quotas, and usage.
- Redacted context and Git diffs, loop nudges, and an optional reminder.
