import { z } from "zod";
import { configSchema } from "../src/core/config";

const result = await Bun.build({
  entrypoints: ["src/adapter-v2/plugin.ts", "src/adapter-v2/tui.ts"],
  target: "node",
  outdir: "./dist",
  external: ["@opencode/*"],
});
if (!result.success) throw new AggregateError(result.logs, "Counsel build failed");
await Bun.write("counsel.schema.json", `${JSON.stringify(z.toJSONSchema(configSchema, { io: "input" }), null, 2)}\n`);
