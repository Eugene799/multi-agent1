import type { CompiledPublishedApi } from './published-api';
import { PUBLISHED_DB_ENDPOINT } from './published-db';
import {
  PUBLISHED_APP_ENV_ENDPOINT,
  PUBLISHED_APP_ENV_HOST,
  PUBLISHED_APP_ENV_TOKEN_HEADER,
} from './app-settings';

export interface PublishedWorkerDatabase {
  projectId: string;
  token: string;
}

export interface PublishedWorkerAppEnv {
  projectId: string;
  token: string;
}

export interface PublishedWorkerApiParts {
  imports: string;
  definitions: string;
}

export interface ReissuedPublishedWorkerAppEnv {
  module: string;
  changed: boolean;
  hasAppEnvConfig: boolean;
}

/**
 * Replaces the signed app environment token embedded in a stored Worker
 * module with a token signed by the new settings key. Releases without app
 * environment configuration are returned unchanged. Corrupt configuration or
 * a configuration for another project throws so rotation reports the release
 * instead of silently uploading the wrong token.
 */
export function reissuePublishedWorkerAppEnvToken(
  workerModule: string,
  projectId: string,
  token: string
): ReissuedPublishedWorkerAppEnv {
  const source = typeof workerModule === 'string' ? workerModule : '';
  const match = source.match(/^const APP_ENV_CONFIG = (\{.*\}|null);$/m);
  if (!match) {
    if (/^const APP_ENV_CONFIG\b/m.test(source)) {
      throw new Error(
        'The stored Worker module has an unreadable APP_ENV_CONFIG block.'
      );
    }
    return { module: source, changed: false, hasAppEnvConfig: false };
  }
  if (match[1] === 'null') {
    return { module: source, changed: false, hasAppEnvConfig: false };
  }
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('APP_ENV_CONFIG is not an object.');
    }
    config = parsed as Record<string, unknown>;
  } catch {
    throw new Error('The stored Worker module has an unreadable APP_ENV_CONFIG block.');
  }
  if (config.projectId !== projectId) {
    throw new Error(
      'The stored Worker module APP_ENV_CONFIG belongs to another project.'
    );
  }
  if (typeof config.token !== 'string' || !config.token) {
    throw new Error('The stored Worker module APP_ENV_CONFIG has no token.');
  }
  if (config.token === token) {
    return { module: source, changed: false, hasAppEnvConfig: true };
  }
  return {
    module: source.replace(
      match[0],
      `const APP_ENV_CONFIG = ${JSON.stringify({ ...config, token })};`
    ),
    changed: true,
    hasAppEnvConfig: true,
  };
}

/**
 * Builds the raw JavaScript the published Worker uses for its API routes.
 *
 * The runtime provides the server modules generated Next.js code imports:
 * `next/server` (Response helpers), `pg` and a small Drizzle ORM subset (both
 * run SQL through the platform database route via the PLATFORM service
 * binding), and Node compatibility for `node:crypto` / `node:path`.
 */
export function buildPublishedWorkerApiParts(
  api: CompiledPublishedApi,
  database: PublishedWorkerDatabase | null,
  appEnv: PublishedWorkerAppEnv | null = null,
  platformOrigin: string | null = null
): PublishedWorkerApiParts {
  if (api.routes.length === 0) {
    return { imports: '', definitions: '' };
  }

  const imports = [
    api.needsCrypto ? 'import * as __nodeCrypto from "node:crypto";' : '',
    api.needsPath ? 'import * as __nodePath from "node:path";' : '',
  ]
    .filter(Boolean)
    .join('\n');
  const cryptoSetup = api.needsCrypto
    ? `  var cryptoBase = __nodeCrypto;\n  var cryptoModule = Object.assign({ __esModule: true, default: cryptoBase }, cryptoBase);`
    : '';
  const pathSetup = api.needsPath
    ? `  var pathBase = __nodePath;\n  var pathModule = Object.assign({ __esModule: true, default: pathBase }, pathBase);`
    : '';
  const cryptoBuiltin = api.needsCrypto
    ? `    'node:crypto': cryptoModule,\n    crypto: cryptoModule,`
    : '';
  const pathBuiltin = api.needsPath
    ? `    'node:path': pathModule,\n    path: pathModule,`
    : '';

  // Generated routes often check process.env.DATABASE_URL before they open a
  // pool. The pg shim routes queries through the platform binding and ignores
  // the URL, so a reserved non-secret placeholder keeps that check true without
  // putting real database credentials in the uploaded script.
  const runtimeEnvJson = JSON.stringify({
    DATABASE_URL: 'postgres://published-database.invalid/app',
  });

  const factories = Object.entries(api.modules)
    .map(
      ([id, code]) =>
        `  ${JSON.stringify(id)}: function (module, exports, require) {\n` +
        `    var process = { env: __makeProcessEnv(${runtimeEnvJson}) };\n` +
        `${code}\n  }`
    )
    .join(',\n');
  const appEnvConfig = appEnv
    ? {
        projectId: appEnv.projectId,
        token: appEnv.token,
        endpoint: PUBLISHED_APP_ENV_ENDPOINT,
        host: PUBLISHED_APP_ENV_HOST,
        tokenHeader: PUBLISHED_APP_ENV_TOKEN_HEADER,
      }
    : null;

  const definitions = `
const API_ROUTES = ${JSON.stringify(api.routes)};
const API_MODULE_IMPORTS = ${JSON.stringify(api.moduleImports)};
const DB_CONFIG = ${JSON.stringify(
    database
      ? {
          projectId: database.projectId,
          token: database.token,
          endpoint: PUBLISHED_DB_ENDPOINT,
        }
      : null
  )};
const APP_ENV_CONFIG = ${JSON.stringify(appEnvConfig)};
const PLATFORM_ORIGIN = ${JSON.stringify(platformOrigin)};
const API_MODULES = {
${factories}
};
let __apiModules = null;
let __apiBuiltins = null;
let __apiEnv = null;
var __apiAppEnv = {};
var __apiAppEnvJson = '{}';

/**
 * Generated API modules see a process.env proxy. Saved app settings and secret
 * keys are filled from the platform route for each request, so an edit applies
 * on the next request. When the values change, cached API modules reload so
 * module-level reads also pick up the new values. Browser assets load none of
 * this code.
 */
function __makeProcessEnv(runtimeDefaults) {
  // Only the placeholder DATABASE_URL and saved app values are visible. Host
  // or Worker bindings stay out of generated code, so secrets from the
  // platform environment cannot leak into a published app.
  var base = Object.assign({}, runtimeDefaults);
  return new Proxy(base, {
    get: function (target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(__apiAppEnv, prop)) {
        return __apiAppEnv[prop];
      }
      return target[prop];
    },
    has: function (target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(__apiAppEnv, prop)) {
        return true;
      }
      return prop in target;
    },
    ownKeys: function (target) {
      var keys = Object.keys(target);
      Object.keys(__apiAppEnv || {}).forEach(function (key) {
        if (keys.indexOf(key) === -1) keys.push(key);
      });
      return keys;
    },
    getOwnPropertyDescriptor: function (target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(__apiAppEnv, prop)) {
        return { enumerable: true, configurable: true, writable: false, value: __apiAppEnv[prop] };
      }
      return Object.getOwnPropertyDescriptor(target, prop);
    },
  });
}

async function __callAppEnv() {
  if (!APP_ENV_CONFIG) return {};
  var platform = __apiEnv && __apiEnv.PLATFORM;
  var headers = { 'content-type': 'application/json' };
  headers[APP_ENV_CONFIG.tokenHeader] = APP_ENV_CONFIG.token;
  try {
    var response = null;
    if (platform && typeof platform.fetch === 'function') {
      // Service bindings can omit the Host header, and Next.js derives the route
      // URL from it. Set the internal host explicitly so the platform route sees
      // the request as coming from the service binding.
      headers.host = APP_ENV_CONFIG.host;
      response = await platform.fetch(new Request(APP_ENV_CONFIG.endpoint, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ projectId: APP_ENV_CONFIG.projectId }),
      }));
    } else if (PLATFORM_ORIGIN) {
      // A Worker deployed to a user's own Cloudflare account has no PLATFORM
      // service binding. It calls the platform's public origin with the same
      // project-scoped signed token over HTTPS.
      response = await fetch(PLATFORM_ORIGIN + '/api/deploy/app-env', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ projectId: APP_ENV_CONFIG.projectId }),
      });
    } else {
      return {};
    }
    if (!response || !response.ok) return {};
    var data = await response.json().catch(function () { return null; });
    var env = data && data.env;
    if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
    var clean = {};
    Object.keys(env).forEach(function (key) {
      if (typeof env[key] === 'string') clean[key] = env[key];
    });
    return clean;
  } catch (error) {
    // A platform outage or a missing key must not crash every API route of an
    // app that does not read the settings. The app sees the value as unset.
    return {};
  }
}

function __apiJson(data, status, headers) {
  var out = new Headers(headers || {});
  if (!out.has('content-type')) out.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status: status || 200, headers: out });
}

async function __callDb(sql, params) {
  if (!DB_CONFIG) throw new Error('The published database is not configured for this build.');
  var platform = __apiEnv && __apiEnv.PLATFORM;
  var requestInit = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forgepilot-db-token': DB_CONFIG.token,
    },
    body: JSON.stringify({ projectId: DB_CONFIG.projectId, sql: sql, params: params || [] }),
  };
  var response;
  if (platform && typeof platform.fetch === 'function') {
    response = await platform.fetch(new Request(DB_CONFIG.endpoint, requestInit));
  } else if (PLATFORM_ORIGIN) {
    response = await fetch(PLATFORM_ORIGIN + '/api/deploy/db', requestInit);
  } else {
    throw new Error('The published database binding is not available.');
  }
  var data = await response.json().catch(function () { return null; });
  if (!response.ok || !data || !Array.isArray(data.rows)) {
    throw new Error((data && data.error) || ('Database request failed with HTTP ' + response.status + '.'));
  }
  return {
    rows: data.rows,
    rowCount: typeof data.rowCount === 'number' ? data.rowCount : data.rows.length,
  };
}

function __queryOf(textOrConfig, values) {
  if (typeof textOrConfig === 'string') return { sql: textOrConfig, params: values || [] };
  if (textOrConfig && typeof textOrConfig === 'object') {
    return { sql: String(textOrConfig.text || ''), params: textOrConfig.values || [] };
  }
  return { sql: String(textOrConfig), params: values || [] };
}

function __createPg() {
  function query(textOrConfig, values) {
    var q = __queryOf(textOrConfig, values);
    return __callDb(q.sql, q.params);
  }
  function Pool() {}
  Pool.prototype.query = query;
  Pool.prototype.connect = function () {
    return Promise.resolve({ query: query, release: function () {} });
  };
  Pool.prototype.end = function () { return Promise.resolve(); };
  Pool.prototype.on = function () { return this; };
  function Client() {}
  Client.prototype.connect = function () { return Promise.resolve(); };
  Client.prototype.query = query;
  Client.prototype.end = function () { return Promise.resolve(); };
  return { Pool: Pool, Client: Client, types: {} };
}

function __createNextServer() {
  class NextResponse extends Response {
    static json(data, init) {
      var headers = new Headers(init && init.headers);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');
      var status = (init && typeof init.status === 'number') ? init.status : 200;
      var responseInit = Object.assign({ status: status }, init || {}, { headers: headers });
      if (status === 204) {
        return new NextResponse(null, responseInit);
      }
      return new NextResponse(JSON.stringify(data), responseInit);
    }
    static redirect(url, init) {
      var status = typeof init === 'number' ? init : (init && init.status) || 307;
      var headers = new Headers(init && typeof init === 'object' ? init.headers : undefined);
      headers.set('location', String(url));
      return new NextResponse(null, { status: status, headers: headers });
    }
  }
  return { NextResponse: NextResponse, NextRequest: Request };
}

function __ident(name) {
  return '"' + String(name).split('"').join('""') + '"';
}

function __columnBuilder(type, name, options) {
  var column = {
    __column: true,
    __table: null,
    __key: null,
    __name: name,
    __type: type,
    __options: options || {},
    primaryKey: function () { column.__options.primaryKey = true; return column; },
    notNull: function () { column.__options.notNull = true; return column; },
    unique: function () { column.__options.unique = true; return column; },
    default: function (value) { column.__options.default = value; return column; },
    defaultNow: function () { column.__options.defaultNow = true; return column; },
    defaultRandom: function () { column.__options.defaultRandom = true; return column; },
    references: function (target) {
      try {
        column.__options.references = typeof target === 'function' ? target() : target;
      } catch (error) {
        column.__options.references = null;
      }
      return column;
    },
    $type: function () { return column; },
  };
  return column;
}

function __column(type) {
  return function (name, options) { return __columnBuilder(type, name, options); };
}

function pgTable(name, columns, extra) {
  var table = { __table: true, __name: name, __columns: {}, __keys: {}, __config: null };
  Object.keys(columns || {}).forEach(function (key) {
    var builder = columns[key];
    if (builder && builder.__column) {
      builder.__table = table;
      builder.__key = key;
      table[key] = builder;
      table.__keys[key] = builder;
      table.__columns[builder.__name] = builder;
    } else {
      table[key] = builder;
    }
  });
  if (typeof extra === 'function') {
    try { table.__config = extra(table); } catch (error) { table.__config = null; }
  }
  return table;
}

function __index(name) {
  return { __index: name, on: function () { return this; } };
}

function __frag(pieces, values) {
  var text = '';
  var params = [];
  for (var i = 0; i < pieces.length; i++) {
    text += pieces[i];
    if (i < values.length) {
      var value = values[i];
      if (value && value.__column) {
        text += __ident(value.__name);
      } else if (value && value.__fragment) {
        text += value.sql;
        params = params.concat(value.params);
      } else {
        text += '?';
        params.push(value);
      }
    }
  }
  return { __fragment: true, sql: text, params: params };
}

function __sqlTemplate(strings) {
  var values = Array.prototype.slice.call(arguments, 1);
  return __frag(Array.prototype.slice.call(strings), values);
}

function __compare(column, operator, value) {
  return { __fragment: true, sql: __ident(column.__name) + ' ' + operator + ' ?', params: [value] };
}

function __joinConditions(conditions, joiner, empty) {
  var list = Array.prototype.slice.call(conditions).filter(function (item) { return item && item.__fragment; });
  if (!list.length) return { __fragment: true, sql: empty, params: [] };
  var params = [];
  var parts = list.map(function (item) {
    params = params.concat(item.params);
    return item.sql;
  });
  return { __fragment: true, sql: '(' + parts.join(' ' + joiner + ' ') + ')', params: params };
}

function __order(column, direction) {
  return { __order: __ident(column.__name) + ' ' + direction };
}

function __addFragment(text, params, fragment) {
  var sql = fragment.sql || '';
  var source = fragment.params || [];
  var index = 0;
  for (var i = 0; i < sql.length; i++) {
    var ch = sql.charAt(i);
    if (ch === '?') {
      params.push(source[index]);
      index += 1;
      text += '?';
    } else {
      text += ch;
    }
  }
  return text;
}

function __finish(text, params) {
  var out = '';
  var index = 0;
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    if (ch === '?') {
      index += 1;
      out += '$' + index;
    } else {
      out += ch;
    }
  }
  return { sql: out, params: params };
}

function __thenable(builder, state, run) {
  builder.then = function (onFulfilled, onRejected) {
    return Promise.resolve().then(function () { return run(state); }).then(onFulfilled, onRejected);
  };
  builder.catch = function (onRejected) {
    return Promise.resolve().then(function () { return run(state); }).catch(onRejected);
  };
  return builder;
}

function __runSelect(state) {
  var selectSql = '*';
  var fields = state.fields;
  if (fields && !Array.isArray(fields) && typeof fields === 'object') {
    var parts = [];
    Object.keys(fields).forEach(function (alias) {
      var column = fields[alias];
      parts.push(column && column.__column ? __ident(column.__name) + ' AS ' + __ident(alias) : '*');
    });
    if (parts.length) selectSql = parts.join(', ');
  } else if (Array.isArray(fields) && fields.length) {
    selectSql = fields.map(function (column) {
      return column && column.__column ? __ident(column.__name) : '*';
    }).join(', ');
  }
  var tableName = state.table && state.table.__name ? state.table.__name : String(state.table);
  var text = 'SELECT ' + selectSql + ' FROM ' + __ident(tableName);
  var params = [];
  if (state.where) text = __addFragment(text + ' WHERE ', params, state.where);
  if (state.order && state.order.length) {
    text += ' ORDER BY ' + state.order.map(function (item) {
      return item && item.__order ? item.__order : String(item);
    }).join(', ');
  }
  if (typeof state.limit === 'number') text += ' LIMIT ' + Math.max(0, Math.floor(state.limit));
  if (typeof state.offset === 'number') text += ' OFFSET ' + Math.max(0, Math.floor(state.offset));
  var bound = __finish(text, params);
  return __callDb(bound.sql, bound.params).then(function (result) { return result.rows; });
}

function __createSelect(fields) {
  var state = { fields: fields, table: null, where: null, order: [], limit: null, offset: null };
  var builder = {
    from: function (table) { state.table = table; return builder; },
    where: function (condition) { state.where = condition; return builder; },
    orderBy: function () { state.order = Array.prototype.slice.call(arguments); return builder; },
    limit: function (value) { state.limit = value; return builder; },
    offset: function (value) { state.offset = value; return builder; },
  };
  return __thenable(builder, state, __runSelect);
}

function __columnName(table, key) {
  var builder = table && table.__keys ? table.__keys[key] : null;
  return builder ? builder.__name : key;
}

function __returningSql(returning) {
  if (returning === undefined || returning === null || returning === '*') return '*';
  if (Array.isArray(returning)) {
    return returning.map(function (column) {
      return column && column.__column ? __ident(column.__name) : '*';
    }).join(', ');
  }
  if (typeof returning === 'object') {
    var parts = Object.keys(returning).map(function (alias) {
      var column = returning[alias];
      return column && column.__column ? __ident(column.__name) + ' AS ' + __ident(alias) : '*';
    });
    if (parts.length) return parts.join(', ');
  }
  return '*';
}

function __runInsert(state) {
  var rows = state.values || [];
  if (!rows.length) return Promise.resolve([]);
  var keys = [];
  rows.forEach(function (row) {
    Object.keys(row || {}).forEach(function (key) {
      if (keys.indexOf(key) === -1) keys.push(key);
    });
  });
  if (!keys.length) return Promise.resolve([]);
  var params = [];
  var valueSql = rows.map(function (row) {
    return '(' + keys.map(function (key) {
      var value = row[key];
      if (value === undefined) return 'DEFAULT';
      if (value && value.__fragment) return __addFragment('', params, value);
      params.push(value);
      return '?';
    }).join(', ') + ')';
  }).join(', ');
  var text = 'INSERT INTO ' + __ident(state.table.__name) + ' (' + keys.map(function (key) {
    return __ident(__columnName(state.table, key));
  }).join(', ') + ') VALUES ' + valueSql;
  if (state.onConflict === 'nothing') text += ' ON CONFLICT DO NOTHING';
  if (state.returning) text += ' RETURNING ' + __returningSql(state.returning);
  var bound = __finish(text, params);
  return __callDb(bound.sql, bound.params).then(function (result) { return result.rows; });
}

function __createInsert(table) {
  var state = { table: table, values: null, returning: null, onConflict: null };
  var builder = {
    values: function (values) { state.values = Array.isArray(values) ? values : [values]; return builder; },
    returning: function (fields) { state.returning = fields === undefined ? '*' : fields; return builder; },
    onConflictDoNothing: function () { state.onConflict = 'nothing'; return builder; },
    onConflictDoUpdate: function () {
      throw new Error('onConflictDoUpdate is not supported in published previews.');
    },
  };
  return __thenable(builder, state, __runInsert);
}

function __runUpdate(state) {
  var values = state.values || {};
  var keys = Object.keys(values);
  if (!keys.length) return Promise.resolve([]);
  var params = [];
  var text = 'UPDATE ' + __ident(state.table.__name) + ' SET ' + keys.map(function (key) {
    var value = values[key];
    if (value && value.__fragment) {
      return __ident(__columnName(state.table, key)) + ' = ' + __addFragment('', params, value);
    }
    params.push(value);
    return __ident(__columnName(state.table, key)) + ' = ?';
  }).join(', ');
  if (state.where) text = __addFragment(text + ' WHERE ', params, state.where);
  if (state.returning) text += ' RETURNING ' + __returningSql(state.returning);
  var bound = __finish(text, params);
  return __callDb(bound.sql, bound.params).then(function (result) { return result.rows; });
}

function __createUpdate(table) {
  var state = { table: table, values: null, where: null, returning: null };
  var builder = {
    set: function (values) { state.values = values; return builder; },
    where: function (condition) { state.where = condition; return builder; },
    returning: function (fields) { state.returning = fields === undefined ? '*' : fields; return builder; },
  };
  return __thenable(builder, state, __runUpdate);
}

function __runDelete(state) {
  var text = 'DELETE FROM ' + __ident(state.table.__name);
  var params = [];
  if (state.where) text = __addFragment(text + ' WHERE ', params, state.where);
  if (state.returning) text += ' RETURNING ' + __returningSql(state.returning);
  var bound = __finish(text, params);
  return __callDb(bound.sql, bound.params).then(function (result) { return result.rows; });
}

function __createDelete(table) {
  var state = { table: table, where: null, returning: null };
  var builder = {
    where: function (condition) { state.where = condition; return builder; },
    returning: function (fields) { state.returning = fields === undefined ? '*' : fields; return builder; },
  };
  return __thenable(builder, state, __runDelete);
}

function __drizzle() {
  var database = {
    select: function (fields) { return __createSelect(fields); },
    insert: function (table) { return __createInsert(table); },
    update: function (table) { return __createUpdate(table); },
    delete: function (table) { return __createDelete(table); },
    execute: function (query) {
      var fragment = typeof query === 'string'
        ? { __fragment: true, sql: query, params: [] }
        : (query && query.__fragment ? query : { __fragment: true, sql: String(query), params: [] });
      var bound = __finish(fragment.sql, fragment.params || []);
      return __callDb(bound.sql, bound.params);
    },
    transaction: function () {
      return Promise.reject(new Error('Database transactions are not supported in published previews.'));
    },
  };
  return database;
}

function __createApiBuiltins() {
  var pg = __createPg();
  var nextServer = __createNextServer();
${cryptoSetup}
${pathSetup}
  var drizzleCore = {
    eq: function (column, value) { return __compare(column, '=', value); },
    ne: function (column, value) { return __compare(column, '<>', value); },
    gt: function (column, value) { return __compare(column, '>', value); },
    gte: function (column, value) { return __compare(column, '>=', value); },
    lt: function (column, value) { return __compare(column, '<', value); },
    lte: function (column, value) { return __compare(column, '<=', value); },
    and: function () { return __joinConditions(arguments, 'AND', '1 = 1'); },
    or: function () { return __joinConditions(arguments, 'OR', '1 = 0'); },
    desc: function (column) { return __order(column, 'DESC'); },
    asc: function (column) { return __order(column, 'ASC'); },
    sql: __sqlTemplate,
    inArray: function (column, values) {
      var list = Array.isArray(values) ? values : [];
      if (!list.length) return { __fragment: true, sql: '1 = 0', params: [] };
      return {
        __fragment: true,
        sql: __ident(column.__name) + ' IN (' + list.map(function () { return '?'; }).join(', ') + ')',
        params: list,
      };
    },
    isNull: function (column) {
      return { __fragment: true, sql: __ident(column.__name) + ' IS NULL', params: [] };
    },
  };
  var drizzlePgCore = {
    pgTable: pgTable,
    uuid: __column('uuid'),
    text: __column('text'),
    timestamp: __column('timestamp'),
    integer: __column('integer'),
    serial: __column('serial'),
    boolean: __column('boolean'),
    varchar: __column('varchar'),
    jsonb: __column('jsonb'),
    json: __column('json'),
    numeric: __column('numeric'),
    bigint: __column('bigint'),
    date: __column('date'),
    index: __index,
    uniqueIndex: __index,
    primaryKey: function () { return {}; },
  };
  var drizzleNode = { drizzle: __drizzle };
  return {
    'next/server': nextServer,
    pg: pg,
${cryptoBuiltin}
${pathBuiltin}
    'drizzle-orm': drizzleCore,
    'drizzle-orm/pg-core': drizzlePgCore,
    'drizzle-orm/node-postgres': drizzleNode,
  };
}

function __loadApiModule(id) {
  if (__apiModules && Object.prototype.hasOwnProperty.call(__apiModules, id)) {
    return __apiModules[id].exports;
  }
  var factory = API_MODULES[id];
  if (typeof factory !== 'function') throw new Error('missing API module "' + id + '"');
  if (!__apiModules) __apiModules = {};
  if (!__apiBuiltins) __apiBuiltins = __createApiBuiltins();
  var module = { exports: {} };
  __apiModules[id] = module;
  try {
    factory(module, module.exports, function (request) {
      if (Object.prototype.hasOwnProperty.call(__apiBuiltins, request)) {
        return __apiBuiltins[request];
      }
      var imports = API_MODULE_IMPORTS[id] || {};
      if (!Object.prototype.hasOwnProperty.call(imports, request)) {
        throw new Error('missing server module "' + request + '" imported by ' + id);
      }
      return __loadApiModule(imports[request]);
    });
  } catch (error) {
    // A module that failed while loading must not stay cached with partial exports.
    delete __apiModules[id];
    throw error;
  }
  return module.exports;
}

function __matchApiRoute(pathname) {
  var segments = pathname.split('/').filter(function (part) { return part.length > 0; });
  for (var r = 0; r < API_ROUTES.length; r++) {
    var route = API_ROUTES[r];
    var routeSegments = route.path.split('/').filter(function (part) { return part.length > 0; });
    var lastRoute = routeSegments[routeSegments.length - 1] || '';
    var catchAll = lastRoute.indexOf('[...') === 0 && lastRoute.slice(-1) === ']';
    if (catchAll ? segments.length < routeSegments.length : segments.length !== routeSegments.length) continue;
    var params = {};
    var matched = true;
    for (var i = 0; i < routeSegments.length; i++) {
      var routeSegment = routeSegments[i];
      if (routeSegment.indexOf('[...') === 0 && routeSegment.slice(-1) === ']') {
        params[routeSegment.slice(4, -1)] = segments.slice(i).map(function (part) {
          try { return decodeURIComponent(part); } catch (error) { return part; }
        }).join('/');
        break;
      }
      if (routeSegment.indexOf('[') === 0 && routeSegment.slice(-1) === ']') {
        try { params[routeSegment.slice(1, -1)] = decodeURIComponent(segments[i] || ''); }
        catch (error) { params[routeSegment.slice(1, -1)] = segments[i] || ''; }
        continue;
      }
      if (routeSegment !== segments[i]) { matched = false; break; }
    }
    if (matched) return { route: route, params: params };
  }
  return null;
}

async function handleApiRequest(request, env, pathname) {
  __apiEnv = env || {};
  var match = __matchApiRoute(pathname);
  if (!match) return __apiJson({ error: 'Not found' }, 404);
  var method = request.method.toUpperCase();
  var module;
  try {
    var nextAppEnv = await __callAppEnv();
    var nextAppEnvJson = JSON.stringify(nextAppEnv);
    if (nextAppEnvJson !== __apiAppEnvJson) {
      __apiAppEnvJson = nextAppEnvJson;
      __apiModules = null;
      __apiBuiltins = null;
    }
    __apiAppEnv = nextAppEnv;
    module = __loadApiModule(match.route.moduleId);
  } catch (error) {
    return __apiJson({ error: error && error.message ? error.message : 'API module failed to load.' }, 500);
  }
  var handler = module[method];
  if (typeof handler !== 'function' && method === 'HEAD' && typeof module.GET === 'function') {
    handler = module.GET;
  }
  if (typeof handler !== 'function') {
    var allowed = (match.route.methods || []).slice();
    if (allowed.indexOf('GET') !== -1 && allowed.indexOf('HEAD') === -1) allowed.push('HEAD');
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        allow: allowed.length ? allowed.join(', ') : 'GET',
      },
    });
  }
  try {
    var response = await handler(request, { params: match.params });
    if (!(response instanceof Response)) {
      if (response === undefined || response === null) return new Response(null, { status: 204 });
      return __apiJson(response, 200);
    }
    if (method === 'HEAD') {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    return response;
  } catch (error) {
    return __apiJson({ error: error && error.message ? error.message : 'Internal server error' }, 500);
  }
}
`;

  return { imports, definitions };
}
