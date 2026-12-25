import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PREVIEW_DATA_SWEEP_LIMIT,
  selectPreviewDataSweep,
  sweepOrphanPreviewData,
} from './preview-data-sweep';
import { previewWorkerName } from './preview-names';
import {
  publishedProjectRole,
  publishedProjectSchema,
} from './published-db';

const LIVE = 'proj-data-live';
const DELETED = 'proj-data-deleted';
const NO_WORKER = 'proj-data-no-worker';
const GONE = 'proj-data-gone';
const LIVE_SCHEMA = publishedProjectSchema(LIVE);
const DELETED_SCHEMA = publishedProjectSchema(DELETED);
const NO_WORKER_SCHEMA = publishedProjectSchema(NO_WORKER);
const GONE_SCHEMA = publishedProjectSchema(GONE);

const PROJECTS = [
  { id: LIVE, deleted: false },
  { id: DELETED, deleted: true },
  { id: NO_WORKER, deleted: false },
];

const WORKERS = new Set([
  previewWorkerName(LIVE),
  previewWorkerName(DELETED),
]);

test('a schema is kept only when its project is live and its preview Worker exists', () => {
  const targets = selectPreviewDataSweep({
    schemas: [
      LIVE_SCHEMA,
      DELETED_SCHEMA,
      NO_WORKER_SCHEMA,
      GONE_SCHEMA,
      'public',
      'fp_app_bad-name',
      'fp_verify_other',
      LIVE_SCHEMA,
    ],
    projects: PROJECTS,
    workers: WORKERS,
    workersKnown: true,
  });

  assert.deepEqual(
    targets,
    [DELETED_SCHEMA, NO_WORKER_SCHEMA, GONE_SCHEMA].sort(),
    'a deleted project, a missing Worker and a gone project are swept; the live one stays'
  );
});

test('an unknown Worker list sweeps nothing', () => {
  assert.deepEqual(
    selectPreviewDataSweep({
      schemas: [LIVE_SCHEMA, DELETED_SCHEMA, GONE_SCHEMA],
      projects: PROJECTS,
      workers: WORKERS,
      workersKnown: false,
    }),
    [],
    'a failed list must never look like every Worker is gone'
  );
});

test('one scheduled selection is bounded by its limit', () => {
  assert.equal(PREVIEW_DATA_SWEEP_LIMIT > 0, true);
  assert.deepEqual(
    selectPreviewDataSweep({
      schemas: [GONE_SCHEMA, DELETED_SCHEMA, NO_WORKER_SCHEMA],
      projects: PROJECTS,
      workers: new Set(),
      workersKnown: true,
      limit: 1,
    }),
    [DELETED_SCHEMA, GONE_SCHEMA, NO_WORKER_SCHEMA].sort().slice(0, 1)
  );
});

test('the scheduled sweep drops orphan schemas and roles, never a live preview', async () => {
  const droppedSchemas: string[] = [];
  const result = await sweepOrphanPreviewData(
    {},
    {
      listSchemas: async () => [
        LIVE_SCHEMA,
        DELETED_SCHEMA,
        NO_WORKER_SCHEMA,
        GONE_SCHEMA,
      ],
      listProjects: async () => PROJECTS,
      listWorkers: async () => ({
        ok: true,
        workers: [...WORKERS],
      }),
      dropSchema: async (schema) => {
        droppedSchemas.push(schema);
        return { dropped: true, roleDropped: true };
      },
      dropUnusedRoles: async () => ['fp_role_orphan'],
    }
  );

  assert.equal(result.scanned, 4);
  assert.deepEqual(
    result.dropped,
    [DELETED_SCHEMA, NO_WORKER_SCHEMA, GONE_SCHEMA].sort()
  );
  assert.deepEqual(
    droppedSchemas.sort(),
    [DELETED_SCHEMA, NO_WORKER_SCHEMA, GONE_SCHEMA].sort()
  );
  assert.equal(droppedSchemas.includes(LIVE_SCHEMA), false);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(
    [...result.rolesDropped].sort(),
    [
      publishedProjectRole(DELETED_SCHEMA),
      publishedProjectRole(NO_WORKER_SCHEMA),
      publishedProjectRole(GONE_SCHEMA),
      'fp_role_orphan',
    ].sort()
  );
  assert.equal(result.skipped, null);
});

test('a failed Worker list skips schema drops but still cleans unused roles', async () => {
  let schemaDropped = false;
  const result = await sweepOrphanPreviewData(
    {},
    {
      listSchemas: async () => [GONE_SCHEMA],
      listProjects: async () => PROJECTS,
      listWorkers: async () => ({
        ok: false,
        workers: [],
        detail: 'Cloudflare rejected the token.',
      }),
      dropSchema: async () => {
        schemaDropped = true;
        return { dropped: true };
      },
      dropUnusedRoles: async () => ['fp_role_orphan'],
    }
  );

  assert.equal(schemaDropped, false, 'no schema is dropped without the Worker list');
  assert.equal(result.skipped, 'workers_unavailable');
  assert.equal(result.detail, 'Cloudflare rejected the token.');
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.rolesDropped, ['fp_role_orphan']);
});

test('a failed project or schema read drops nothing', async () => {
  let sideCalls = 0;
  const result = await sweepOrphanPreviewData(
    {},
    {
      listSchemas: async () => {
        throw new Error('the store is down');
      },
      listProjects: async () => PROJECTS,
      listWorkers: async () => {
        sideCalls += 1;
        return { ok: true, workers: [] };
      },
      dropSchema: async () => {
        sideCalls += 1;
        return { dropped: true };
      },
      dropUnusedRoles: async () => {
        sideCalls += 1;
        return [];
      },
    }
  );

  assert.equal(result.skipped, 'database_unavailable');
  assert.equal(sideCalls, 0, 'nothing is read or dropped after a failed read');
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.rolesDropped, []);
});

test('one failed schema drop does not stop the remaining cleanup', async () => {
  const dropped: string[] = [];
  const result = await sweepOrphanPreviewData(
    {},
    {
      listSchemas: async () => [GONE_SCHEMA, NO_WORKER_SCHEMA],
      listProjects: async () => PROJECTS,
      listWorkers: async () => ({ ok: true, workers: [] }),
      dropSchema: async (schema) => {
        if (schema === GONE_SCHEMA) throw new Error('drop denied');
        dropped.push(schema);
        return { dropped: true };
      },
      dropUnusedRoles: async () => [],
    }
  );

  assert.deepEqual(result.failed, [GONE_SCHEMA]);
  assert.deepEqual(dropped, [NO_WORKER_SCHEMA]);
  assert.deepEqual(result.dropped, [NO_WORKER_SCHEMA]);
});
