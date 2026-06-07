import { Command } from "commander";
import chalk from "chalk";
import { getApi } from "../lib/api.js";
import { loadConfig } from "../lib/config.js";

export const statusCommand = new Command("status")
  .description("Check Waypoint API status")
  .action(async () => {
    const config = loadConfig();
    const api = getApi(config.accessToken);

    try {
      const { data } = await api.get("/health");
      console.log(chalk.green(`✓ API is ${data.status}`));
      console.log(`  Timestamp: ${data.timestamp}`);
    } catch {
      console.error(chalk.red("✗ API is unreachable"));
    }
  });
