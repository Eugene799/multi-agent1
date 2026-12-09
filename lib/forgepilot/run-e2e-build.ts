import { executeFullStackE2EBuild } from './e2e-runner';

async function main() {
  console.log('================================================================');
  console.log('ForgePilot Full-Stack E2E Build Runner (5-Stage Pipeline)');
  console.log('================================================================');

  const result = await executeFullStackE2EBuild();

  console.log(`Run ID:       ${result.runId}`);
  console.log(`Project:      ${result.projectName}`);
  console.log(`Project Type: ${result.projectType} (${result.profile} profile)`);
  console.log(`Auto Router:  Lead = ${result.autoRouterDecision.lead} | Order = ${result.autoRouterDecision.order.join(' -> ')}`);
  console.log(`Reason:       ${result.autoRouterDecision.reason}`);
  console.log(`DAG Graph:    ${result.dagGraph.nodes.length} nodes, ${result.dagGraph.links.length} directed edges, ${result.dagGraph.parallelismFactor}x parallelism`);
  console.log('----------------------------------------------------------------');

  for (const stage of result.stages) {
    console.log(`[Stage ${stage.stageNumber}] ${stage.title} -> ${stage.status.toUpperCase()} (${stage.durationMs}ms)`);
    console.log(`  Summary: ${stage.summary}`);
    for (const detail of stage.details) {
      console.log(`  - ${detail}`);
    }
  }

  console.log('----------------------------------------------------------------');
  console.log(
    `Final Build Quality Score (#60): ${result.qualityScore.overallScore}/100 (${result.qualityScore.grade})`
  );
  console.log(
    `Generated Artifacts: ${result.project.files.length} files | Verification Checks: ${result.project.checks.filter((c) => c.status === 'passed' || c.status === 'repaired').length}/${result.project.checks.filter((c) => c.status !== 'not-run').length} passed (${result.project.checks.filter((c) => c.status === 'not-run').length} did not run)`
  );
  console.log(`Total E2E Execution Time: ${result.totalElapsedMs}ms`);
  console.log('================================================================');
}

main().catch((err) => {
  console.error('E2E Build Failed:', err);
  process.exit(1);
});
