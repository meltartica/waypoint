import { Command } from "commander";
import chalk from "chalk";
import { getApi } from "../lib/api.js";
import { loadConfig } from "../lib/config.js";

export const chatCommand = new Command("chat")
  .description("Send a chat request to Waypoint")
  .argument("<prompt>", "The prompt to send")
  .option("-m, --model <model>", "Model to use", "gpt-4o")
  .action(async (prompt, opts) => {
    const config = loadConfig();
    const api = getApi(config.accessToken);

    try {
      const { data } = await api.post("/v1/chat/completions", {
        model: opts.model,
        messages: [{ role: "user", content: prompt }],
      });

      if (data.choices?.[0]?.message?.content) {
        console.log("\n" + data.choices[0].message.content + "\n");
      } else {
        console.error(chalk.red("✗ No response received"));
      }
    } catch (err: any) {
      console.error(chalk.red(`✗ ${err.response?.data?.error?.message ?? err.message}`));
    }
  });
