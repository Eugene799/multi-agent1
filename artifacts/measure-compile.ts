import { generateProjectFileTree } from '../lib/forgepilot/engine';
import { compilePreviewApp } from '../lib/forgepilot/preview-build';
const files = generateProjectFileTree('SLA Compliance Portal', 'Track SLA compliance', 'fullstack-web-app');
const project = { id: 'proj-sla-portal', name: 'SLA Compliance Portal', checkpointVersion: 7, files };
const times: number[] = [];
for (let i = 0; i < 6; i += 1) {
  const start = performance.now();
  const built = compilePreviewApp(project as never);
  times.push(Math.round((performance.now() - start) * 100) / 100);
  if (!built.ok) throw new Error(built.error);
}
console.log('compile ms per run:', times.join(', '));
console.log('warm (median of last 4):', times.slice(2).sort((a, b) => a - b)[1]);
