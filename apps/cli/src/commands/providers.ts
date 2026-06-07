import { Command } from "commander";
import chalk from "chalk";
import { getApi } from "../lib/api.js";
import { loadConfig } from "../lib/config.js";

export const providersCommand = new Command("providers")
  .description("List available LLM providers")
  .action(async () => {
    const config = loadConfig();
    const api = getApi(config.accessToken);

    try {
      const { data } = await api.get("/providers");
      if (data.success) {
        console.log(chalk.bold("\nAvailable Providers:\n"));
        for (const p of data.data) {
          console.log(`  ${chalk.cyan(p.label.padEnd(20))} ${chalk.gray(p.type)}`);
        }
        console.log();
      }
    } catch (err: any) {
      console.error(chalk.red(`✗ ${err.message}`));
    }
  });
