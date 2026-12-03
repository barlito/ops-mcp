import { z } from "zod";
import { REPO_LABEL } from "../cluster/types";
import type { Registry } from "../registry";
import { type GhDeployment, isRepoName, isTagRef } from "./GitHubClient";

// A deployment is created before its rollout reaches Swarm, never long after.
const BEFORE_UPDATE_MS = 30 * 60_000;
const AFTER_UPDATE_MS = 5 * 60_000;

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
  at: number;
  // Image tags the update may carry (the restored one and, after a rollback, the failed one).
  tags: string[];
}

// Repo of a service: its fr.barlito.repo label, else the registry's stack_projects entry, else (one service,
// one repo) the stack name, flagged as a guess.
export function resolveRepoRef(service: { labels: Record<string, string>; stack?: string }, registry: Registry): { repo: string; guess: boolean } | undefined {
  const fromLabel = service.labels[REPO_LABEL];
  if (fromLabel) return { repo: fromLabel, guess: false };
  if (service.stack === undefined) return undefined;
  if (Object.hasOwn(registry.stack_projects, service.stack)) return { repo: registry.stack_projects[service.stack]!, guess: false };
  return isRepoName(service.stack) ? { repo: service.stack, guess: true } : undefined;
}

export const resolveRepo = (service: Parameters<typeof resolveRepoRef>[0], registry: Registry): string | undefined => resolveRepoRef(service, registry)?.repo;

export const repoName = (repo: string): string => repo.slice(repo.lastIndexOf("/") + 1);

const nearest = (candidates: GhDeployment[], at: number): GhDeployment | undefined =>
  candidates.reduce<GhDeployment | undefined>((best, d) => (best === undefined || Math.abs(Date.parse(d.created_at) - at) < Math.abs(Date.parse(best.created_at) - at) ? d : best), undefined);

// The deployment created just before the update (nearest in time) that is either tagged like one of its images
// or has no tag (swarm-rollback runs on the default branch): a closer rollback wins over an older tagged deploy.
export function matchDeployment(facts: SwarmFacts, deployments: GhDeployment[]): GhDeployment | undefined {
  const tags = new Set(facts.tags.map(bareTag));
  return nearest(
    deployments.filter((d) => {
      const age = facts.at - Date.parse(d.created_at);
      return age >= -AFTER_UPDATE_MS && age <= BEFORE_UPDATE_MS && (!isTagRef(d.ref) || tags.has(bareTag(d.ref)));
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
    ...(branch ? { ref: d.ref } : {}),
    sha: d.sha.slice(0, 7),
    status: d.status,
    ...(d.run_url ? { run_url: d.run_url } : {}),
    ...(d.creator ? { creator: d.creator } : {}),
    created_at: d.created_at,
  };
}
