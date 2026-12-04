// Writes deterministic OpenMetrics (canonical labels) for `promtool tsdb create-blocks-from openmetrics`.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: genMetrics <output file>");

const STEP = 15;
const HOURS = 7;
// Ends 30 min ahead so queries at `now` never see the tail of the data (rate() windows would be short).
const end = Math.floor(Date.now() / 1000 / STEP) * STEP + 30 * 60;
const start = end - HOURS * 3600;
// `now` is 30 min before the end of the data.
const nowTs = end - 30 * 60;
const times: number[] = [];
for (let t = start; t <= end; t += STEP) times.push(t);

const lines: string[] = [];
function series(name: string, labels: Record<string, string>, value: (t: number, i: number) => number, exists: (t: number) => boolean = () => true): void {
  const l = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
  lines.push(`# TYPE ${name} gauge`);
  for (const [i, t] of times.entries()) if (exists(t)) lines.push(`${name}{${l}} ${value(t, i)} ${t}`);
}

const GiB = 1024 ** 3;
const base = (server: string) => ({ server, deployment_environment: "test" });
const container = (server: string, service: string, id: string) => ({ ...base(server), service_namespace: service.split("_")[0]!, service_name: service, container: `${service}.1.${id}`, host_name: "node-a" });
const node = (server: string, extra: Record<string, string> = {}) => ({ ...base(server), host_name: "node-a", ...extra });

// ovh-prod-1: shop_web uses 0.5 core (0.4 on lab), 256 MiB of a 512 MiB limit.
for (const [server, cores] of [["ovh-prod-1", 0.5], ["lab", 0.4]] as const) {
  const c = container(server, "shop_web", "aaa");
  series("container_cpu_usage_seconds_total", c, (_t, i) => i * STEP * cores);
  series("container_memory_working_set_bytes", c, () => 256 * 1024 ** 2);
  series("container_spec_memory_limit_bytes", c, () => 512 * 1024 ** 2);
  series("container_network_receive_bytes_total", c, (_t, i) => i * STEP * 1000);
  series("container_network_transmit_bytes_total", c, (_t, i) => i * STEP * 2000);
}
// One container from 3 h ago replaced 20 minutes ago: a single start inside a 1 h window.
series("container_start_time_seconds", container("ovh-prod-1", "shop_web", "old"), () => nowTs - 3 * 3600);
series("container_start_time_seconds", container("ovh-prod-1", "shop_web", "new"), () => nowTs - 20 * 60);

// Traefik names the service after the router label (shop@swarm), not the Swarm service.
const tf = { ...base("ovh-prod-1"), service: "shop@swarm", method: "GET" };
series("traefik_service_requests_total", { ...tf, code: "200" }, (_t, i) => i * STEP * 9);
series("traefik_service_requests_total", { ...tf, code: "500" }, (_t, i) => i * STEP * 1);
// A counter that moves rarely: 7, then 8 (50 min ago), then 9 (25 min ago). `now` is 30 min before the end of the data.
series("traefik_service_requests_total", { ...base("ovh-prod-1"), service: "sparse@swarm", method: "GET", code: "200" }, (t) => (t < nowTs - 50 * 60 ? 7 : t < nowTs - 25 * 60 ? 8 : 9));
// One series whose start time changes twice (two restarts inside the last hour, same labels).
series("container_start_time_seconds", container("ovh-prod-1", "restarty_web", "r"), (t) => (t < nowTs - 40 * 60 ? nowTs - 3 * 3600 : t < nowTs - 10 * 60 ? nowTs - 40 * 60 : nowTs - 10 * 60));
// A 5xx series born inside the window: Traefik creates code="500" at 1, increase() alone would say 0.
const born = { ...base("ovh-prod-1"), service: "born@swarm", method: "GET" };
series("traefik_service_requests_total", { ...born, code: "200" }, (t) => 100 + (t - start) / STEP);
series("traefik_service_requests_total", { ...born, code: "500" }, () => 1, (t) => t >= nowTs - 20 * 60);
// A counter at ~50 000 that vanished for 65 minutes before a 30 minute window and comes back: it is not a new series.
series("traefik_service_requests_total", { ...base("ovh-prod-1"), service: "gappy@swarm", method: "GET", code: "200" }, (t) => 50000 + Math.floor(Math.max(0, t - (nowTs - 30 * 60)) / 600), (t) => t < nowTs - 95 * 60 || t >= nowTs - 30 * 60);
// The label change: legacy series without `server` until 40 min ago, the same counter with `server` since (it continues).
const legacy = { deployment_environment: "test", service: "legacy@swarm", method: "GET", code: "200" };
series("traefik_service_requests_total", legacy, (t) => 1000 + (t - start) / 10, (t) => t < nowTs - 40 * 60);
series("traefik_service_requests_total", { ...base("ovh-prod-1"), service: "legacy@swarm", method: "GET", code: "200" }, (t) => 1000 + (t - start) / 10, (t) => t >= nowTs - 40 * 60);
// carapp's shape in prod: a sparse counter that first appears inside the window at 74 and reaches 90 (16 requests). increase() extrapolates
// it toward the window start and over-counts; the window total must be exactly the difference. Samples every 5 minutes.
series("traefik_service_requests_total", { ...base("ovh-prod-1"), service: "extrap@swarm", method: "GET", code: "200" }, (t) => 74 + Math.floor((t - (nowTs - 53 * 60)) / (3 * 60)), (t) => t >= nowTs - 53 * 60 && t % 300 === 0 && t <= nowTs + 60);
// carapp at the label change (reviewer's repro): the relabelled series first appear at T0 (off the scrape grid) carrying the old
// cumulative values 74 / 5 / 3 / 8, 5 hours before now, while the container series only exist from T0. The truth is 15 requests.
export const T0 = nowTs - 5 * 3600 + 7;
series("container_memory_working_set_bytes", { server: "ovh-prod-1", service_name: "carapp_php", host_name: "a" }, () => 1e8, (t) => t >= T0);
for (const [method, code, first, growth] of [["GET", "200", 74, 10], ["GET", "404", 5, 2], ["GET", "500", 3, 0], ["POST", "200", 8, 3]] as const) {
  const old = { service: "carapp@swarm", method, code };
  series("traefik_service_requests_total", old, (t) => Math.floor((first * (t - start)) / (T0 - start)), (t) => t < T0);
  series("traefik_service_requests_total", { ...old, server: "ovh-prod-1" }, (t) => first + Math.floor((growth * (t - T0)) / (nowTs - T0)), (t) => t >= T0);
}
writeFileSync(`${out}.t0`, String(T0));
// A restart that creates a new series (new container id): one start inside the last hour.
series("container_start_time_seconds", container("ovh-prod-1", "swarmy_web", "x1"), () => nowTs - 3 * 3600, (t) => t < nowTs - 30 * 60);
series("container_start_time_seconds", container("ovh-prod-1", "swarmy_web", "x2"), () => nowTs - 30 * 60, (t) => t >= nowTs - 30 * 60);
for (const [le, share] of [["0.1", 0.5], ["0.5", 1], ["+Inf", 1]] as const) {
  series("traefik_service_request_duration_seconds_bucket", { ...tf, le }, (_t, i) => i * STEP * 10 * share);
}

for (const server of ["ovh-prod-1", "lab"]) {
  const idle = server === "lab" ? 0.5 : 0.75;
  series("node_cpu_seconds_total", node(server, { cpu: "0", mode: "idle" }), (_t, i) => i * STEP * idle);
  series("node_cpu_seconds_total", node(server, { cpu: "0", mode: "user" }), (_t, i) => i * STEP * (1 - idle));
  series("node_load1", node(server), () => 1.5);
  series("node_load5", node(server), () => 1.25);
  series("node_load15", node(server), () => 1);
  series("node_memory_MemTotal_bytes", node(server), () => 8 * GiB);
  series("node_memory_MemAvailable_bytes", node(server), () => 2 * GiB);
  series("node_disk_io_time_seconds_total", node(server, { device: "sda" }), (_t, i) => i * STEP * 0.1);
  series("node_disk_read_bytes_total", node(server, { device: "sda" }), (_t, i) => i * STEP * 1000);
  series("node_disk_written_bytes_total", node(server, { device: "sda" }), (_t, i) => i * STEP * 3000);
  const fs = (mountpoint: string, fstype = "ext4") => node(server, { device: "sda1", mountpoint, fstype });
  series("node_filesystem_size_bytes", fs("/"), () => 100e9);
  series("node_filesystem_size_bytes", fs("/data"), () => 100e9);
  series("node_filesystem_size_bytes", fs("/run", "tmpfs"), () => 1e9);
  // "/" fills in exactly 10 days (5 GB/day); "/data" and the tmpfs are flat.
  series("node_filesystem_avail_bytes", fs("/"), (t) => 50e9 + (5e9 / 86400) * (end - t));
  series("node_filesystem_avail_bytes", fs("/data"), () => 80e9);
  series("node_filesystem_avail_bytes", fs("/run", "tmpfs"), () => 0.1e9);
}

lines.push("# EOF");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${lines.join("\n")}\n`);
console.log(`${lines.length} lines, ${times.length} samples per series`);
