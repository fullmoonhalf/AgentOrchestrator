import type { Artifact, Asset, AssetRef, Mission } from "./model.ts";

export interface FilterConditions {
  outcome?: "accepted" | "rejected" | "cancelled";
  missionId?: string;
  agentId?: string;
  kind?: Asset["kind"];
  nameContains?: string;
  decisionOutputOnly?: boolean;
}

export interface FilterDefinition {
  name: string;
  description: string;
  /** Empty conditions match everything. Null means manual selection only. */
  conditions: FilterConditions | null;
  include: AssetRef[];
  exclude: AssetRef[];
}

export interface FilterRef {
  filterId: string;
  revision: number;
}

/** One immutable revision of a Product's output filter. */
export interface FilterRevision extends FilterRef {
  productId: string;
  definition: FilterDefinition;
  deleted: boolean;
  createdAt: string;
}

/** Mission input provenance. Execution reads only the fixed Mission.inputs. */
export interface InputFilter extends FilterRef {
  /** When choosing an older definition, explicitly acknowledge the current revision. */
  reviewedHeadRevision?: number;
  /** Subset of Mission.inputs picked through this filter. */
  refs: AssetRef[];
}

export type FilterChange =
  | { action: "create"; definition: FilterDefinition }
  | { action: "edit"; target: FilterRef; definition: FilterDefinition }
  | { action: "delete"; target: FilterRef };

export const refKey = (ref: AssetRef) => ref.assetId + ":" + ref.revision;

export function activeFilters(history: FilterRevision[], productId: string) {
  const current = new Map<string, FilterRevision>();
  for (const entry of history) {
    if (entry.productId === productId) current.set(entry.filterId, entry);
  }
  return [...current.values()].filter(entry => !entry.deleted);
}

/** Exact lookup also works for an issued Mission after the filter has been deleted. */
export function filterAt(history: FilterRevision[], productId: string, pin: FilterRef) {
  return history.find(f => f.productId === productId && f.filterId === pin.filterId &&
    f.revision === pin.revision && !f.deleted);
}

/** Only for drafts and issuance. A newer revision invalidates review, never changes the source. */
export function inspectInputFilter(history: FilterRevision[], productId: string, pin: InputFilter) {
  const source = filterAt(history, productId, pin);
  const head = history.findLast(f => f.productId === productId && f.filterId === pin.filterId);
  const stale = !source || !head || head.deleted || head.revision !== (pin.reviewedHeadRevision ?? pin.revision);
  return { source, head, stale };
}

export interface ProductRow {
  ref: AssetRef;
  asset: Asset;
  artifact: Artifact;
  mission: Mission;
}

export function isDecisionOutput({ artifact, ref }: ProductRow) {
  const output = artifact.decisionTarget?.output;
  return !!output && refKey(output) === refKey(ref);
}

/** Apply only to rows belonging to the filter's Product. */
export function matchesFilter(definition: FilterDefinition) {
  const include = new Set(definition.include.map(refKey));
  const exclude = new Set(definition.exclude.map(refKey));
  const c = definition.conditions;
  const name = c?.nameContains?.trim().toLowerCase();
  return (row: ProductRow) => {
    const key = refKey(row.ref);
    if (exclude.has(key)) return false;
    if (include.has(key)) return true;
    return c !== null &&
      (!c.outcome || c.outcome === row.artifact.outcome) &&
      (!c.missionId || c.missionId === row.mission.id) &&
      (!c.agentId || c.agentId === row.mission.agentId) &&
      (!c.kind || c.kind === row.asset.kind) &&
      (!name || row.asset.name.toLowerCase().includes(name)) &&
      (!c.decisionOutputOnly || isDecisionOutput(row));
  };
}
