import type { Project } from '../../core/project';
import type { BuildResult } from '../../core/project';
import type { DebugVar } from '../../core/compiler';
import type { XrefEntry } from '../../core/xref';
import type { Target, TargetStatus } from '../target';

export type SpecialTab = 'tags' | 'xref' | 'types' | 'tasks' | 'hardware' | 'comms' | 'diag' | 'objects' | 'compare' | 'history' | 'audit' | 'remoteio' | 'peers' | 'commissioning' | 'docs' | 'typicals';

/** What the engineering pages share: the project, the last build, and the online connection. */
export interface PanelCtx {
  project: Project;
  update: (fn: (p: Project) => Project) => void;
  build: BuildResult | null;
  xref: Map<string, XrefEntry>;
  ram: Uint8Array | null;
  target: Target | null;
  status: TargetStatus | null;
  forced: Set<number>;
  varByPath: Map<string, DebugVar>;
  log: (level: 'error' | 'warning' | 'info', text: string) => void;
  openXref: (key: string) => void;
  openPou: (id: string, line?: number) => void;
  openTab: (t: SpecialTab) => void;
}
