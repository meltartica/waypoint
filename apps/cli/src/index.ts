import { Command } from "commander";
import { loginCommand } from "./commands/login.js";
import { providersCommand } from "./commands/providers.js";
import { accountsCommand } from "./commands/accounts.js";
import { chatCommand } from "./commands/chat.js";
import { statusCommand } from "./commands/status.js";

const program = new Command();

program
  .name("waypoint")
  .description("CLI for Waypoint LLM Gateway")
  .version("1.0.0");

program.addCommand(loginCommand);
program.addCommand(providersCommand);
program.addCommand(accountsCommand);
program.addCommand(chatCommand);
program.addCommand(statusCommand);

program.parse();
