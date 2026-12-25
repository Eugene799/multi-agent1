// Scratch: publish one generated project through the real publish path and
// report what Cloudflare was given. Not part of the product.
import { generateProjectFileTree } from '../lib/forgepilot/engine';
import { compilePreviewApp } from '../lib/forgepilot/preview-build';
import {
  buildPreviewWorker,
  previewWorkerName,
  publishBuildPreview,
} from '../lib/forgepilot/deploy-publish';
import type { BuildProject } from '../lib/forgepilot/types';

const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
if (!token || !accountId) {
  console.error('CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID missing');
  process.exit(1);
}

const files = generateProjectFileTree(
  'SLA Compliance Portal',
  'Track SLA compliance and webhook reconciliation for platform operations',
  'fullstack-web-app'
);

const project = {
  id: 'proj-sla-portal',
  name: 'SLA Compliance Portal',
  checkpointVersion: 7,
  files,
} as unknown as BuildProject;

const compileStart = performance.now();
const built = compilePreviewApp(project);
const compileMs = performance.now() - compileStart;
if (!built.ok) {
  console.error('build failed:', built.error);
  process.exit(1);
}

const moduleSource = buildPreviewWorker(built.app);
console.log(
  JSON.stringify(
    {
      workerName: previewWorkerName(project.id),
      compileMs: Math.round(compileMs),
      moduleBytes: Buffer.byteLength(moduleSource),
      appJsBytes: Buffer.byteLength(built.app.js),
      cssBytes: Buffer.byteLength(built.app.css),
      modules: Object.keys(built.app.modules),
    },
    null,
    2
  )
);

const publishStart = performance.now();
const result = await publishBuildPreview(project, { token, accountId });
console.log(
  JSON.stringify(
    { ...result, publishMs: Math.round(performance.now() - publishStart) },
    null,
    2
  )
);
if (!result.published) process.exit(1);
