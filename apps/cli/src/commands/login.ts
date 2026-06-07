import { Command } from "commander";
import chalk from "chalk";
import { getApi } from "../lib/api.js";
import { saveConfig } from "../lib/config.js";

export const loginCommand = new Command("login")
  .description("Authenticate with Waypoint API")
  .requiredOption("-e, --email <email>", "Email address")
  .requiredOption("-p, --password <password>", "Password")
  .action(async (opts) => {
    try {
      const api = getApi();
      const { data } = await api.post("/auth/login", {
        email: opts.email,
        password: opts.password,
      });

      if (data.success) {
        saveConfig({
          apiUrl: process.env.WAYPOINT_API_URL ?? "http://localhost:3001",
          accessToken: data.data.accessToken,
          refreshToken: data.data.refreshToken,
        });
        console.log(chalk.green("✓ Logged in successfully"));
      } else {
        console.error(chalk.red(`✗ Login failed: ${data.error?.message}`));
      }
    } catch (err: any) {
      console.error(chalk.red(`✗ ${err.response?.data?.error?.message ?? err.message}`));
    }
  });
