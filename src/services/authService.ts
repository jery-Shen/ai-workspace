export interface AuthUser {
  id: string;
  name: string;
}

export class UnauthorizedError extends Error {
  constructor() {
    super('需要重新登录');
    this.name = 'UnauthorizedError';
  }
}

function isAuthUser(value: unknown): value is AuthUser {
  return Boolean(
    value
    && typeof value === 'object'
    && 'id' in value
    && typeof value.id === 'string'
    && 'name' in value
    && typeof value.name === 'string',
  );
}

export async function getCurrentUser(signal?: AbortSignal): Promise<AuthUser> {
  const response = await fetch('/api/auth/me', { credentials: 'same-origin', signal });
  if (response.status === 401) throw new UnauthorizedError();
  if (!response.ok) throw new Error('无法确认登录状态');

  const body = await response.json() as { user?: unknown };
  if (!isAuthUser(body.user)) throw new Error('登录信息无效');
  return body.user;
}

export async function logout(): Promise<void> {
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!response.ok && response.status !== 401) throw new Error('退出登录失败');
}
