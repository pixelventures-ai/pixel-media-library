import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { eq } from 'drizzle-orm';
import { editPlans, getDb } from '@pixel-media-library/db';
import { exportEditPlan } from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env.local') });

async function main() {
  const args = process.argv.slice(2);
  let targetPlanId: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--plan-id' && args[i + 1]) {
      targetPlanId = args[i + 1]!;
      i++;
    }
  }

  const db = getDb();
  const planIds = targetPlanId
    ? [targetPlanId]
    : (
        await db
          .select({ id: editPlans.id })
          .from(editPlans)
          .where(eq(editPlans.status, 'approved'))
      ).map((r) => r.id);

  if (planIds.length === 0) {
    console.log('[export:run] No approved edit plans pending.');
    return;
  }

  console.log(`[export:run] Exporting ${planIds.length} approved edit plan(s)...`);
  for (const id of planIds) {
    const res = await exportEditPlan(id);
    if (res.ok) {
      console.log(`[export:run] OK plan=${id}`);
      console.log(`  Dir:      ${res.exportDir}`);
      console.log(`  MP4:      ${res.outputVideoPath}`);
      console.log(`  FCPXML:   ${res.outputFcpxmlPath}`);
      console.log(`  Manifest: ${res.manifestPath}`);
    } else {
      console.error(`[export:run] FAILED plan=${id}: ${res.error}`);
      if (res.exportDir) console.error(`  Preserved export dir: ${res.exportDir}`);
      if (res.outputVideoPath) console.error(`  Preserved rough cut:  ${res.outputVideoPath}`);
      if (res.outputFcpxmlPath) console.error(`  Preserved FCPXML:     ${res.outputFcpxmlPath}`);
      if (res.manifestPath) console.error(`  Preserved manifest:   ${res.manifestPath}`);
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error('[export:run] error:', err);
  process.exit(1);
});
