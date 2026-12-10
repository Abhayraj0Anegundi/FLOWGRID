
export type TaskStatus = 'PENDING' | 'RUNNING' | 'RETRYING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface Task {
  id: string;
  task_type: string;
  status: TaskStatus;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface TaskList {
  items: Task[];
  total: number;
  limit: number;
  offset: number;
}

export interface Stats {
  total_tasks: number;
  pending_tasks: number;
  running_tasks: number;
  retrying_tasks: number;
  completed_tasks: number;
  failed_tasks: number;
  cancelled_tasks: number;
  active_workers: number;
}

export interface Worker {
  worker_id: string;
  status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN'; // UNKNOWN is set by the dashboard when it cannot reach the API
  current_task_id: string | null;
  hostname: string;
  processed_tasks: number;
  last_heartbeat_at: string;
  started_at: string;
}

export interface Attempt {
  id: string;
  attempt_number: number;
  worker_id: string;
  status: string;
  result: Record<string, unknown> | null;
  error_message: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface HealthResponse {
  status: string;
  app: string;
  environment: string;
}

export interface ReadinessResult {
  status: 'ready' | 'not_ready' | 'unavailable';
  postgres: 'ok' | 'error' | 'unknown';
  redis: 'ok' | 'error' | 'unknown';
  httpStatus: number;
}

export interface DispatcherHealth {
  status: 'healthy' | 'unhealthy' | 'not_monitored';
  detail: string;
  last_heartbeat_at: string | null;
  stale_after_seconds: number | null;
}

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      message = typeof body.detail === 'string'
        ? body.detail
        : JSON.stringify(body.detail ?? body);
    } catch { /* response did not contain JSON */ }
    throw new Error(message);
  }

  return response.json() as Promise<T>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCheck(value: unknown): value is 'ok' | 'error' {
  return value === 'ok' || value === 'error';
}

async function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const body = await request<unknown>('/health', { signal });

  if (
    !isObject(body) ||
    typeof body.status !== 'string' ||
    typeof body.app !== 'string' ||
    typeof body.environment !== 'string'
  ) {
    throw new Error('Health check returned an unexpected response');
  }

  return { status: body.status, app: body.app, environment: body.environment };
}

async function getReadiness(signal?: AbortSignal): Promise<ReadinessResult> {
  // Network errors, timeouts and non-JSON responses are left to the caller.
  const response = await fetch(`${API_BASE}/ready`, { signal });
  const body: unknown = await response.json();

  if (response.ok && isObject(body) && body.status === 'ready' && body.postgres === 'ok' && body.redis === 'ok') {
    return { status: 'ready', postgres: 'ok', redis: 'ok', httpStatus: response.status };
  }

  // A 503 that lists its checks is a real answer: it says which dependency is down.
  if (response.status === 503 && isObject(body) && isObject(body.detail) && body.detail.status === 'not_ready' && isObject(body.detail.checks)) {
    const { postgres, redis } = body.detail.checks;

    if (isCheck(postgres) && isCheck(redis) && (postgres === 'error' || redis === 'error')) {
      return { status: 'not_ready', postgres, redis, httpStatus: response.status };
    }
  }

  throw new Error(`Readiness check failed (${response.status})`);
}

async function getDispatcher(signal?: AbortSignal): Promise<DispatcherHealth> {
  const body = await request<unknown>('/api/v1/dispatcher', { signal });

  if (
    !isObject(body) ||
    (body.status !== 'healthy' && body.status !== 'unhealthy' && body.status !== 'not_monitored') ||
    typeof body.detail !== 'string'
  ) {
    throw new Error('Dispatcher check returned an unexpected response');
  }

  return body as unknown as DispatcherHealth;
}

export const api = {
  stats: () => request<Stats>('/api/v1/stats'),
  tasks: (status = '') => request<TaskList>(`/api/v1/tasks?limit=40${status ? `&status=${status}` : ''}`),
  task: (id: string) => request<Task>(`/api/v1/tasks/${id}`),
  workers: () => request<Worker[]>('/api/v1/workers'),
  attempts: (id: string) => request<Attempt[]>(`/api/v1/tasks/${id}/attempts`),

  health: getHealth,
  readiness: getReadiness,
  dispatcher: getDispatcher,

  createTask: (task_type: string, payload: Record<string, unknown>, max_attempts = 3) =>
    request<Task>('/api/v1/tasks', {
      method: 'POST',
      body: JSON.stringify({ task_type, payload, max_attempts }),
    }),

  cancelTask: (id: string) =>
    request<Task>(`/api/v1/tasks/${id}/cancel`, { method: 'POST' }),
};
