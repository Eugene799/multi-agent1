import { generateProjectFileTree } from '../lib/forgepilot/engine';
import { compilePreviewApp } from '../lib/forgepilot/preview-build';
const files = generateProjectFileTree('SLA Portal', 'Track SLA compliance', 'fullstack-web-app');
const built = compilePreviewApp({ name: 'SLA Portal', files });
if (!built.ok) throw new Error(built.error);
console.log('gaps:', built.app.styleGaps.join(' '));
