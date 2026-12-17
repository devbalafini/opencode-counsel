# opencode-counsel

Pair a fast OpenCode executor with a stronger model for strategic advice and
Git diff review. The advisor runs without tools and returns advice for the
executor to act on.

## Requirements

- OpenCode V2.5.1 or a compatible V2.5 release.
- Access to an advisor provider through OpenCode.
- Git on the OpenCode server for diff reviews.
- Bun to build from source or package a release.

## Install

### From npm

Install for all projects:

```sh
opencode plugin add opencode-counsel@0.1.1
```

For a single project, add the package to the `plugins` array in its
`opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-counsel@0.1.1"]
}
```

OpenCode installs the package and loads its tools, slash commands, and TUI
picker. Check with `opencode plugin list` from the project or open `/advisor`
in the TUI. Counsel uses the SDK supplied by the OpenCode host; installing
the npm package does not install a second SDK.

If upgrading a pinned install, replace the old version in the same config
file. For a global install managed through the CLI, remove the old pin with
`opencode plugin remove opencode-counsel@0.1.0`, then use the install command above.

### From GitHub

```sh
git clone https://github.com/devbalafini/opencode-counsel.git
cd opencode-counsel
bun install --frozen-lockfile
bun run build
```

In the project where you use OpenCode, add the clone's directory to
`plugins` in `opencode.json`. For a clone next to your project:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["../opencode-counsel"]
}
```

OpenCode resolves relative plugin directories from the config file. The
GitHub checkout contains source; `bun run build` creates the server and TUI
bundles.

### Local development with `bun link`

Run `bun link` in the built clone, then run `bun link opencode-counsel` from
the project where you use OpenCode. Add `"./node_modules/opencode-counsel"`
to that project's `plugins` array. After changing source, rebuild in the
clone and use `/reload` if OpenCode is still using the old bundle.

### Choose your models

Use `/connect` to sign in to your providers. For a starting point, copy the
`model` value from [examples/opencode.json](examples/opencode.json) into your
existing OpenCode config and copy [examples/counsel.json](examples/counsel.json)
to `.opencode/counsel.json`. Keep the `plugins` entry for your chosen install
method.

| Role | Model ID |
| --- | --- |
| Executor | `opencode-go/deepseek-v4.1-flash` — DeepSeek V4.1 Flash 1214 |
| Primary advisor | `openai/gpt-6.2-sol` — GPT-6.2 Sol |
| Fallback advisor | `anthropic/claude-sonnet-5-5` — Claude Sonnet 5.5 |

Confirm availability for your accounts with `opencode models`. Open
`/advisor` to check the effective settings without making a model call.

## Usage

| Command | What it does |
| --- | --- |
| `/advisor` | Show status; in the TUI, optionally open the searchable model picker. |
| `/advisor status` | Show models, quota, reported usage, and config sources. |
| `/advisor anthropic/claude-sonnet-5-5` | Set the primary advisor and keep configured fallback models. |
| `/advisor on` / `/advisor off` | Enable or disable consultations immediately. |
| `/advisor-review focus on retry behavior` | Ask the executor to review the working tree, fix verified findings, and summarize. |

The `/advisor` settings apply to the current OpenCode location until its plugin
instance reloads. For persistent settings, edit a config file.

| Tool | Example arguments |
| --- | --- |
| `ask_advisor` | `{"kind":"stuck","question":"Why do concurrent retries lose this update?","context":"The second write wins after rollback."}` |
| `advisor_review` | `{"scope":"branch","base":"origin/main","focus":"Compatibility","notes":"Old clients still send an empty field."}` |
| `advisor_status` | `{}` |

`working-tree` covers final tracked changes relative to `HEAD` and untracked,
non-ignored files. `staged` covers the index. `branch` covers committed changes
from the merge base; it defaults to `origin/HEAD` or `main`. `files` limits the
working-tree patch to literal repository-relative filenames. Git commands and
review file paths go through OpenCode's shell and read permissions. Empty
reviews are returned locally. Working-tree reviews skip tracked files that
clearly match Git's cached file metadata. When the metadata is inconclusive,
Counsel asks for read permission before Git checks file contents.
The advisor reports a verdict, severity-ranked findings
with locations and fixes, missing tests, and risks. Fix verified blockers and
majors before finishing; re-review at most once.

### Executor instructions

Paste [examples/AGENTS.md](examples/AGENTS.md) into your project's `AGENTS.md`
to make calling the advisor part of the executor's workflow.

## Config

Per key, OpenCode plugin `options` override `.opencode/counsel.json`, which
overrides `~/.config/opencode/counsel.json` (or
`$XDG_CONFIG_HOME/opencode/counsel.json`) and then defaults. Files are read
when used, so edits take effect on the next request. Use the
[JSON Schema](counsel.schema.json) for editor validation.

```jsonc
{
  "plugins": [
    { "package": "opencode-counsel", "options": { "maxCallsPerSession": 8 } }
  ]
}
```

`/advisor` changes override the corresponding settings in memory.
`COUNSEL_ADVISOR_MODEL` prepends a primary model to the resulting list; unset it
to have the picker choose the effective primary. Invalid JSON and rejected
keys are reported in the server log and `/advisor status`. A malformed
`provider/model` value is an actionable call error. An unavailable catalog
model can also fail at call time. Neither prevents the plugin from loading.
If a previously valid file breaks or disappears, its last valid settings stay
in effect until the file is fixed or the plugin reloads. A file that is present
but has never been valid blocks advisor requests until corrected or removed.
Invalid plugin `options` also block consultations, so a typo cannot remove
a privacy or cost limit.

| Key | Default | Meaning |
| --- | --- | --- |
| `advisorModels` | `["openai/gpt-6.2-sol"]` | String or ordered list; first `/` separates provider from model. Failover covers unavailable models, authentication, rate limits, timeouts, provider 5xx errors, and unusable replies such as invalid reviews. |
| `maxCallsPerSession` | `20` | Successful advice and review calls combined. `0` blocks all calls. |
| `maxReviewsPerSession` | `10` | Successful reviews within the total above. `0` blocks reviews. |
| `cooldownSeconds` | `5` | Delay after a request reaches the advisor, even if it returns an unusable result. Local validation and permission failures do not start cooldown. |
| `timeoutSeconds` | `90` | Timeout for preparation and for each model attempt. |
| `maxOutputTokens` | `4096` for advice, `8192` for review | Optional integer from 1 to 128000. If set, applies to both. Reasoning can consume this budget; use a value supported by your advisor models. |
| `maxCostPerSession` | unset | USD cutoff before starting another attempt; a final attempt can exceed it. Failed or interrupted requests may not have complete SDK usage. |
| `transcriptCharBudget` | `24000` | Packed transcript, including pinned first/latest user messages and recent plan or todo state. Errors have priority when space is tight. |
| `diffCharBudget` | `60000` | Overall patch character limit. |
| `perFileDiffCharBudget` | `12000` | Character limit for each file patch. |
| `redact` | `true` | Scrub recognizable key formats, bearer tokens, private keys, and credential values. Ordinary assignments are preserved. |
| `redactPatterns` | `[]` | Extra JavaScript regular expressions, matched globally against outbound text. |
| `ignoreGlobs` | `[]` | Exclude paths from diffs and attributable tool output. Private paths and common vendor, generated, binary, and lock files are also excluded from review. |
| `stuckNudge.enabled` | `true` | Suggest using Counsel when tool failures or edits repeat. This never starts inference. |
| `stuckNudge.repeatedFailures` | `3` | Number of recent matching failures or same-file edits before a nudge; at most once per ten observed tool calls. |
| `injectReminder` | `false` | Add a short executor system reminder. |
| `showAdvisorThinking` | `false` | Accepted for compatibility. The OpenCode V2 transient API does not return reasoning text. |
| `disabled` | `false` | Disable advisor inference, reminders, and nudges. |

Each advisor attempted receives the redacted, packed task context and review
diff. Counsel also matches secret-like values from `.env` and `.env.*` files in
the session's working directory: credential names and high-entropy values
qualify, while booleans, small integers, and common environment names are
skipped. Redaction is pattern-based; unfamiliar secrets or ignored content
pasted into free text can escape filtering. Session quotas and usage
reset when the plugin unloads or the session is archived, deleted, or moved.
OpenCode can retry a transient provider error within the configured model
attempt timeout. A failed attempt can incur provider charges without using a
successful call or review slot. If Counsel reports likely truncation, raise
`maxOutputTokens` or narrow the diff. OpenCode's transient API does not expose a
finish reason, so Counsel uses reported token usage to flag likely truncation.
The executor receives the tool result without a separate child-session completion notice.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

### Manual smoke checklist

Use a disposable repo and test credentials:

1. Launch OpenCode V2.5.1 in the consumer. Open `/advisor`, check status and
   pick a different configured model. Test a direct model ID and `on`/`off`.
   Confirm status changes without using an advisor call.
2. Ask the executor to explicitly call `ask_advisor`. Confirm the expected model
   answers, the child is removed, and quota and available usage are reported.
3. Stage changes, leave other changes unstaged, and add a lockfile, binary, and
   `.env` file. Run `/advisor-review`. Verify the verdict, locations and fixes.
   Repeat using `staged`, `branch`, and `files`. Confirm excluded files are absent.
4. Make the primary provider return a 429 or time out. Confirm failover and
   child removal. Cancel a consultation and check that it consumes no quota.
5. Set the call budget to one and trigger two requests in the same session.
   Confirm the second is blocked. Edit the side file and verify the change is
   picked up. Add a misspelled key and check the status warning.
6. Repeat a failing test command. Confirm one nudge, no advisor usage, and
   that turning off the nudge or the plugin takes effect immediately.

### Live reasoning-model review

Install the packed build in a disposable project and choose a signed-in
reasoning model in `.opencode/counsel.json`. Stage roughly 60 KB of synthetic
changes across several files, with a known logic bug. Start with that model as
the only advisor and `maxOutputTokens: 128`. In a new session, ask the executor
to call `advisor_review` with `{"scope":"staged"}`, then call `advisor_status`.
If the cap leaves the model without a usable reply, check the error guidance,
the unchanged review count, and any reported usage. Remove the override and
repeat to check the verdict and findings. To check live model selection on
failure, prepend an unavailable `provider/model` ID and confirm the result
names the configured fallback. `bun test` covers deterministic invalid review
failover and accounting without provider calls.

### npm release

From a clean release checkout, with Bun and npm installed:

```sh
bun install --frozen-lockfile
npm publish --dry-run
```

The npm lifecycle runs strict TypeScript and Bun tests, then builds both
OpenCode entrypoints. Check the dry-run file list for the bundles, config
schema, examples, and documentation. Once the release is approved, run
`npm publish` from an npm account authorized to publish the package.

Run `bun audit` and `bun audit --production` before a release. The source
checkout overrides vulnerable dependencies pulled in by the development SDK;
those overrides do not update the OpenCode host. To test what npm ships, run
`npm pack`, install the resulting tarball in a clean project, and configure
`"./node_modules/opencode-counsel"` in that project's `plugins` array. Use an
isolated OpenCode config if another Counsel version is installed globally.

## Source tree

```text
.
├── .gitignore
├── ARCHITECTURE.md
├── CHANGELOG.md
├── LICENSE
├── README.md
├── bun.lock
├── counsel.schema.json
├── examples/
│   ├── AGENTS.md
│   ├── counsel.json
│   └── opencode.json
├── package.json
├── scripts/build.ts
├── src/
│   ├── adapter-v2/
│   │   ├── advisor.ts
│   │   ├── git.ts
│   │   ├── plugin.ts
│   │   ├── rpc.ts
│   │   ├── settings.ts
│   │   ├── transcript.ts
│   │   └── tui.ts
│   └── core/
│       ├── config.ts
│       ├── context.ts
│       ├── diff.ts
│       ├── privacy.ts
│       ├── prompts.ts
│       ├── quota.ts
│       └── stuck.ts
├── test/
│   ├── core.test.ts
│   └── integration.test.ts
└── tsconfig.json
```

## References

- [Claude advisor tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool)
  — the executor/advisor pattern.
- [OpenCode plugin installation](https://opencode.ai/docs/plugins/),
  [V2 server plugin API](https://opencode.ai/docs/build/plugins/server/), and
  [TUI plugin API](https://opencode.ai/docs/build/plugins/cli/).
- [OpenCode models](https://opencode.ai/docs/models/) and
  [provider setup](https://opencode.ai/docs/providers/).
