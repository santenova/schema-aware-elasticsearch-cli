# Elasticsearch Schema-Aware Dynamic Search CLI

A schema-aware command-line interface for querying, filtering, scrolling, and summarizing Elasticsearch indices using TypeScript (`tsx`). It automatically inspects index mappings to build type-safe Lucene queries, dynamic range/term filters, and summary aggregations without manual DSL boilerplate.

## Features

- **Schema-Aware Querying:** Automatically discovers mapped `text` fields to execute Lucene `query_string` searches across relevant fields.
- **Dynamic Filtering:** Supports exact matches, comma-separated multi-value (`IN`) lists, and range bounds (`min:` / `max:` prefixes or CamelCase equivalents) adapted to field mapping types.
- **Index Inspection & Dry-Runs:** Inspect discovered field types (`--list-fields`) or preview generated Elasticsearch DSL JSON (`--dry-run`) before hitting the cluster.
- **Built-in Aggregations:** Generate quick data summaries with top keyword buckets and yearly date histograms via `--overview`.
- **Pagination & Full Scroll Export:** Step through large datasets manually with a `scroll_id` or automatically exhaust all pages with `--all`.
- **Clean Output by Default:** Automatically strips heavy dense/sparse vector embedding arrays from `_source` results unless explicitly requested (`--no-exclude-embed`).

## Prerequisites

- [Node.js](https://nodejs.org) (v18+ recommended)
- `tsx` (or `npx` to execute `search.ts` directly)
- Access to a running Elasticsearch instance (defaults to `http://localhost:9200`)

## Usage

```bash
npx tsx build/index.js [options]
```

### Target & Connection Options

| Flag | Description | Default |
| :--- | :--- | :--- |
| `--es-url <url>` | Elasticsearch base URL | `http://localhost:9200` |
| `-i, --index <name>` | Target index name, alias, or wildcard pattern | — |
| `--all-indices` | Search across all non-system indices (`_all`) | `false` |
| `--list-fields` | Inspect discovered fields and mapping types for the target index | `false` |

### Query & Dynamic Filter Options

| Flag | Description |
| :--- | :--- |
| `-q, --query <lucene>` | Lucene `query_string` executed across all mapped text fields |
| `-F, --filter <key=value>` | Dynamic mapping-aware filter (repeatable). See filter syntax below. |

**Supported Filter Formats (`-F`):**
- **Exact match:** `-F role=assistant`
- **Multi-value (`IN`):** `-F country=USA,Canada`
- **Range bounds:** `-F min:year=2020 -F max:price=100`
- **CamelCase range:** `-F minMessageCount=4`

### Pagination & Scroll Options

| Flag | Description | Default |
| :--- | :--- | :--- |
| `-n, --size <num>` | Number of hits per page / scroll batch | `10` |
| `-s, --scroll <ttl\|id>` | Start a scroll session with a TTL (e.g., `1m`) or continue an existing `scroll_id` | — |
| `-a, --all` | Automatically fetch all pages until the scroll finishes | `false` |

### Output & Diagnostic Options

| Flag | Description | Default |
| :--- | :--- | :--- |
| `--exclude-embed` | Exclude vector/embedding fields from `_source` output | `true` |
| `--no-exclude-embed` | Include vector/embedding fields in `_source` output | `false` |
| `-o, --overview` | Run dynamic aggregations and display a summary overview | `false` |
| `--dry-run` | Print the generated Elasticsearch DSL query without executing | `false` |
| `-d, --debug` | Print target index, discovered fields, and DSL query to `stderr` | `false` |
| `-h, --help` | Show the help message and exit | — |

## Examples

### 1. Schema Inspection & Dry-Run

List all discovered fields and mapping types in an index:
```bash
npx tsx build/index.js -i mywords --list-fields
```

Preview the generated Elasticsearch DSL query without executing it:
```bash
npx tsx build/index.js -i mywords -q "ocean OR cleanup" -F role=assistant --dry-run
```

### 2. Full-Text Search & Dynamic Filters

Search across all mapped text fields using AND/OR/phrase Lucene syntax:
```bash
npx tsx build/index.js -i mywords -q '"ocean cleanup" AND (geo OR vector)'
```

Combine exact, multi-value (`IN`), and numeric range filters:
```bash
npx tsx build/index.js -i mywords -q "ocean" -F role=assistant,user -F min:messageCount=4
```

Search across all non-system indices with debug output printed to `stderr`:
```bash
npx tsx build/index.js --all-indices -q "ocean OR cleanup" -F role=assistant --debug
```

Include dense/sparse vector arrays in the returned documents:
```bash
npx tsx build/index.js -i mywords -q "ocean" --no-exclude-embed
```

### 3. Aggregations Overview

Display top keyword buckets and a yearly date histogram summary:
```bash
npx tsx build/index.js -i mywords --overview
```

Run a filtered overview matching a specific query:
```bash
npx tsx build/index.js -i ufo_cases -q "triangle" -F country=USA --overview
```

### 4. Pagination & Full Scroll Export

Automatically fetch every matching document across all pages:
```bash
npx tsx build/index.js -i mywords -q "ocean" -n 200 --all
```

Start a manual scroll session (with a 1-minute keep-alive) to obtain a `scroll_id`:
```bash
npx tsx build/index.js -i mywords -q "ocean" -n 50 --scroll 1m
```

Fetch the next batch using a returned `scroll_id`:
```bash
npx tsx build/index.js --scroll "FGluY2x1ZGVfY29udGV4dF91dWlkDXF1ZXJ5QW5kRmV0Y2gBF..."
```

