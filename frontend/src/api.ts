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
  status: 'ONLINE' | 'OFFLINE';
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
      message = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail ?? body);
    } catch { /* response did not contain JSON */ }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export const api = {
  stats: () => request<Stats>('/api/v1/stats'),
  tasks: (status = '') => request<TaskList>(`/api/v1/tasks?limit=40${status ? `&status=${status}` : ''}`),
  task: (id: string) => request<Task>(`/api/v1/tasks/${id}`),
  workers: () => request<Worker[]>('/api/v1/workers'),
  attempts: (id: string) => request<Attempt[]>(`/api/v1/tasks/${id}/attempts`),
  createTask: (task_type: string, payload: Record<string, unknown>, max_attempts = 3) =>
    request<Task>('/api/v1/tasks', { method: 'POST', body: JSON.stringify({ task_type, payload, max_attempts }) }),
  cancelTask: (id: string) => request<Task>(`/api/v1/tasks/${id}/cancel`, { method: 'POST' }),
};
