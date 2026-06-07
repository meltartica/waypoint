import { Command } from "commander";
import chalk from "chalk";
import { getApi } from "../lib/api.js";
import { loadConfig } from "../lib/config.js";

export const accountsCommand = new Command("accounts")
  .description("Manage provider accounts")
  .action(async () => {
    const config = loadConfig();
    const api = getApi(config.accessToken);

    try {
      const { data } = await api.get("/accounts");
      if (data.success) {
        console.log(chalk.bold("\nYour Accounts:\n"));
        if (data.data.length === 0) {
          console.log(chalk.gray("  No accounts configured. Use the web dashboard to add one."));
        }
        for (const a of data.data) {
          const status = a.active ? chalk.green("active") : chalk.red("inactive");
          console.log(`  ${chalk.cyan(a.provider.padEnd(20))} ${status}`);
        }
        console.log();
      }
    } catch (err: any) {
      console.error(chalk.red(`✗ ${err.message}`));
    }
  });
