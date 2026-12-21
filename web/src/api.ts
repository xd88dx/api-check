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

// ---------- 会话鉴权：密码只在登录时发送一次，服务端下发 HttpOnly Cookie，
// 前端不保存密码（旧版 localStorage 明文密码在启动时清除） ----------
try {
  localStorage.removeItem('api-check.password');
} catch {
  // 环境受限时忽略
}

let unauthorizedHandler: (() => void) | null = null;
let loginWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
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
  for (const w of ws) w.resolve();
}

/** 用户取消登录：等待中的请求以 401 失败退出，不再无限挂起 */
export function notifyLoginCancelled(): void {
  const ws = loginWaiters;
  loginWaiters = [];
  for (const w of ws) w.reject(new ApiError(401, { error: 'unauthorized' }));
}

const DEFAULT_TIMEOUT_MS = 30000;

async function fetchWithTimeout(
  path: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`/api${path}`, {
      ...init,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Check': '1',
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export type LoginResult = 'ok' | 'wrong' | 'rate_limited' | 'network';

export async function login(password: string): Promise<LoginResult> {
  try {
    const res = await fetchWithTimeout(
      '/login',
      { method: 'POST', body: JSON.stringify({ password }) },
      10000,
    );
    if (res.ok) return 'ok';
    if (res.status === 429) return 'rate_limited';
    return 'wrong';
  } catch {
    return 'network';
  }
}

export async function logout(): Promise<void> {
  try {
    await fetchWithTimeout('/logout', { method: 'POST', body: '{}' }, 10000);
  } catch {
    // 登出失败也照常刷新，401 会重新弹登录框
  }
}

async function request<T>(
  path: string,
  init?: RequestInit,
  replay = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const res = await fetchWithTimeout(path, init, timeoutMs);
  if (res.status === 401 && replay) {
    if (!unauthorizedHandler) pendingUnauthorized = true;
    await new Promise<void>((resolve, reject) => {
      loginWaiters.push({ resolve, reject });
      unauthorizedHandler?.();
    });
    return request<T>(path, init, false, timeoutMs);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      issues?: { path: string; message: string }[];
    };
    throw new ApiError(res.status, body);
  }
  return res.json() as Promise<T>;
}

const enc = encodeURIComponent;

export const api = {
  listChannels(): Promise<{
    channels: ChannelSummary[];
    testDefaults: TestDefaults;
    authRequired: boolean;
  }> {
    return request('/channels');
  },
  getChannel(id: string): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${enc(id)}`);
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
    body: { name?: string; baseUrl?: string; insecure?: boolean; enabled?: boolean; deprecated?: boolean },
  ): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${enc(id)}`, { method: 'PUT', body: JSON.stringify(body) });
  },
  deleteChannel(id: string): Promise<{ ok: boolean }> {
    return request(`/channels/${enc(id)}`, { method: 'DELETE' });
  },
  reorderChannels(ids: string[]): Promise<{ ok: boolean; ids: string[] }> {
    return request('/channels/order', { method: 'PUT', body: JSON.stringify({ ids }) });
  },
  exportBackup(): Promise<BackupPayload> {
    return request('/backup/export', undefined, true, 60000);
  },
  importBackup(payload: unknown): Promise<{ ok: boolean; imported: number; skipped: number }> {
    return request(
      '/backup/import',
      { method: 'POST', body: JSON.stringify(payload) },
      true,
      60000,
    );
  },
  replaceKeys(id: string, keys: KeyInput[]): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${enc(id)}/keys`, {
      method: 'PUT',
      body: JSON.stringify({ keys }),
    });
  },
  getKeyPlaintext(id: string, keyId: string): Promise<{ key: string }> {
    return request(`/channels/${enc(id)}/keys/${enc(keyId)}/plaintext`);
  },
  updateModels(
    id: string,
    body: {
      selected?: string[];
      addManual?: string[];
      removeModels?: string[];
    },
  ): Promise<{ channel: PublicChannel }> {
    return request(`/channels/${enc(id)}/models`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },
  startProbe(id: string, body: { model?: string } = {}): Promise<{ task: TaskState }> {
    return request(`/channels/${enc(id)}/probe`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  startCatalog(id: string): Promise<{ task: TaskState }> {
    return request(`/channels/${enc(id)}/catalog`, { method: 'POST', body: '{}' });
  },
  getTask(
    id: string,
    seenCompleted?: number,
  ): Promise<{
    task: TaskState | null;
    results?: Record<string, Record<string, CellResult>>;
    lastTestAt?: string | null;
  }> {
    const qs =
      seenCompleted !== undefined && seenCompleted >= 0 ? `?completed=${seenCompleted}` : '';
    return request(`/channels/${enc(id)}/task${qs}`, undefined, true, 15000);
  },
  startTest(
    id: string,
    body: {
      modelIds?: string[];
      keyIds?: string[];
      intervalMs?: number;
      timeoutMs?: number;
      repeat?: number;
      skipFreshMinutes?: number;
      keyScope?: 'first' | 'all';
    } = {},
  ): Promise<{ task: TaskState }> {
    return request(`/channels/${enc(id)}/test`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  stopTask(id: string): Promise<{ ok: boolean; stopped: boolean }> {
    return request(`/channels/${enc(id)}/task/stop`, {
      method: 'POST',
      body: '{}',
    });
  },
  exportChannel(id: string): Promise<unknown> {
    return request(`/channels/${enc(id)}/export`, undefined, true, 60000);
  },
  getGist(): Promise<GistStatus> {
    return request('/gist');
  },
  putGist(body: { token?: string; gistId?: string }): Promise<{ ok: boolean }> {
    return request('/gist', { method: 'PUT', body: JSON.stringify(body) });
  },
  gistPush(): Promise<{ ok: boolean; action: string; gistId?: string; htmlUrl?: string }> {
    return request('/gist/push', { method: 'POST', body: '{}' }, true, 60000);
  },
  gistPull(): Promise<{ ok: boolean; action: string; channels: number }> {
    return request('/gist/pull', { method: 'POST', body: '{}' }, true, 60000);
  },
};
