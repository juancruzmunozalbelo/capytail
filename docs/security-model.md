# Security Model

Capytail splits runtime selection from local administration.

## Runtime: MCP

The MCP server is read-only and exposes only:

- `capytail_route`
- `capytail_list`
- `capytail_get_capability`

`route` and `list` return compact metadata. They do not return `contentRef` or full file contents.

`get_capability` returns full local content for a discovered logical skill or agent id. This is intentionally separate from routing so agents can fetch only selected context.

## Administration: CLI

`capytail add-skill` is the local write path.

It:

1. accepts a local skill path;
2. runs SkillSpector static scan with `--no-llm`;
3. blocks high-risk results;
4. copies accepted skills into `.capytail/skills/<name>/`;
5. enriches the copied `SKILL.md` with routing metadata when missing;
6. registers `.capytail/skills` in `capytail.config.json`;
7. adds a `project_has_skill` graph edge for project association.

It does not modify the source skill.

## Project association

Capytail uses the existing capability graph to associate skills with projects.

Example:

```json
{
  "graph": {
    "projectId": "project:my-app",
    "edges": [
      {
        "from": "project:my-app",
        "relation": "project_has_skill",
        "to": "skill:project:reviewer"
      }
    ]
  }
}
```

The router uses this graph as a deterministic boost. It does not execute the skill.

## Local model reranking

Ollama or any local LLM reranker is not part of the default security model.

If added later, it should be:

- disabled by default;
- limited to compact top-k metadata;
- forbidden from receiving full skill bodies by default;
- bounded by timeout;
- documented as a separate trust boundary.
