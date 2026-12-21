export interface PublicKey {
  id: string;
  label: string;
  key: string; // 已掩码形态
  enabled: boolean;
  concurrency: number;
  createdAt: string;
}

export type Cls = 'ok' | 'unsupported' | 'auth' | 'rate_limited' | 'timeout' | 'error';

export interface PublicProbeResult {
  url: string;
  cls: Cls;
  latencyMs: number;
  httpStatus: number | null;
  rawSnippet: string;
  at: string;
  model?: string; // 探测实际命中的模型（目录非空时显示）
}

export interface ChannelStatePublic {
  probe?: Record<string, PublicProbeResult>;
  catalogAt?: string;
  lastTestAt?: string;
  results?: Record<string, Record<string, CellResult>>;
  task?: TaskSnapshotPublic;
}

export interface RepeatDetail {
  cls: Cls;
  latencyMs: number;
  httpStatus: number | null;
  rawSnippet: string;
  at: string;
}

export interface CellResult {
  cls: Cls;
  latencyMs: number;
  httpStatus: number | null;
  rawSnippet: string;
  at: string;
  /** M7 §14：每次尝试明细（成功即停，长度 ≤ repeat）。主字段=最后一次尝试结果。 */
  repeats?: RepeatDetail[];
}

export interface TaskSnapshotPublic {
  type: 'probe' | 'catalog' | 'test';
  running: boolean;
  stopped: boolean;
  current?: { modelId: string; keyId: string; index: number };
  total: number;
}

export interface PublicModel {
  id: string;
  selected: boolean;
  source: 'catalog' | 'manual';
  contextHint?: string;
  /** 最近一次目录拉取中已不存在 */
  stale?: boolean;
}

/** 列表摘要（GET /channels）：计数与状态概览，不带 models/results */
export interface ChannelSummary {
  id: string;
  name: string;
  baseUrl: string;
  insecure: boolean;
  enabled: boolean;
  createdAt: string;
  keyCount: number;
  enabledKeyCount: number;
  modelCount: number;
  selectedModelCount: number;
  probeOk: number;
  probeTotal: number;
  resultOk: number;
  resultTotal: number;
  catalogAt: string | null;
  lastTestAt: string | null;
}

export interface PublicChannel {
  id: string;
  name: string;
  baseUrl: string;
  insecure: boolean;
  enabled: boolean;
  createdAt: string;
  keys: PublicKey[];
  models: PublicModel[];
  state?: ChannelStatePublic;
}

export interface TaskState {
  type: 'probe' | 'catalog' | 'test';
  running: boolean;
  stopped: boolean;
  currentIndex: number;
  total: number;
  /** 矩阵已完成格数（进度以此为准） */
  completed?: number;
  current?: { modelId: string; keyId: string; index: number };
  /** 矩阵并发时所有在飞格 */
  currents?: { modelId: string; keyId: string; index: number }[];
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

/** PUT /channels/:id/keys 的请求条目（key 留空 = 不改） */
export interface KeyInput {
  id?: string;
  label: string;
  key?: string;
  enabled: boolean;
  concurrency: number;
}

/** 全局测试默认值（M5：含 repeat） */
export interface TestDefaults {
  intervalMs: number;
  timeoutMs: number;
  repeat: number;
}

/** M8：Gist 同步状态（GET /api/gist；token 只回掩码） */
export interface GistStatus {
  configured: boolean;
  tokenMasked: string;
  gistId: string;
  syncedAt: number | null;
  lastResult: string;
}

/** 备份文件(GET /api/backup/export;本地明文备份,channels 内含 key 明文;Gist 侧为密文) */
export interface BackupPayload {
  app: string;
  version: number;
  exported_at: number;
  config: {
    channels: unknown[];
    testDefaults: TestDefaults;
  };
}
