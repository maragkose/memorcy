export interface EvidenceItem {
  id: unknown;
  ts?: string;
}

/** One inferred pattern before it is written. */
export interface Draft {
  kind: string;
  key: string;
  label: string;
  action: string;
  symbol: string;
  score: number;
  support: number;
  scope: string;
  firstSeen?: string;
  lastSeen?: string;
  evidence: EvidenceItem[];
  muted?: boolean;
  pinned?: boolean;
}
