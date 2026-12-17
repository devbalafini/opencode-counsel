# Architecture

`src/core` contains pure configuration, model parsing, redaction, context and
diff packing, review formatting, quota transitions, and loop detection.
`src/adapter-v2` reads the location's config, maps OpenCode's transcript into
entries, collects Git patches, and binds the V2 tools, commands, hooks, and RPC.
The Bun build emits one server bundle (`dist/plugin.js`) and the separate
`dist/tui.js` entrypoint required by OpenCode for client-side commands.
Both load `@opencode/plugin` from the OpenCode host. The published package
ships `@opencode/schema` as a runtime dependency and declares the host SDK
as an optional peer; the SDK is installed directly only for development.

## Consultation

1. Reserve one in-flight slot per executor session. Read its context and, for a
   review, use Git metadata to narrow the working-tree candidates before
   requesting read permission. Collect approved patches using literal arguments
   and a verified base revision. Redact source text before packing it.
2. Reserve a V2 child ID, register it in memory, then create the child with an
   explicit parent, model, durable marker, and wildcard tool denial. Make a
   transient generation request; the `generate` hook replaces assembled messages and system
   instructions with Counsel's isolated payload and clears tools. A
   `tool.execute.before` hook rejects executions in guarded children. The
   request does not admit a child turn or send a native completion notice.
3. Read the returned text and reported usage. Format the first complete object
   that matches the review schema. On transient provider failures or unusable
   replies, delete that child and try the next model within budget. Tool
   cancellation and plugin unload abort the request. Deletion runs with its own
   deadline. A child whose removal failed stays guarded; its durable marker
   blocks Counsel calls after reload as well.
4. Commit quota only for usable replies; otherwise refund the reservation.
   Start cooldown for dispatched requests and count any reported spend. Clear session state on
   archive, deletion, move, and plugin unload.

## Controls

Both the server command and TUI RPC write in-memory location overrides. The
TUI's OpenCode model inventory powers its picker. Side files are read on use;
runtime overrides survive side-file edits for their respective keys. The
stuck detector uses a bounded history of tool results and only adds feedback.
Advisor tools never get called by a hook.
