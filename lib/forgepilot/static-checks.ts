import { parse } from '@babel/parser';
import type { GeneratedProjectFile } from './types';

export interface StaticCheckIssue {
  path: string;
  line: number;
  column: number;
  rule: string;
  message: string;
}

export interface StaticCheckReport {
  checked: number;
  issues: StaticCheckIssue[];
}

export interface SyntaxReport extends StaticCheckReport {
  /** Files whose text the TypeScript grammar could not read. */
  unparsable: string[];
}

type AstNode = {
  type: string;
  loc?: { start: { line: number; column: number } };
  [key: string]: unknown;
};

const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const SKIPPED_KEYS = new Set([
  'loc',
  'start',
  'end',
  'range',
  'extra',
  'comments',
  'leadingComments',
  'trailingComments',
  'innerComments',
]);

/** True for the files the two static checks read: TypeScript and JavaScript. */
export function isStaticCheckedFile(path: string): boolean {
  return SOURCE_FILE.test(path);
}

function startLine(node: AstNode): number {
  return node.loc?.start.line ?? 1;
}

function startColumn(node: AstNode): number {
  return (node.loc?.start.column ?? 0) + 1;
}

function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const candidate = node as AstNode;
  if (typeof candidate.type !== 'string') return;
  visit(candidate);
  for (const key of Object.keys(candidate)) {
    if (SKIPPED_KEYS.has(key)) continue;
    walk(candidate[key], visit);
  }
}

function parseSource(file: GeneratedProjectFile): {
  ast?: AstNode;
  issue?: StaticCheckIssue;
} {
  try {
    const ast = parse(file.content, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx', 'decorators-legacy'],
      errorRecovery: false,
      allowReturnOutsideFunction: true,
    }) as unknown as AstNode;
    return { ast };
  } catch (error) {
    const failure = error as {
      message?: string;
      loc?: { line: number; column: number };
    };
    const line = failure.loc?.line ?? 1;
    const column = (failure.loc?.column ?? 0) + 1;
    const message = (failure.message ?? 'The file does not parse.').replace(
      /\s*\(\d+:\d+\)\s*$/,
      ''
    );
    return {
      issue: {
        path: file.path,
        line,
        column,
        rule: 'parse-error',
        message: `The TypeScript grammar cannot read this line: ${message}.`,
      },
    };
  }
}

/**
 * Reads every generated TypeScript and JavaScript file with a real parser and
 * reports the syntax errors it finds. It does not resolve types; the name of
 * the check says so.
 */
export function typeScriptSyntaxReport(
  files: GeneratedProjectFile[]
): SyntaxReport {
  const issues: StaticCheckIssue[] = [];
  const unparsable: string[] = [];
  let checked = 0;

  for (const file of files) {
    if (!isStaticCheckedFile(file.path)) continue;
    checked += 1;
    const { issue } = parseSource(file);
    if (issue) {
      issues.push(issue);
      unparsable.push(file.path);
    }
  }

  return { checked, issues, unparsable };
}

function memberProperty(node: AstNode): AstNode | undefined {
  const property = node.property as AstNode | undefined;
  return property?.type === 'Identifier' ? property : undefined;
}

/**
 * Reads every generated TypeScript and JavaScript file with a real parser and
 * runs design rules over the syntax tree: unused imports, console calls,
 * debugger statements, explicit any, empty catch blocks and <img> without alt.
 */
export function lintReport(files: GeneratedProjectFile[]): StaticCheckReport {
  const issues: StaticCheckIssue[] = [];
  let checked = 0;

  for (const file of files) {
    if (!isStaticCheckedFile(file.path)) continue;
    checked += 1;
    const { ast } = parseSource(file);
    if (!ast) continue;

    const imported = new Map<string, number>();
    const used = new Set<string>();
    const ignored = new WeakSet<object>();
    const localIssues: StaticCheckIssue[] = [];
    const report = (node: AstNode, rule: string, message: string) => {
      localIssues.push({
        path: file.path,
        line: startLine(node),
        column: startColumn(node),
        rule,
        message,
      });
    };

    walk(ast, (node) => {
      switch (node.type) {
        case 'ImportDeclaration': {
          for (const specifier of (node.specifiers as AstNode[]) ?? []) {
            const local = specifier.local as AstNode | undefined;
            // Babel keeps `imported` and `local` as two nodes for a plain
            // `import { x }`, so both must be ignored, or every name looks used.
            const importedName = specifier.imported as AstNode | undefined;
            if (importedName) ignored.add(importedName);
            if (typeof local?.name === 'string') {
              imported.set(local.name, startLine(specifier));
              ignored.add(local);
            }
          }
          break;
        }
        case 'MemberExpression': {
          if (!node.computed) {
            const property = memberProperty(node);
            if (property) ignored.add(property);
          }
          break;
        }
        case 'ObjectProperty': {
          if (!node.computed) {
            const key = node.key as AstNode | undefined;
            if (key) ignored.add(key);
          }
          break;
        }
        case 'JSXAttribute': {
          const name = node.name as AstNode | undefined;
          if (name) ignored.add(name);
          break;
        }
        case 'Identifier':
        case 'JSXIdentifier': {
          if (!ignored.has(node) && typeof node.name === 'string') {
            used.add(node.name);
          }
          break;
        }
        case 'CallExpression': {
          const callee = node.callee as AstNode | undefined;
          if (callee?.type === 'MemberExpression') {
            const object = callee.object as AstNode | undefined;
            const property = callee.property as AstNode | undefined;
            const method = property?.type === 'Identifier' ? String(property.name) : '';
            // console.error and console.warn are normal server logging.
            if (
              object?.type === 'Identifier' &&
              object.name === 'console' &&
              method !== 'error' &&
              method !== 'warn'
            ) {
              report(
                node,
                'no-console',
                `console.${method || 'call'} is debug logging left in a generated file.`
              );
            }
          }
          break;
        }
        case 'DebuggerStatement': {
          report(node, 'no-debugger', 'A debugger statement is left in the file.');
          break;
        }
        case 'TSAnyKeyword': {
          report(node, 'no-explicit-any', 'The type any is used; name the real type.');
          break;
        }
        case 'CatchClause': {
          const body = node.body as AstNode | undefined;
          const statements = body?.body as unknown[] | undefined;
          if (!statements || statements.length === 0) {
            report(
              node,
              'no-empty-catch',
              'The catch block is empty; handle or rethrow the error.'
            );
          }
          break;
        }
        case 'JSXOpeningElement': {
          const name = node.name as AstNode | undefined;
          const attributes = (node.attributes as AstNode[]) ?? [];
          const hasAlt = attributes.some((attribute) => {
            const attributeName = attribute.name as AstNode | undefined;
            return (
              attribute.type === 'JSXAttribute' && attributeName?.name === 'alt'
            );
          });
          if (
            name?.type === 'JSXIdentifier' &&
            name.name === 'img' &&
            !hasAlt
          ) {
            report(node, 'img-alt-text', '<img> has no alt text.');
          }
          break;
        }
        default:
          break;
      }
    });

    for (const [name, line] of imported) {
      if (!used.has(name)) {
        localIssues.push({
          path: file.path,
          line,
          column: 1,
          rule: 'unused-import',
          message: `'${name}' is imported but never used.`,
        });
      }
    }

    issues.push(...localIssues);
  }

  return { checked, issues };
}

/** The first few issues as one line each, for a check's diagnostics field. */
export function formatIssues(issues: StaticCheckIssue[], limit = 3): string {
  const shown = issues
    .slice(0, limit)
    .map(
      (issue) =>
        `${issue.rule} at ${issue.path}:${issue.line}:${issue.column} — ${issue.message}`
    );
  const rest = issues.length - shown.length;
  if (rest > 0) shown.push(`and ${rest} more.`);
  return shown.join('\n');
}
