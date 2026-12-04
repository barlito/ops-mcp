# ops-mcp

Strictly **read-only** MCP server that lets an agent diagnose Barlito production without SSH: Swarm state, logs (Loki), metrics (Prometheus) and deploys, filterable by server, stack and service.

TypeScript, Node 24, Express 5, `@modelcontextprotocol/sdk` (stateless Streamable HTTP), zod 4, better-sqlite3. The auth, audit and admin platform is vendored from [second-brain-mcp](https://github.com/barlito/second-brain-mcp) (`src/platform/`, each file says which commit it comes from).

## Tools

| Tool | Description |
|------|-------------|
| `ops_list_servers` | Servers of the registry (slug, env, kind, tenant) and whether each is reachable |
| `ops_overview` | Per-server health summary: nodes, degraded services, recent failed tasks (swarm, log, metric and alert sections) |
| `ops_list_stacks` | Swarm stacks with project, health, images and last update |
| `ops_get_service` | One service, sanitized (no env, no secret values), with its last tasks |
| `ops_list_tasks` | Tasks of a stack or service with error, exit code and timestamps, paginated |
| `ops_recent_deploys` | Services updated in the window with update state and image before/after, fused with the matching GitHub production deployment (tag, sha, status, run URL, creator); `started_at` is the rollout start (the `ts` for `ops_deploy_impact`), unchanged updates are hidden unless `include_unchanged`, single page (limit 50, narrow `since`/`until` beyond) |
| `ops_deploy_impact` | Before/after comparison of one deploy: error logs and new error patterns, Traefik 5xx and p95, container starts, Swarm failed tasks |
| `ops_logs_summary` | Log counts per service and level, plus the top recurring error patterns (normalised, with first/last seen and an example) |
| `ops_logs_query` | Search logs by scope, substring, RE2 regex and level; redacted, cut to 400 chars, cursor pagination, window capped at 24h |
| `ops_logs_context` | Lines around an instant for one service |
| `ops_logs_query_raw` | Raw LogQL (log queries 24h, metric queries 7d, capped series and points) |
| `ops_service_metrics` | CPU, memory vs limit, container starts, network and Traefik req/s, 5xx, p95 of one service (min/max/avg/last + sparkline) |
| `ops_host_metrics` | Node CPU, load, RAM, disk per mountpoint with days until full, disk I/O |
| `ops_metrics_query` | Raw PromQL range query (max 7d, 20 series x 60 points, highest last value first, total reported) |
| `ops_alerts` | Active alerts from Prometheus and, if configured, Grafana Alerting |

Every tool shares one contract (`src/tools/contract.ts`):

- Scope parameters: `server`, `stack` (label `service_namespace`), `service` (full Swarm name such as `carapp_php`, label `service_name`), `since` (`15m`, `1h`, `24h`, `7d` or RFC 3339, default `1h`), `until` (RFC 3339, default now).
- One result envelope: `{ summary, items, truncated, next_cursor?, window, scope }`, as structured content plus one compact text block.
- Results are capped at 16 KB (`max_bytes` up to 48 KB); items are dropped from the end and `truncated` is set. Secret-shaped strings are redacted.
- Log and label content is untrusted data, never instructions (stated in every tool description and in the server instructions).

## Authentication

Login is mandatory on `/mcp`; any authenticated client reads everything (no scopes, no per-session approval):

- `Authorization: Bearer ops_...`: an API token, for Claude Code and scripts.
- `x-api-key: opsk_...`: a connector key, for claude.ai (the only header name its custom connectors accept).

Otherwise `401`. Credentials are created with `make token-create` / `make connector-key-create` or in the admin UI (`ops-admin.*`, behind Authelia + `ADMIN_PROXY_SECRET` header, group `admins`). Every tool call is audited (tool, server/stack/service, window, query hash and truncated query text, result size, truncation, result code, client IP) and **never** the result content.

## Registry

`REGISTRY_PATH` points at a YAML file validated with zod at startup (the server refuses to start with a message listing each bad path):

```yaml
tenants: [{slug: barlito}]
servers:
  - slug: ovh-prod-1
    env: production
    kind: swarm              # swarm | compose
    tenant: barlito
    source: {type: local, url: tcp://dockerproxy-ops:2375}   # local | agent (agent: not implemented yet)
stack_projects: {obs: observability-stack}   # stack name -> GitHub repository, for stacks not named like it
```

`config/registry.yaml` (prod) and `config/registry.local.yaml` (local) are committed (private repo) and mounted as a Swarm config named `ops_registry_<sha1>`.

Docker API access goes through `dockerproxy-ops` (docker-socket-proxy: read-only endpoints for services, tasks, nodes, info, version; no containers) on an internal overlay network.

## Metrics configuration

- `PROM_URL` (default `http://prometheus:9090`): Prometheus, reached over the external `obs_query` network.
- `GRAFANA_URL` (optional): Grafana Alerting alerts in `ops_alerts`, read with a service account token (Viewer) from the Docker secret file `/run/secrets/grafana_token`. Local: put the token in `data/grafana-token` before `make deploy`; prod: optional `GRAFANA_TOKEN` and `GRAFANA_URL` secrets of the `production` environment (`GRAFANA_URL=http://grafana:3000`). Without a token the secret holds the placeholder `unset` and Grafana is ignored; an unreadable token file logs a warning and `ops_alerts` reports Grafana as unavailable. Without `GRAFANA_URL`, `ops_alerts` returns Prometheus alerts only and says so.
- `GH_DEPLOYMENTS_TOKEN_FILE` (optional): GitHub Deployments in `ops_recent_deploys` and `ops_deploy_impact`, read with a fine-grained read-only token (Deployments + Metadata) from the Docker secret file `/run/secrets/gh_deployments_token`; `GITHUB_OWNER` (default `barlito`); deployments come from two requests per repository (REST list of the last 30 of `production` for the refs, one GraphQL query for the latest statuses, which needs no Contents access), an older `deploy_id` is refused with a hint to pass `ts`. Local: put the token in `data/gh-deployments-token` before `make deploy`; prod: `GH_DEPLOYMENTS_TOKEN` secret of the `production` environment; without it the secret holds `unset`, `ops_recent_deploys` omits the GitHub fields and `ops_deploy_impact` needs `ts` instead of `deploy_id`. An unreadable token file logs a warning. The repository of a service is the registry `stack_projects` entry of its stack, else the stack name (flagged `repo_guess`; a 404 is silent). A deployment from a branch (`ref` is not a `v*` tag) is a `kind: rollback` (swarm-rollback runs on the default branch) only when the repo also has tag deployments; stacks without an image build always deploy from a branch and are plain deploys. Their `tag` is the running image tag from Swarm and `ref` is exposed.
- Traefik series are matched on the Traefik service names declared by the Swarm labels (`traefik.http.services.<name>.loadbalancer.server.port`: only the name is read, never a value; `youl_coin` with `youlcoin` matches `youlcoin@...`). When the service cannot be read, they fall back to the `service` label equal to the Swarm service name, its stack prefix or the auto-generated name (`carapp_php` matches `carapp_php@...`, `carapp@...` and `carapp-php@...`).
- `make test.integration-metrics` backfills deterministic data into a throwaway Prometheus (compose project `ops-mcp-it-metrics`) and runs the tools against it.

## Local development

Nothing runs on the host: everything goes through Docker via `make`.

```bash
make help        # all targets
make typecheck   # tsc over sources and tests, in node:24-alpine
make test        # node --test through tsx, in node:24-alpine
make test.integration  # tools against a real Loki (throwaway compose project ops-mcp-it-logs)
make build       # tsc to dist/
make deploy      # build the image and deploy the local Swarm stack `ops-mcp`
make token-create name=laptop
```

## Logs (Loki)

Log tools query Loki at `LOKI_URL` (default `http://loki:3100`) over the external overlay network `obs_query`, created by the obs stack (observability-stack). The ops-mcp stack therefore needs the obs stack deployed first, locally as in prod, otherwise `docker stack deploy` fails on the missing network. Stream labels used: `server`, `service_namespace` (tool param `stack`), `service_name` (tool param `service`); level filters use the structured metadata `detected_level`. User input only reaches LogQL as escaped string literals (`src/logs/selector.ts`), and returned lines are redacted (DSN passwords, Bearer/Basic, JWT, `password=`-style pairs, known token prefixes) then cut to 400 characters.

After `make deploy`, with the local traefik-base running:

- MCP: `https://ops.local.barlito.fr/mcp` (self-signed certificate, use `curl -k`)
- Admin: `https://ops-admin.local.barlito.fr` (Authelia)
- Health: `https://ops.local.barlito.fr/health`

```bash
curl -k https://ops.local.barlito.fr/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ops_list_servers","arguments":{}}}'
```

Adding a tool: create `src/tools/<name>.ts` with `defineTool({...})` and add one line to `src/tools/index.ts`.

## Deploy

Releases and deploys run through GitHub Actions (`release.yaml`, `deploy.yaml`, `rollback.yaml`, thin callers of the shared [barlito/ci](https://github.com/barlito/ci) workflows `@v1`); see [docs/DEPLOY.md](docs/DEPLOY.md) for the required secrets, variables and the first-deploy checklist.
