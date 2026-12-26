import { AgentDefinition, AgentId, BuildProject } from './types';
import { applyControlledFilePatch, runVerificationPipeline } from './engine';

export interface PlatformAgentCensus {
  coreOrchestrationCount: number;
  domainSpecialistCount: number;
  advancedLabSpecialistCount: number;
  namedPersistentRosterTotal: number;
  metaRouterCount: number;
  ephemeralSwarmCapacity: number;
  grandTotalPlatformAgents: number;
  coreAgents: AgentDefinition[];
  domainSpecialists: AgentDefinition[];
  advancedLabSpecialists: AgentDefinition[];
}

export function calculatePlatformAgentCensus(
  agentsCatalog: AgentDefinition[]
): PlatformAgentCensus {
  const coreAgents = agentsCatalog.filter(
    (a) => !a.isNewlyAddedSpecialist && !a.isAdvancedLabSpecialist
  );
  const domainSpecialists = agentsCatalog.filter((a) =>
    Boolean(a.isNewlyAddedSpecialist)
  );
  const advancedLabSpecialists = agentsCatalog.filter((a) =>
    Boolean(a.isAdvancedLabSpecialist)
  );
  const namedPersistentRosterTotal = agentsCatalog.length;
  const metaRouterCount = 1;
  const ephemeralSwarmCapacity = 4;
  return {
    coreOrchestrationCount: coreAgents.length,
    domainSpecialistCount: domainSpecialists.length,
    advancedLabSpecialistCount: advancedLabSpecialists.length,
    namedPersistentRosterTotal,
    metaRouterCount,
    ephemeralSwarmCapacity,
    grandTotalPlatformAgents:
      namedPersistentRosterTotal + metaRouterCount + ephemeralSwarmCapacity,
    coreAgents,
    domainSpecialists,
    advancedLabSpecialists,
  };
}

export interface ErColumnSpec {
  name: string;
  sqlType: string;
  isPrimaryKey?: boolean;
  isForeignKey?: boolean;
  referencesTable?: string;
}

export interface ErTableNode {
  tableName: string;
  ownerAgentId: AgentId;
  columns: ErColumnSpec[];
}

export interface ErRelationEdge {
  id: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  cardinality: '1:1' | '1:N' | 'N:1';
}

export interface ErSchemaGraph {
  tables: ErTableNode[];
  relations: ErRelationEdge[];
  generatedDrizzleCode: string;
  generatedSqlMigration: string;
}

function ownerForTable(tableName: string): AgentId {
  if (/user|auth|session|account/i.test(tableName)) return 'authentication-agent';
  if (/audit|event|log|security/i.test(tableName)) return 'security-agent';
  return 'database-engineer';
}

function parseSqlTables(content: string): ErTableNode[] {
  const tables: ErTableNode[] = [];
  const tablePattern =
    /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+"?([a-zA-Z0-9_]+)"?\s*\(([\s\S]*?)\);/gi;
  for (const match of content.matchAll(tablePattern)) {
    const tableName = match[1].toLowerCase();
    const body = match[2];
    const columns: ErColumnSpec[] = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim().replace(/,$/, '');
      if (
        !line ||
        /^(PRIMARY|UNIQUE|CONSTRAINT|FOREIGN|CHECK|INDEX)\b/i.test(line)
      ) {
        continue;
      }
      const colMatch = /^"?([a-zA-Z0-9_]+)"?\s+([a-zA-Z0-9_()]+)(.*)$/.exec(line);
      if (!colMatch) continue;
      const name = colMatch[1].toLowerCase();
      const sqlType = colMatch[2].toUpperCase();
      const rest = colMatch[3] || '';
      const refMatch = /REFERENCES\s+"?([a-zA-Z0-9_]+)"?/i.exec(rest);
      columns.push({
        name,
        sqlType,
        isPrimaryKey: /PRIMARY\s+KEY/i.test(rest),
        isForeignKey: Boolean(refMatch),
        referencesTable: refMatch ? refMatch[1].toLowerCase() : undefined,
      });
    }
    if (columns.length > 0) {
      tables.push({ tableName, ownerAgentId: ownerForTable(tableName), columns });
    }
  }
  return tables;
}

export function parseErSchemaFromProject(project: BuildProject): ErSchemaGraph {
  const tableMap = new Map<string, ErTableNode>();

  const sqlFiles = project.files
    .filter((f) => /\.sql$/i.test(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sqlFiles) {
    for (const table of parseSqlTables(file.content)) {
      if (!tableMap.has(table.tableName)) {
        tableMap.set(table.tableName, table);
      }
    }
  }

  const schemaFile = project.files.find((f) => f.path === 'src/db/schema.ts');
  if (schemaFile) {
    const markerPattern =
      /\/\/ ER_WORKBENCH_TABLE:([a-z0-9_]+):([a-z0-9_]+):([A-Z0-9()]+)/g;
    for (const match of schemaFile.content.matchAll(markerPattern)) {
      const [, tableName, columnName, sqlType] = match;
      const existing = tableMap.get(tableName);
      if (existing) {
        if (!existing.columns.some((c) => c.name === columnName)) {
          existing.columns.push({ name: columnName, sqlType });
        }
      } else {
        tableMap.set(tableName, {
          tableName,
          ownerAgentId: ownerForTable(tableName),
          columns: [
            { name: 'id', sqlType: 'UUID', isPrimaryKey: true },
            { name: columnName, sqlType },
          ],
        });
      }
    }

    const interfacePattern =
      /export\s+interface\s+([A-Za-z0-9_]+)Row\s*\{([\s\S]*?)\}/g;
    for (const match of schemaFile.content.matchAll(interfacePattern)) {
      const tableName = match[1]
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase();
      if (tableMap.has(tableName)) continue;
      const columns: ErColumnSpec[] = [];
      for (const rawLine of match[2].split('\n')) {
        const colMatch = /^\s*([a-zA-Z0-9_]+)\s*:\s*(string|number|boolean)\s*;?/.exec(
          rawLine
        );
        if (!colMatch) continue;
        const name = colMatch[1];
        columns.push({
          name,
          sqlType:
            colMatch[2] === 'number'
              ? 'INTEGER'
              : colMatch[2] === 'boolean'
                ? 'BOOLEAN'
                : 'TEXT',
          isPrimaryKey: name === 'id',
        });
      }
      if (columns.length > 0) {
        tableMap.set(tableName, {
          tableName,
          ownerAgentId: ownerForTable(tableName),
          columns,
        });
      }
    }
  }

  return synthesizeErGraphArtifacts(Array.from(tableMap.values()));
}

export function synthesizeErGraphArtifacts(
  tables: ErTableNode[]
): ErSchemaGraph {
  const relations: ErRelationEdge[] = [];
  for (const tbl of tables) {
    for (const col of tbl.columns) {
      if (col.isForeignKey && col.referencesTable) {
        relations.push({
          id: `rel-${tbl.tableName}-${col.name}-${col.referencesTable}`,
          fromTable: tbl.tableName,
          fromColumn: col.name,
          toTable: col.referencesTable,
          toColumn: 'id',
          cardinality: 'N:1',
        });
      }
    }
  }

  const sqlBlocks = tables.map((tbl) => {
    const colLines = tbl.columns.map((c) => {
      const pk = c.isPrimaryKey ? ' PRIMARY KEY' : '';
      const fk =
        c.isForeignKey && c.referencesTable
          ? ` REFERENCES ${c.referencesTable}(id) ON DELETE CASCADE`
          : '';
      return `  ${c.name} ${c.sqlType} NOT NULL${pk}${fk}`;
    });
    return `CREATE TABLE IF NOT EXISTS ${tbl.tableName} (\n${colLines.join(',\n')}\n);`;
  });

  const generatedSqlMigration = `-- Visual ER Workbench Auto-Generated Migration\n${sqlBlocks.join('\n\n')}\n`;

  const tsInterfaces = tables.map((tbl) => {
    const pascal = tbl.tableName
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join('');
    const fields = tbl.columns
      .map((c) => {
        const tsType =
          c.sqlType.includes('INT') ||
          c.sqlType.includes('NUMERIC') ||
          c.sqlType.includes('SERIAL')
            ? 'number'
            : c.sqlType.includes('BOOL')
              ? 'boolean'
              : 'string';
        return `  ${c.name}: ${tsType};`;
      })
      .join('\n');
    return `export interface ${pascal}Row {\n${fields}\n}`;
  });

  const generatedDrizzleCode = `// src/db/schema.ts — synchronized from the project ER schema\n${tsInterfaces.join('\n\n')}\n`;

  return {
    tables,
    relations,
    generatedDrizzleCode,
    generatedSqlMigration,
  };
}

export function addTableOrColumnToErSchema(
  project: BuildProject,
  currentGraph: ErSchemaGraph,
  params: {
    tableName: string;
    columnName: string;
    sqlType: string;
    referencesTable?: string;
  }
): {
  updatedProject: BuildProject;
  updatedGraph: ErSchemaGraph;
} {
  const cleanTable = params.tableName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_');
  const cleanCol = params.columnName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_');
  const cleanType = params.sqlType.trim().toUpperCase();

  const nextTables = currentGraph.tables.map((t) => ({
    ...t,
    columns: [...t.columns],
  }));

  const existingTable = nextTables.find((t) => t.tableName === cleanTable);
  if (existingTable) {
    if (!existingTable.columns.some((c) => c.name === cleanCol)) {
      existingTable.columns.push({
        name: cleanCol,
        sqlType: cleanType,
        isForeignKey: Boolean(params.referencesTable),
        referencesTable: params.referencesTable || undefined,
      });
    }
  } else {
    nextTables.push({
      tableName: cleanTable,
      ownerAgentId: 'database-engineer',
      columns: [
        { name: 'id', sqlType: 'UUID', isPrimaryKey: true },
        {
          name: cleanCol,
          sqlType: cleanType,
          isForeignKey: Boolean(params.referencesTable),
          referencesTable: params.referencesTable || undefined,
        },
      ],
    });
  }

  const updatedGraph = synthesizeErGraphArtifacts(nextTables);

  const schemaFile = project.files.find((f) => f.path === 'src/db/schema.ts');
  const marker = `// ER_WORKBENCH_TABLE:${cleanTable}:${cleanCol}:${cleanType}`;
  const updatedSchemaContent = `${
    schemaFile ? schemaFile.content : ''
  }\n${marker}\n${updatedGraph.generatedDrizzleCode}`;

  const schemaPatch = applyControlledFilePatch(
    project.files,
    'src/db/schema.ts',
    'schema-architect-agent',
    updatedSchemaContent,
    `Visual ER Workbench: added ${cleanTable}.${cleanCol} (${cleanType}) and regenerated typed schema.`
  );

  const migrationPatch = applyControlledFilePatch(
    schemaPatch.updatedFiles,
    'src/db/migrations/0002_er_workbench.sql',
    'schema-architect-agent',
    updatedGraph.generatedSqlMigration,
    `Generated SQL DDL migration for ${cleanTable}.${cleanCol}.`
  );

  const updatedChecks = runVerificationPipeline(
    migrationPatch.updatedFiles,
    false
  );

  const updatedProject: BuildProject = {
    ...project,
    files: migrationPatch.updatedFiles,
    checks: updatedChecks,
    checkpointVersion: project.checkpointVersion + 1,
    updatedAt: new Date().toISOString(),
    logs: [
      ...project.logs,
      {
        id: `log-er-workbench-${Date.now()}`,
        timestamp: new Date().toISOString(),
        level: 'success',
        agentId: 'schema-architect-agent',
        message: `Visual ER Workbench synced ${cleanTable}.${cleanCol} (${cleanType}) into src/db/schema.ts and src/db/migrations/0002_er_workbench.sql.`,
      },
    ],
  };

  return { updatedProject, updatedGraph };
}
