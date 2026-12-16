import { Plugin } from "@opencode/plugin/tui";
import { counselRpc } from "./rpc";

export default Plugin.define({
  id: "opencode-counsel.tui",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "opencode-counsel.advisor",
        title: "Counsel: advisor status and model",
        slash: { name: "advisor", arguments: true },
        palette: true,
        async run(input) {
          const route = ctx.ui.router.current();
          const sessionID = route.type === "session" ? route.sessionID : undefined;
          const location = (sessionID ? ctx.data.session.get(sessionID)?.location : undefined)
            ?? ctx.location ?? ctx.data.location.default();
          const rpc = ctx.client.rpc(counselRpc);
          const argument = input?.trim();
          try {
            const status = await rpc.manage({ sessionID, argument }, { location });
            if (argument) {
              await ctx.ui.dialog.alert({ title: "Counsel", message: status.text });
              return;
            }
            if (!await ctx.ui.dialog.confirm({
              title: "Counsel", message: status.text, label: { confirm: "Pick a model", cancel: "Close" },
            })) return;
            const available = (await ctx.client.model.list({ location, types: ["chat"] })).data;
            const choices = new Map(available.map((model) => [`${model.providerID}/${model.id}`, model]));
            const model = await ctx.ui.dialog.select({
              title: "Primary advisor model",
              current: status.models[0],
              options: [...choices].map(([value, item]) => ({
                value, title: item.name, description: value, category: item.providerID,
              })),
            });
            if (model) {
              const updated = await rpc.manage({ sessionID, argument: model }, { location });
              await ctx.ui.dialog.alert({ title: "Counsel", message: updated.text });
            }
          } catch (error) {
            await ctx.ui.dialog.alert({ title: "Counsel", message: error instanceof Error ? error.message : "Counsel is unavailable." });
          }
        },
      }],
    }));
  },
});
