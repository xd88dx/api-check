import type {
  BackupPayload,
  CellResult,
  ChannelSummary,
  GistStatus,
  KeyInput,
  PublicChannel,
  TaskState,
  TestDefaults,
} from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: { error?: string; issues?: { path: string; message: string }[] },
  ) {
    super(body?.error ?? `HTTP ${status}`);
  }
}

// ---------- M8 §15.1：密码即凭据（localStorage 持久化，X-Auth 头携带） ----------

const AUTH_KEY = 'api-check.password';

export function getStoredPassword(): string {
  try {
    return localStorage.getItem(AUTH_KEY) ?? '';
  } catch {
    return '';
  }
}

export function storePassword(password: string): void {
  try {
    if (password) localStorage.setItem(AUTH_KEY, password);
    else localStorage.removeItem(AUTH_KEY);
  } catch {
    // 环境受限时忽略（该次会话内已登录态丢失，401 会再弹）
  }
}

// 收到 401 → 通知 App 弹登录框；登录成功后唤醒等待中的请求重放。
// M8：并发 401 多请求各挂各的等待者，notifyLoginSuccess 全部唤醒（单槽会被后到者覆盖导致先到请求挂死）
let unauthorizedHandler: (() => void) | null = null;
let loginWaiters: Array<() => void> = [];
// M8：handler 未注册期间到达的 401 记为待处理态，注册后立即触发弹窗
let pendingUnauthorized = false;

export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
  if (handler && pendingUnauthorized) {
    pendingUnauthorized = false;
    handler();
  }
}

export function notifyLoginSuccess(): void {
  const ws = loginWaiters;
  loginWaiters = [];
  for (const w of ws) w();
}

export async function login(password: string): Promise<boolean> {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) return false;
  storePassword(password);
  return true;
}

export function logout(): void {
  storePassword('');
}

async function request<T>(path: string, init?: RequestInit, replay = true): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const password = getStoredPassword();
  if (password) headers['X-Auth'] = password;
  const res = await fetch(`/api${path}`, { ...init, headers: { ...headers, ...(init?.headers ?? {}) } });
  if (res.status === 401) {
    // 首次 401 → 弹登录框并等成功后重放一次；重放仍 401 → 按错误抛出。
    // handler 未注册（注册前的竞态窗口）也等待：记待处理态，注册后由 onUnauthorized 触发弹窗
    if (replay) {
      if (!unauthorizedHandler) pendingUnauthorized = true;
      await new Promise<void>((resolve) => {
        loginWaiters.push(resolve);
        unauthorizedHandler?.();
      });
      return request<T>(path, init, false);
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body);
  }
  return res.json() as Promise<T>;
}

export const api = {
  listChannels(): Promise<{
    channels: ChannelSummary[];
    testDefaults: TestDefaults;
    authRequired: boolean;
  }> {
    return request('/channels');
  },
  getChannel(id: string): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${id}`);
  },
  createChannel(body: {
    name: string;
    baseUrl: string;
    insecure: boolean;
  }): Promise<{ channel: PublicChannel }> {
    return request('/channels', { method: 'POST', body: JSON.stringify(body) });
  },
  updateChannel(
    id: string,
    body: { name?: string; baseUrl?: string; insecure?: boolean; enabled?: boolean },
  ): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${id}`, { method: 'PUT', body: JSON.stringify(body) });
  },
  deleteChannel(id: string): Promise<{ ok: boolean }> {
    return request(`/channels/${id}`, { method: 'DELETE' });
  },
  reorderChannels(ids: string[]): Promise<{ ok: boolean; ids: string[] }> {
    return request('/channels/order', { method: 'PUT', body: JSON.stringify({ ids }) });
  },
  exportBackup(): Promise<BackupPayload> {
    return request('/backup/export');
  },
  importBackup(payload: unknown): Promise<{ ok: boolean; imported: number; skipped: number }> {
    return request('/backup/import', { method: 'POST', body: JSON.stringify(payload) });
  },
  replaceKeys(id: string, keys: KeyInput[]): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${id}/keys`, {
      method: 'PUT',
      body: JSON.stringify({ keys }),
    });
  },
  // M6 §13.2：单 key 明文（全站唯一明文出口）
  getKeyPlaintext(id: string, keyId: string): Promise<{ key: string }> {
    return request(`/channels/${id}/keys/${keyId}/plaintext`);
  },
  updateModels(
    id: string,
    body: {
      selected?: string[];
      addManual?: string[];
      removeManual?: string[];
      removeModels?: string[];
    },
  ): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${id}/models`, { method: 'PUT', body: JSON.stringify(body) });
  },
  startProbe(id: string, body: { model?: string } = {}): Promise<{ task: TaskState }> {
    return request(`/channels/${id}/probe`, { method: 'POST', body: JSON.stringify(body) });
  },
  startCatalog(id: string): Promise<{ task: TaskState }> {
    return request(`/channels/${id}/catalog`, { method: 'POST' });
  },
  getTask(
    id: string,
    seenCompleted?: number,
  ): Promise<{
    task: TaskState | null;
    /** 矩阵任务时附带该渠道当前结果，供逐格增量上屏；完成数未变时服务端省略 */
    results?: Record<string, Record<string, CellResult>>;
    lastTestAt?: string | null;
  }> {
    const qs = seenCompleted !== undefined && seenCompleted >= 0 ? `?completed=${seenCompleted}` : '';
    return request(`/channels/${id}/task${qs}`);
  },
  startTest(
    id: string,
    body: {
      modelIds?: string[];
      keyIds?: string[];
      intervalMs?: number;
      timeoutMs?: number;
      repeat?: number;
    } = {},
  ): Promise<{ task: TaskState }> {
    return request(`/channels/${id}/test`, { method: 'POST', body: JSON.stringify(body) });
  },
  stopTest(): Promise<{ ok: boolean; stopped: number }> {
    return request('/test/stop', { method: 'POST', body: JSON.stringify({}) });
  },
  // M8：改为经 fetch 下载（直链无法携带 X-Auth 头，设密码后会 401）
  exportChannel(id: string): Promise<unknown> {
    return request(`/channels/${id}/export`);
  },
  // ---- M8：Gist 同步 ----
  getGist(): Promise<GistStatus> {
    return request('/gist');
  },
  putGist(body: { token?: string; gistId?: string }): Promise<{ ok: boolean }> {
    return request('/gist', { method: 'PUT', body: JSON.stringify(body) });
  },
  gistPush(): Promise<{ ok: boolean; action: string; gistId?: string; htmlUrl?: string }> {
    return request('/gist/push', { method: 'POST', body: JSON.stringify({}) });
  },
  gistPull(): Promise<{ ok: boolean; action: string; channels: number }> {
    return request('/gist/pull', { method: 'POST', body: JSON.stringify({}) });
  },
  gistSync(): Promise<{ ok: boolean; action: string; detail?: string }> {
    return request('/gist/sync', { method: 'POST', body: JSON.stringify({}) });
  },
};
