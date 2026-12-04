import { z } from "zod";
import type { Registry } from "../registry";
import { type GhDeployment, isRepoName, isTagRef } from "./GitHubClient";

// A tagged deployment is created before its rollout reaches Swarm, never long after.
const TAG_BEFORE_MS = 30 * 60_000;
const TAG_AFTER_MS = 5 * 60_000;
// A rollback (branch ref in a repo that deploys tags) and a branch deploy start their rollout right away.
const BRANCH_AFTER_MS = 5 * 60_000;
const BRANCH_BEFORE_MS = 30_000;
export const DEFAULT_OWNER = "barlito";

export const DeployLinkSchema = z.object({
  deployment_id: z.number(),
  kind: z.enum(["deploy", "rollback"]),
  tag: z.string().optional(),
  // Set for deployments from a branch (swarm-rollback, or stacks without an image build).
  ref: z.string().optional(),
  sha: z.string(),
  status: z.string(),
  run_url: z.string().optional(),
  creator: z.string().optional(),
  created_at: z.string(),
});
export type DeployLink = z.infer<typeof DeployLinkSchema>;

export const bareTag = (tag: string): string => tag.replace(/^v/, "");

export interface SwarmFacts {
  // Start of the update (rollout start, else Swarm's updated_at).
  at: number;
  // Current image, then the one that failed after an automatic rollback.
  images: Array<{ name: string; tag?: string }>;
  // The image differs from the previous one.
  changed: boolean;
  // The update carries a state (completed, rollback_completed, paused...).
  hasState: boolean;
}

// The image path without its registry host.
export function imagePath(name: string): string {
  const parts = name.split("/");
  return parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!) ? parts.slice(1).join("/") : name;
}

// An image belongs to the deployed app when it is `<owner>/<repo>` or `<owner>/<repo>-<suffix>` (ghcr.io/barlito/carapp,
// barlito/youl-tcg-php): postgres, rabbitmq, adminer and other owners' images are never a deployment of the app.
export function ownsImage(name: string, repo: string, defaultOwner = DEFAULT_OWNER): boolean {
  const owner = repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : defaultOwner;
  const app = repoName(repo).toLowerCase();
  const [imageOwner, image] = imagePath(name).split("/");
  if (image === undefined || imageOwner!.toLowerCase() !== owner.toLowerCase()) return false;
  const lower = image.toLowerCase();
  return lower === app || lower.startsWith(`${app}-`);
}

export const repoName = (repo: string): string => repo.slice(repo.lastIndexOf("/") + 1);

// Repo of a service: the registry's stack_projects entry, else (one stack, one repo) the stack name, flagged as a guess.
export function resolveRepoRef(service: { stack?: string }, registry: Registry): { repo: string; guess: boolean } | undefined {
  if (service.stack === undefined) return undefined;
  if (Object.hasOwn(registry.stack_projects, service.stack)) return { repo: registry.stack_projects[service.stack]!, guess: false };
  return isRepoName(service.stack) ? { repo: service.stack, guess: true } : undefined;
}

export const resolveRepo = (service: Parameters<typeof resolveRepoRef>[0], registry: Registry): string | undefined => resolveRepoRef(service, registry)?.repo;


const nearest = (candidates: GhDeployment[], at: number): GhDeployment | undefined =>
  candidates.reduce<GhDeployment | undefined>((best, d) => (best === undefined || Math.abs(Date.parse(d.created_at) - at) < Math.abs(Date.parse(best.created_at) - at) ? d : best), undefined);

// The deployment an update belongs to, the nearest in time among:
// - a tagged deployment whose tag is the tag of one of the update's own images (created up to 30 min before, 5 after);
// - a rollback (branch ref in a repo that deploys tags): the update has an own image, really changed (image or state), and starts within [-30 s, +5 min];
// - a branch deployment of a repo without tags: the update starts within [-30 s, +5 min] and really changed (image or state).
// An image that is not the app's (postgres, rabbitmq) never matches: a stack deploy touches those services without deploying them.
export function matchDeployment(facts: SwarmFacts, deployments: GhDeployment[], repo: string, owner = DEFAULT_OWNER): GhDeployment | undefined {
  const own = facts.images.filter((i) => ownsImage(i.name, repo, owner));
  const tags = new Set(own.flatMap((i) => (i.tag ? [bareTag(i.tag)] : [])));
  return nearest(
    deployments.filter((d) => {
      const age = facts.at - Date.parse(d.created_at);
      // A deployment whose ref is unknown cannot be told from anything.
      if (d.ref === "") return false;
      if (isTagRef(d.ref)) return age >= -TAG_AFTER_MS && age <= TAG_BEFORE_MS && tags.has(bareTag(d.ref));
      if (age < -BRANCH_BEFORE_MS || age > BRANCH_AFTER_MS || !(facts.changed || facts.hasState)) return false;
      return d.rollback ? own.length > 0 : true;
    }),
    facts.at,
  );
}

export function linkOf(d: GhDeployment, swarmTag?: string): DeployLink {
  const branch = !isTagRef(d.ref);
  const tag = branch ? swarmTag : d.ref;
  return {
    deployment_id: d.id,
    kind: d.rollback ? "rollback" : "deploy",
    ...(tag ? { tag } : {}),
    ...(branch && d.ref !== "" ? { ref: d.ref } : {}),
    sha: d.sha.slice(0, 7),
    status: d.status,
    ...(d.run_url ? { run_url: d.run_url } : {}),
    ...(d.creator ? { creator: d.creator } : {}),
    created_at: d.created_at,
  };
}
