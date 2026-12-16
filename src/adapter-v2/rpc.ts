import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";

export const counselRpc = Rpc.define({
  id: "opencode-counsel",
  methods: {
    manage: {
      input: z.strictObject({ sessionID: z.string().optional(), argument: z.string().max(256).optional() }),
      output: z.object({ text: z.string(), models: z.array(z.string()) }),
    },
  },
  events: {},
});
