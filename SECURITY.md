# Security Policy

Capytail is experimental. Treat it as local developer tooling.

## Supported surface

Public MCP tools are read-only:

- `capytail_route`
- `capytail_list`
- `capytail_get_capability`

Skill ingestion is not exposed over MCP. It is available through the local CLI only:

```sh
capytail add-skill <path>
```

## Trust boundaries

### MCP runtime

The MCP server selects and returns local capability metadata. `capytail_get_capability` can return the full body of a discovered local skill or configured local agent by logical id.

Do not connect Capytail MCP to clients you do not trust with your local skill/agent content.

### CLI ingestion

`capytail add-skill` accepts local paths only. It rejects URL-like paths and caller-provided scanner paths.

The scanner path is fixed:

```text
$HOME/.pi/agent/tools/skillspector/.venv/bin/skillspector
```

The scanner is invoked with:

```text
scan <path> --no-llm --format json --output <report>
```

Accepted skills are copied into `.capytail/skills/<name>/`. The original source is not modified.

## Explicit non-goals

Capytail does not:

- proxy MCP calls;
- execute skills;
- install dependencies from skills;
- ingest remote URLs;
- run LLM SkillSpector scans;
- write client MCP configuration;
- create or manage agents;
- provide persistent memory.

## Reporting issues

Open a GitHub issue with:

- Capytail version;
- Node.js version;
- command or MCP tool used;
- minimal local fixture when possible;
- whether the issue involves disclosure, mutation, or scanner behavior.

Do not include private skill bodies or secrets in public issues.
