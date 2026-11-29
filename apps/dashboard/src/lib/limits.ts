import { acquireQuota, openProviderCircuit } from "@vcp/db";
import { Deferred, configureLimits } from "@vcp/limits";
import { sourceManifests } from "@vcp/providers/discover";

const limited = new Map(sourceManifests.filter((m) => !m.fake && m.limits.perMinute).map((m) => [m.id, m]));

/**
 * Same Postgres quota ledger the pipeline uses, for the idea sources the dashboard calls,
 * so button clicks and the cron share one per-minute budget and one 429 circuit.
 */
configureLimits({
  async acquire(provider, opts) {
    const manifest = limited.get(provider);
    if (!manifest) return;
    const blocked = await acquireQuota(provider, opts?.cost ?? 1, manifest.limits.perMinute);
    if (blocked) throw new Deferred(provider, Math.max(1_000, blocked.until.getTime() - Date.now()), blocked.reason);
  },
  async observe() {},
  async trip(provider, until, reason) {
    if (limited.has(provider)) await openProviderCircuit(provider, until, reason);
  },
});
