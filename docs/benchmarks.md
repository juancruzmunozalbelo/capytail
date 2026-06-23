# Benchmarks

These numbers are rough local measurements, not a formal benchmark suite.

Method:

- copied 43 installed `SKILL.md` files into a temporary project;
- measured JSON payload size with `bytes / 4` as approximate tokens;
- measured route and route+get wall time inside Node.js.

## Results

| Request | Full corpus | Route only | Route + selected content | Total time |
|---|---:|---:|---:|---:|
| Review + PR | ~121k tokens | ~1.3k | ~40.8k | ~80ms |
| Video + frame QA | ~121k tokens | ~1.0k | ~17.2k | ~71ms |
| Logs / test output | ~121k tokens | ~1.0k | ~13.6k | ~67ms |
| Git changelog | ~121k tokens | ~1.0k | ~7.4k | ~63ms |

## Interpretation

Capytail's routing payload is usually around 99% smaller than loading all skills.

Fetching selected content still saves roughly 66-94% depending on which skills are selected and how large they are.

The current bottleneck is not latency. It is selection quality. Better `aliases`, `triggers`, and `use_when` metadata improve routing more than adding a model reranker too early.

## Reproducing locally

Create or copy a skill corpus, point `capytail.config.json` at it, then compare:

```text
all SKILL.md bodies
vs
capytail_route(request)
vs
capytail_route(request) + capytail_get_capability(id)
```
