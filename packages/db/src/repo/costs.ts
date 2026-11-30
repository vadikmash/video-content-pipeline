import { summarizeCosts, type CostRecord, type ProjectCost } from "@vcp/core";
import { asc, eq } from "drizzle-orm";
import { getDb } from "../client";
import { providerCosts } from "../schema";

export async function insertCosts(records: CostRecord[]): Promise<void> {
  if (!records.length) return;
  await getDb().insert(providerCosts).values(records.map((r) => ({
    projectId: r.projectId,
    stage: r.stage,
    port: r.port,
    provider: r.provider,
    model: r.model ?? null,
    requestId: r.requestId ?? null,
    units: r.units,
    unitPrices: r.unitPrices,
    priceVersion: r.priceVersion,
    costUsd: r.costUsd,
  })));
}

export async function listProjectCosts(projectId: string) {
  return getDb().select().from(providerCosts).where(eq(providerCosts.projectId, projectId))
    .orderBy(asc(providerCosts.createdAt), asc(providerCosts.id));
}

export async function projectCost(projectId: string): Promise<ProjectCost> {
  return summarizeCosts(await listProjectCosts(projectId));
}
