/**
 * Refresh the model price snapshot from models.dev.
 *
 * Run with: bun run prices:sync
 */
import { syncPrices } from "../apps/api/src/services/pricing.js";
import { prisma } from "../apps/api/src/services/prisma.js";

try {
  const report = await syncPrices();

  console.log(`models.dev providers in catalog: ${report.fetchedProviders}`);
  console.log(
    `models considered: ${report.fetchedModels} | priced: ${report.pricedModels} | skipped (no cost): ${report.skippedUnpriced}`,
  );
  console.log(`upserted: ${report.upserted}\n`);
  console.log("coverage by Waypoint provider:");
  for (const c of report.coverage) {
    const target = c.modelsDev ?? "(not in catalog -> requests recorded unpriced)";
    console.log(`  ${c.waypoint.padEnd(16)} -> ${String(target).padEnd(52)} ${c.models} models`);
  }
  console.log(`\nsynced at ${report.syncedAt}`);
} finally {
  await prisma.$disconnect();
}
