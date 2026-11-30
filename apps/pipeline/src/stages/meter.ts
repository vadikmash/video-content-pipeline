import { priceUsage, type CostRecord, type UsageReport, type UsageSink } from "@vcp/core";
import type { Store } from "../store/types";

/**
 * Collects the paid calls one stage makes and writes them to the cost ledger.
 * Each report is priced and written as it arrives, so a stage that fails after
 * paying still leaves its rows. `flush` waits for the writes; `runStage` calls it,
 * and the review-time handlers (asset replacement, animation) rely on the server
 * finishing them. A ledger write that fails is logged and never fails the stage.
 */
export class UsageMeter {
  private readonly pending: Promise<void>[] = [];
  readonly records: CostRecord[] = [];

  constructor(
    private readonly store: Pick<Store, "insertCosts">,
    readonly projectId: string | null,
    readonly stage: string,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  readonly report: UsageSink = (usage: UsageReport) => {
    const record: CostRecord = { ...usage, projectId: this.projectId, stage: this.stage, ...priceUsage(usage, this.env) };
    this.records.push(record);
    this.pending.push(this.store.insertCosts([record]).catch((err: unknown) => {
      console.warn(`cost ledger: could not record ${usage.provider} usage for ${this.stage}:`, err);
    }));
  };

  async flush(): Promise<void> {
    await Promise.all(this.pending.splice(0));
  }
}
