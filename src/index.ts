import fs from 'fs';

import { Client } from '@elastic/elasticsearch';
import { argv } from 'node:process';
import { parseArgs } from 'node:util';
import * as path from 'node:path';

// ... existing QueryOptions, FieldInfo, schemaCache, getIndexSchema, buildElasticsearchQuery, parseCliFilters ...
const schemaCache = new Map<string, Map<string, FieldInfo>>();
const VECTOR_TYPES = new Set([
  'dense_vector',
  'sparse_vector',
  'rank_feature',
  'rank_features',
]);

interface QueryOptions {
  index: string;
  q?: string;
  filters?: Record<string, string | number | boolean | undefined>;
}

interface FieldInfo {
  type: string;
  hasKeywordSubfield: boolean;
}
function inspectMappingProperties(
  properties: Record<string, any> = {},
  prefix = '',
  out = new Map<string, FieldInfo>()
): Map<string, FieldInfo> {
  for (const [key, prop] of Object.entries(properties)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;

    if (prop.type) {
      out.set(fullPath, {
        type: prop.type,
        hasKeywordSubfield: prop.fields?.keyword?.type === 'keyword',
      });
    }

    if (prop.properties) {
      inspectMappingProperties(prop.properties, fullPath, out);
    }
  }
  return out;
}

async function getIndexSchema(
  client: Client,
  index: string,
  forceRefresh = false
): Promise<Map<string, FieldInfo>> {
  if (!forceRefresh && schemaCache.has(index)) {
    return schemaCache.get(index)!;
  }

  const mappingResponse = await client.indices.getMapping({ index });
  const schema = new Map<string, FieldInfo>();

  for (const [indexName, indexData] of Object.entries(mappingResponse)) {
    // Skip internal Elasticsearch system indices when querying _all or wildcards
    if (indexName.startsWith('.')) continue;

    const properties = (indexData as any)?.mappings?.properties;
    const indexFields = inspectMappingProperties(properties);

    for (const [field, info] of indexFields.entries()) {
      const existing = schema.get(field);
      if (!existing) {
        schema.set(field, info);
      } else {
        schema.set(field, {
          type: existing.type === 'keyword' || info.type === 'keyword' ? 'keyword' : existing.type,
          hasKeywordSubfield: existing.hasKeywordSubfield || info.hasKeywordSubfield,
        });
      }
    }
  }

  schemaCache.set(index, schema);
  return schema;
}

function resolveField(
  rawName: string,
  schema: Map<string, FieldInfo>
): [string, FieldInfo] | undefined {
  const target = rawName.toLowerCase();
  for (const entry of schema.entries()) {
    if (entry[0].toLowerCase() === target) {
      return entry;
    }
  }
  return undefined;
}

function wrapCrossIndexFilter(fieldPath: string, clause: any, isCrossIndex: boolean) {
  if (!isCrossIndex) return clause;

  // Applies the filter if the document has the field, without dropping docs from other indices that lack it
  return {
    bool: {
      should: [clause, { bool: { must_not: { exists: { field: fieldPath } } } }],
      minimum_should_match: 1,
    },
  };
}

function buildDynamicFilterClause(
  rawKey: string,
  rawValue: string | number | boolean,
  schema: Map<string, FieldInfo>,
  isCrossIndex: boolean
): any | null {
  // Range syntax: `min:<field>=val`, `max:<field>=val`, `minField=val`, `maxField=val`
  const rangeMatch = rawKey.match(/^(min|max)(?::([a-zA-Z0-9_.-]+)|([A-Z][a-zA-Z0-9_.-]*))$/);
  if (rangeMatch) {
    const op = rangeMatch[1] === 'min' ? 'gte' : 'lte';
    const candidateName = rangeMatch[2] ?? rangeMatch[3];
    const matched = resolveField(candidateName, schema);

    if (!matched) return null;

    const [actualField, info] = matched;
    const isDate = info.type === 'date';
    const val = isDate ? String(rawValue) : Number(rawValue);

    if (!isDate && Number.isNaN(val)) return null;

    return wrapCrossIndexFilter(
      actualField,
      { range: { [actualField]: { [op]: val } } },
      isCrossIndex
    );
  }

  const matched = resolveField(rawKey, schema);
  if (!matched) return null;

  const [actualField, info] = matched;
  const strVal = String(rawValue);

  if (info.type === 'keyword') {
    const parts = strVal.split(',').map((s) => s.trim()).filter(Boolean);
    const clause =
      parts.length > 1 ? { terms: { [actualField]: parts } } : { term: { [actualField]: strVal } };
    return wrapCrossIndexFilter(actualField, clause, isCrossIndex);
  }

  if (info.type === 'text') {
    if (info.hasKeywordSubfield) {
      const kwField = `${actualField}.keyword`;
      const parts = strVal.split(',').map((s) => s.trim()).filter(Boolean);
      const clause =
        parts.length > 1 ? { terms: { [kwField]: parts } } : { term: { [kwField]: strVal } };
      return wrapCrossIndexFilter(kwField, clause, isCrossIndex);
    }
    return wrapCrossIndexFilter(
      actualField,
      { match_phrase: { [actualField]: strVal } },
      isCrossIndex
    );
  }

  if (['integer', 'long', 'short', 'byte', 'float', 'double'].includes(info.type)) {
    const num = Number(rawValue);
    if (Number.isNaN(num)) return null;
    return wrapCrossIndexFilter(actualField, { term: { [actualField]: num } }, isCrossIndex);
  }

  if (info.type === 'boolean') {
    const boolVal =
      typeof rawValue === 'boolean' ? rawValue : strVal.toLowerCase() === 'true';
    return wrapCrossIndexFilter(actualField, { term: { [actualField]: boolVal } }, isCrossIndex);
  }

  if (info.type === 'date') {
    return wrapCrossIndexFilter(actualField, { term: { [actualField]: strVal } }, isCrossIndex);
  }

  return null;
}

  
async function buildElasticsearchQuery(
  client: Client,
  opts: QueryOptions,
  outVectorFields?: string[]
) {
  const must: any[] = [];
  const filter: any[] = [];
  const isCrossIndex =
    opts.index === '_all' || opts.index.includes('*') || opts.index.includes(',');
  const schema = await getIndexSchema(client, opts.index);

  const nonVectorEntries: [string, any][] = [];

  for (const [field, info] of schema.entries()) {
    if (VECTOR_TYPES.has(info.type)) {
      outVectorFields?.push(field);
    } else {
      nonVectorEntries.push([field, info]);
    }
  }

  const nonVectorSchema = new Map(nonVectorEntries);

  if (opts.q) {
    const searchableFields = nonVectorEntries
      .filter(([, info]) => info.type === 'text')
      .map(([field]) => field);

    const fallbackFields = nonVectorEntries.map(([field]) => field);
    const fields =
      searchableFields.length > 0
        ? searchableFields
        : fallbackFields.length > 0
          ? fallbackFields
          : ['_all'];

    must.push({
      query_string: {
        query: opts.q,
        fields,
        default_operator: 'AND',
        fuzziness: 'AUTO',
        lenient: true,
        analyze_wildcard: true,
      },
    });
  }

  if (opts.filters) {
    for (const [key, value] of Object.entries(opts.filters)) {
      if (value === undefined || value === '') continue;

      const fieldInfo = schema.get(key);
      if (fieldInfo && VECTOR_TYPES.has(fieldInfo.type)) continue;

      const clause = buildDynamicFilterClause(
        key,
        value,
        nonVectorSchema,
        isCrossIndex
      );
      if (clause) {
        filter.push(clause);
      }
    }
  }

  if (must.length === 0 && filter.length === 0) {
    return { match_all: {} };
  }

  return {
    bool: {
      ...(must.length > 0 && { must }),
      ...(filter.length > 0 && { filter }),
    },
  };
}



function parseCliFilters(rawFilters: string[] = []): Record<string, string> {
  const filters: Record<string, string> = {};

  for (const item of rawFilters) {
    const eqIdx = item.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = item.slice(0, eqIdx).trim();
    const val = item.slice(eqIdx + 1).trim();
    if (key && val) {
      filters[key] = val;
    }
  }

  return filters;
}


/**
 * Dynamically builds term and date_histogram aggregations from the index schema
 * so `--overview` works on any index without hardcoded field names.
 */
function buildDynamicAggregations(schema: Map<string, FieldInfo>): Record<string, any> {
  const aggs: Record<string, any> = {};

  for (const [field, info] of schema.entries()) {
    // Date histogram by year for the first date field found
    if (info.type === 'date' && !aggs.by_year) {
      aggs.by_year = {
        date_histogram: {
          field,
          calendar_interval: 'year',
        },
      };
      continue;
    }

    // Top 20 terms for keyword fields or text fields with a .keyword subfield
    const keywordField =
      info.type === 'keyword'
        ? field
        : info.type === 'text' && info.hasKeywordSubfield
          ? `${field}.keyword`
          : null;

    if (keywordField && Object.keys(aggs).length < 8) {
      aggs[`by_${field.replace(/\./g, '_')}`] = {
        terms: {
          field: keywordField,
          size: 20,
        },
      };
    }
  }

  return aggs;
}
function printSearchHelp(): void {
  const scriptName = path.basename(argv[1] || 'search.ts');
  const cmd = `\x1b[32mnpx tsx ${scriptName}\x1b[0m`;
  const cmt = (text: string) => `\x1b[2m${text}\x1b[0m`;

  console.log(`
\x1b[1m\x1b[36mElasticsearch Dynamic Search CLI — Schema-Aware Query, Filter, Scroll & Overview\x1b[0m

\x1b[1mUSAGE:\x1b[0m
  ${cmd} [options]

\x1b[1mTARGET & CONNECTION OPTIONS:\x1b[0m
      --es-url <url>          Elasticsearch base URL (default: "http://localhost:9200")
  -i, --index <name>          Target index name, alias, or wildcard pattern
      --all-indices           Search across all non-system indices ("_all") (default: false)
      --list-fields           Inspect discovered fields and mapping types for the target index

\x1b[1mQUERY & DYNAMIC FILTER OPTIONS:\x1b[0m
  -q, --query <lucene>        Lucene query_string across all mapped text fields
  -F, --filter <key=value>    Dynamic mapping-aware filter (repeatable)
                                • Exact match:      -F role=assistant
                                • Multi-value (IN): -F country=USA,Canada
                                • Range bounds:     -F min:year=2020 -F max:price=100
                                • CamelCase range:  -F minMessageCount=4

\x1b[1mPAGINATION & SCROLL OPTIONS:\x1b[0m
  -n, --size <num>            Number of hits per page / scroll batch (default: "10")
  -s, --scroll <ttl|id>       Start scroll with TTL (e.g., "1m") or continue an existing scroll_id
  -a, --all                   Automatically fetch all pages until scroll finishes (default: false)

\x1b[1mOUTPUT & DIAGNOSTIC OPTIONS:\x1b[0m
      --exclude-embed         Exclude vector/embedding fields from _source output (default: true)
      --no-exclude-embed      Include vector/embedding fields in _source output
  -o, --overview              Run dynamic aggregations and display a summary overview (default: false)
      --dry-run               Print the generated Elasticsearch DSL query without executing
  -d, --debug                 Print target index, discovered fields, and DSL query to stderr
  -h, --help                  Show this help message and exit

\x1b[1mCOMMAND EXAMPLES:\x1b[0m

  \x1b[33m1. Schema Inspection & Dry-Run\x1b[0m
     ${cmt('# List all discovered fields and types in an index')}
     ${cmd} -i mywords --list-fields

     ${cmt('# Preview the generated Elasticsearch DSL query without executing it')}
     ${cmd} -i mywords -q "ocean OR cleanup" -F role=assistant --dry-run

  \x1b[33m2. Full-Text Search & Dynamic Filters\x1b[0m
     ${cmt('# Search across all mapped text fields with AND/OR/phrase Lucene syntax')}
     ${cmd} -i mywords -q '"ocean cleanup" AND (geo OR vector)'

     ${cmt('# Combine exact, multi-value (IN), and numeric range filters')}
     ${cmd} -i mywords -q "ocean" -F role=assistant,user -F min:messageCount=4

     ${cmt('# Search across all non-system indices with debug output on stderr')}
     ${cmd} --all-indices -q "ocean OR cleanup" -F role=assistant --debug

     ${cmt('# Include dense/sparse vector arrays in the returned documents')}
     ${cmd} -i mywords -q "ocean" --no-exclude-embed

  \x1b[33m3. Aggregations Overview\x1b[0m
     ${cmt('# Display top keyword buckets and yearly date histogram summary')}
     ${cmd} -i mywords --overview

     ${cmt('# Filtered overview matching a specific query')}
     ${cmd} -i ufo_cases -q "triangle" -F country=USA --overview

  \x1b[33m4. Pagination & Full Scroll Export\x1b[0m
     ${cmt('# Automatically fetch every matching document across all pages')}
     ${cmd} -i mywords -q "ocean" -n 200 --all

     ${cmt('# Start a manual scroll session (1-minute keep-alive) to get a scroll_id')}
     ${cmd} -i mywords -q "ocean" -n 50 --scroll 1m

     ${cmt('# Fetch the next batch using a returned scroll_id')}
     ${cmd} --scroll "FGluY2x1ZGVfY29udGV4dF91dWlkDXF1ZXJ5QW5kRmV0Y2gBF..."
`);
}

function isCrossIndexTarget(index: string): boolean {
  return index === '_all' || index.includes('*') || index.includes(',');
}

function buildElasticsearchSort(index: string): any[] | undefined {
  if (!isCrossIndexTarget(index)) return undefined;

  return [
    { _index: { order: 'asc' } },
    { _score: { order: 'desc' } },
  ];
}

/**
 * Renders the aggregation summary overview to the terminal.
 */
function printOverview(aggs: Record<string, any> = {}, total: number, index: string): void {
  const MAX_ROWS = 20;
  const COL_WIDTH = 44;

  console.log(`\n\x1b[1m\x1b[36mOVERVIEW: ${index} (${total.toLocaleString()} total matches)\x1b[0m\n`);

  const entries = Object.entries(aggs);
  if (entries.length === 0) {
    console.log('(no aggregatable keyword or date fields found in mapping)');
    return;
  }

  for (const [aggName, aggData] of entries) {
    const buckets: any[] = aggData?.buckets ?? [];
    const title = aggName.replace(/^by_/, '').replace(/_/g, ' ').toUpperCase();
    const isDate = aggName === 'by_year';

    console.log(`\x1b[1m${title}\x1b[0m`);
    console.log('─'.repeat(COL_WIDTH));

    if (!buckets.length) {
      console.log('(no data)\n');
      continue;
    }

    const sorted = isDate
      ? [...buckets].sort((a, b) => b.doc_count - a.doc_count)
      : buckets;

    for (const b of sorted.slice(0, MAX_ROWS)) {
      const rawLabel = isDate ? (b.key_as_string?.slice(0, 4) ?? b.key) : b.key;
      const count = b.doc_count.toLocaleString();
      const maxLabelLen = COL_WIDTH - count.length - 3;
      const label =
        String(rawLabel).length > maxLabelLen
          ? `${String(rawLabel).slice(0, maxLabelLen - 1)}…`
          : String(rawLabel);

      console.log(`${label.padEnd(maxLabelLen + 1)} ${count}`);
    }
    console.log('');
  }
}

async function runSearchCli(): Promise<void> {
  const { values } = parseArgs({
    args: argv.slice(2),
    allowNegative: true, // Erlaubt --no-exclude-embed zum Deaktivieren
    options: {
      'es-url': { type: 'string', default: 'http://localhost:9200' },
      index: { type: 'string', short: 'i' },
      'all-indices': { type: 'boolean', default: false },
      query: { type: 'string', short: 'q' },
      filter: { type: 'string', short: 'F', multiple: true },
      size: { type: 'string', short: 'n', default: '10' },
      scroll: { type: 'string', short: 's' },
      all: { type: 'boolean', short: 'a', default: false },
      overview: { type: 'boolean', short: 'o', default: false },
      'exclude-embed': { type: 'boolean', default: true },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      debug: { type: 'boolean', short: 'd', default: false },
      'list-fields': { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    printSearchHelp();
    return;
  }

  const targetIndex = values['all-indices'] ? '_all' : values.index;
  if (!targetIndex && !values.scroll) {
    printSearchHelp();
    return;
  }

  const client = new Client({ node: values['es-url'] });
  const batchSize = Number.parseInt(values.size, 10) || 100;
  const sort = buildElasticsearchSort(targetIndex);

  try {
    // 1. Continue an existing scroll_id manually if passed (and not a duration like "1m")
    const isScrollDuration = values.scroll ? /^\d+[smhdw]$/.test(values.scroll) : false;
    if (values.scroll && !isScrollDuration) {
      let currentScrollId: string | undefined = values.scroll;
      const collectedHits: any[] = [];

      try {
        do {
          const scrollRes = await client.scroll({
            scroll_id: currentScrollId!,
            scroll: '1m',
          });
          currentScrollId = scrollRes._scroll_id;

          if (scrollRes.hits.hits.length === 0) break;
          collectedHits.push(...scrollRes.hits.hits);

          if (!values.all) break;
        } while (currentScrollId);
      } finally {
        if (values.all && currentScrollId) {
          await client.clearScroll({ scroll_id: currentScrollId }).catch(() => {});
        }
      }

      console.log(
        JSON.stringify(
          values.all ? collectedHits : { scroll_id: currentScrollId, hits: collectedHits },
          null,
          2
        )
      );
      return;
    }

    const indexName = targetIndex!;
    const schema = await getIndexSchema(client, indexName);

    if (values['list-fields']) {
      console.log(`\nSchema for "${indexName}":`);
      for (const [field, info] of schema.entries()) {
        const kw = info.hasKeywordSubfield ? ' (+ .keyword)' : '';
        console.log(`  - ${field}: ${info.type}${kw}`);
      }
      return;
    }

    const vectorFields: string[] = [];
    const query = await buildElasticsearchQuery(
      client,
      {
        index: indexName,
        q: values.query,
        filters: parseCliFilters(values.filter),
      },
      vectorFields,
      schema
    );

    const shouldExcludeEmbed = values['exclude-embed'] && vectorFields.length > 0;
    const aggs = values.overview ? buildDynamicAggregations(schema) : undefined;

    // Gemeinsame Search-Payload einmalig aufbauen (vermeidet Duplikate in dry-run, all & standard)
    const baseSearchPayload = {
      index: indexName,
      size: values.overview ? 0 : batchSize,
      ...(!values.overview && shouldExcludeEmbed
        ? { _source: { excludes: vectorFields } }
        : {}),
      ...(values.overview
        ? { aggs }
        : {
            ...(values.all || values.scroll
              ? { scroll: values.scroll && isScrollDuration ? values.scroll : '1m' }
              : {}),
            ...(sort ? { sort } : {}),
          }),
      query,
    };

    // 2. --dry-run: Print the generated Elasticsearch DSL payload and exit without querying
    if (values['dry-run']) {
      console.log(JSON.stringify(baseSearchPayload, null, 2));
      return;
    }

    if (values.debug) {
      console.error(`[DEBUG] Target Index: ${indexName}`);
      console.error(`[DEBUG] Discovered Fields (${schema.size}):`, [...schema.keys()]);
      console.error(
        `[DEBUG] Exclude Embeddings: ${values['exclude-embed']}`,
        shouldExcludeEmbed ? `(excluded: ${vectorFields.join(', ')})` : ''
      );
      console.error('[DEBUG] Generated ES Query:', JSON.stringify(query, null, 2));
    }

    // 3. --overview: Run dynamic aggregations and print summary instead of hits
    if (values.overview) {
      const aggRes = await client.search(baseSearchPayload);
      const totalHits =
        typeof aggRes.hits.total === 'number'
          ? aggRes.hits.total
          : (aggRes.hits.total?.value ?? 0);

      printOverview(aggRes.aggregations, totalHits, indexName);
      return;
    }

    // 4. --all: Automatically fetch every page via scroll until exhausted, then clearScroll
    if (values.all) {
      const scrollTtl = baseSearchPayload.scroll!;
      const allHits: any[] = [];
      let scrollId: string | undefined;

      try {
        const initial = await client.search(baseSearchPayload);
        scrollId = initial._scroll_id;
        allHits.push(...initial.hits.hits);

        if (values.debug) {
          console.error(
            `[DEBUG] Page 1 fetched (${initial.hits.hits.length} hits), scroll_id: ${scrollId}`
          );
        }

        let page = 1;
        while (scrollId && initial.hits.hits.length > 0) {
          const next = await client.scroll({
            scroll_id: scrollId,
            scroll: scrollTtl,
          });
          scrollId = next._scroll_id;

          if (!next.hits.hits || next.hits.hits.length === 0) break;
          allHits.push(...next.hits.hits);

          page++;
          if (values.debug) {
            console.error(
              `[DEBUG] Page ${page} fetched (total: ${next.hits.hits.length} hits)`
            );
          }
        }
      } finally {
        if (scrollId) {
          await client.clearScroll({ scroll_id: scrollId }).catch(() => {});
          if (values.debug) {
            console.error('[DEBUG] Cleared scroll context');
          }
        }
      }


      const stream = fs.createWriteStream('allHits.json');
      stream.write('[\n');

      allHits.forEach((hit, index) => {
        const comma = index < allHits.length - 1 ? ',\n' : '\n';
        stream.write(JSON.stringify(hit) + comma);
      });

      stream.write(']');
      stream.end();

      // console.log(JSON.stringify(allHits, (key, value) =>  typeof value === "bigint" ? value.toString() : value , 2));


      return 'allHits.json';
    }

    // 5. Standard single-page search (or manual single-step --scroll <duration>)
    const result = await client.search(baseSearchPayload);

    if (values.scroll) {
      console.log(
        JSON.stringify(
          {
            scroll_id: result._scroll_id,
            total: result.hits.total,
            hits: result.hits.hits,
          },
          null,
          2
        )
      );
    } else {
      console.log(JSON.stringify(result.hits.hits, null, 2));
    }
  } finally {
    await client.close();
  }
}

runSearchCli().catch(console.error);
