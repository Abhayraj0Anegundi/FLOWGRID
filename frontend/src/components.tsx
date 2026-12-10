import type { KeyboardEvent, ReactNode } from 'react';
import { ArrowUpRight, Ban, CheckCircle2, CircleAlert, Clock3, Cpu, ListTodo, LoaderCircle, RefreshCw, SearchX } from 'lucide-react';
import type { Task, TaskStatus, Worker } from './api';

export const statusLabels: Record<TaskStatus, string> = {
  PENDING: 'Queued', RUNNING: 'Running', RETRYING: 'Retrying', COMPLETED: 'Completed', FAILED: 'Failed', CANCELLED: 'Cancelled',
};

export function ago(value?: string | null) {
  if (!value) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(value).toLocaleDateString();
}

export function durationSeconds(task: Task) {
  if (!task.started_at) return 0;
  const end = task.completed_at ? new Date(task.completed_at).getTime() : Date.now();
  return Math.max(0, Math.round((end - new Date(task.started_at).getTime()) / 1000));
}

export function duration(task: Task) {
  if (!task.started_at) return '—';
  const seconds = durationSeconds(task);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function shortId(id: string) { return `${id.slice(0, 8)}…${id.slice(-4)}`; }

/** Three nodes joined through a hub: one flow, many workers. */
export function Logo() {
  return (
    <svg className="logo" width="38" height="38" viewBox="0 0 38 38" aria-hidden="true">
      <defs>
        <linearGradient id="logo-fill" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#58c7ff" />
          <stop offset="50%" stopColor="#6f7bff" />
          <stop offset="100%" stopColor="#b58cff" />
        </linearGradient>
      </defs>
      <rect width="38" height="38" rx="12" fill="url(#logo-fill)" />
      <path d="M19 19 11 11M19 19l10-2M19 19l-5 10" stroke="#0a0b1e" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="19" cy="19" r="4.2" fill="#0a0b1e" />
      <circle cx="11" cy="11" r="3" fill="#fff" />
      <circle cx="29" cy="17" r="3" fill="#fff" />
      <circle cx="14" cy="29" r="3" fill="#fff" />
    </svg>
  );
}

export function statusIcon(status: string) {
  if (status === 'COMPLETED') return CheckCircle2;
  if (status === 'RUNNING') return LoaderCircle;
  if (status === 'FAILED') return CircleAlert;
  if (status === 'RETRYING') return RefreshCw;
  if (status === 'CANCELLED') return Ban;
  return Clock3;
}

export function StatusPill({ status }: { status: TaskStatus | string }) {
  const Icon = statusIcon(status);
  return (
    <span className={`status-pill ${status.toLowerCase()}`}>
      <Icon size={13} className={status === 'RUNNING' ? 'spin' : ''} />
      {statusLabels[status as TaskStatus] ?? status}
    </span>
  );
}

export function PanelHeading({ title, subtitle, children }: { title: ReactNode; subtitle: ReactNode; children?: ReactNode }) {
  return (
    <div className="panel-heading">
      <div>
        <h2>{title}</h2>
        <p>{subtitle}</p>
      </div>
      {children}
    </div>
  );
}

export function MetricCard({ label, value, detail, icon, tone, share }: {
  label: string; value: number; detail: string; icon: ReactNode; tone: string; share: number;
}) {
  return (
    <div className={`metric-card ${tone}`}>
      <div className="metric-top"><span className="metric-icon">{icon}</span><span>{label}</span></div>
      <div className="metric-value">{value.toLocaleString()}</div>
      <div className="metric-detail">{detail}</div>
      <div className="metric-meter" aria-hidden="true"><i style={{ width: `${Math.min(100, share * 100)}%` }} /></div>
    </div>
  );
}

export function MetricSkeletons() {
  return (
    <section className="metric-grid" aria-label="Loading metrics">
      {[0, 1, 2, 3, 4].map(i => <div className="metric-skeleton" key={i} />)}
    </section>
  );
}

export function TaskTable({ tasks, onSelect, loading, filtered = false, compact = false }: {
  tasks: Task[]; onSelect: (task: Task) => void; loading: boolean; filtered?: boolean; compact?: boolean;
}) {
  if (loading && tasks.length === 0) {
    return <div className="table-empty"><LoaderCircle className="spin" size={22} /><span>Loading task data…</span></div>;
  }
  if (tasks.length === 0 && filtered) {
    return <div className="table-empty"><div className="empty-icon"><SearchX size={22} /></div><strong>No matching tasks</strong><span>Change the search text or status filter.</span></div>;
  }
  if (tasks.length === 0) {
    return <div className="table-empty"><div className="empty-icon"><ListTodo size={22} /></div><strong>No tasks yet</strong><span>Submit a sample workload to see it move through the queue.</span></div>;
  }

  const openOnKey = (event: KeyboardEvent, task: Task) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(task);
    }
  };

  return (
    <table className={`task-table ${compact ? 'compact' : ''}`}>
      <thead>
        <tr>
          <th>Task</th>
          <th>Status</th>
          <th className="col-attempts">Attempts</th>
          {!compact && <th className="col-duration">Duration</th>}
          <th className="col-created">Created</th>
          {!compact && <th className="col-updated">Updated</th>}
          <th className="col-open" aria-label="Open" />
        </tr>
      </thead>
      <tbody>
        {tasks.map(task => {
          const Icon = statusIcon(task.status);
          return (
            <tr key={task.id} className={task.status.toLowerCase()} tabIndex={0} onClick={() => onSelect(task)} onKeyDown={e => openOnKey(e, task)}>
              <td>
                <div className="task-id">
                  <span className="task-mark"><Icon size={16} className={task.status === 'RUNNING' ? 'spin' : ''} /></span>
                  <div><strong>{task.task_type}</strong><small>{shortId(task.id)}</small></div>
                </div>
              </td>
              <td><StatusPill status={task.status} /></td>
              <td className="col-attempts">
                <span className="attempt-dots" aria-label={`${task.attempts} of ${task.max_attempts} attempts`}>
                  {Array.from({ length: task.max_attempts }, (_, i) => <i key={i} className={i < task.attempts ? 'used' : ''} />)}
                  <span>{task.attempts}/{task.max_attempts}</span>
                </span>
              </td>
              {!compact && <td className="col-duration time-cell">{duration(task)}</td>}
              <td className="col-created time-cell">{ago(task.created_at)}</td>
              {!compact && <td className="col-updated time-cell">{ago(task.updated_at)}</td>}
              <td className="col-open"><ArrowUpRight size={17} /></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function NoWorkers() {
  return (
    <div className="table-empty">
      <div className="empty-icon"><Cpu size={22} /></div>
      <strong>No workers detected</strong>
      <span>Start the FLOWGRID worker service to register its heartbeat.</span>
    </div>
  );
}

function WorkerState({ status }: { status: Worker['status'] }) {
  return <span className={`worker-state ${status.toLowerCase()}`}><i />{status}</span>;
}

function WorkerOrb({ worker }: { worker: Worker }) {
  return (
    <span className={`worker-orb ${worker.status.toLowerCase()} ${worker.current_task_id ? 'busy' : ''}`}>
      <Cpu size={18} />
    </span>
  );
}

/** Compact rows for the overview. */
export function WorkerList({ workers }: { workers: Worker[] }) {
  if (!workers.length) return <NoWorkers />;
  return (
    <div className="worker-list">
      {workers.map(worker => (
        <div className="worker-row" key={worker.worker_id}>
          <WorkerOrb worker={worker} />
          <div className="worker-info">
            <strong>{worker.worker_id}</strong>
            <span>{worker.current_task_id ? `Executing ${shortId(worker.current_task_id)}` : `Heartbeat ${ago(worker.last_heartbeat_at)}`}</span>
          </div>
          <WorkerState status={worker.status} />
        </div>
      ))}
    </div>
  );
}

/** Detailed cards for the worker and health pages. Offline workers are listed compactly. */
export function WorkerGrid({ workers }: { workers: Worker[] }) {
  if (!workers.length) return <NoWorkers />;
  const active = workers.filter(w => w.status !== 'OFFLINE');
  const offline = workers.filter(w => w.status === 'OFFLINE');
  return (
    <>
      {active.length > 0 && (
        <div className="worker-grid">
          {active.map(worker => (
            <article className={`worker-card ${worker.status.toLowerCase()} ${worker.current_task_id ? 'busy' : ''}`} key={worker.worker_id}>
              <header>
                <WorkerOrb worker={worker} />
                <div className="worker-info">
                  <strong title={worker.worker_id}>{worker.worker_id}</strong>
                  <span>{worker.hostname}</span>
                </div>
                <WorkerState status={worker.status} />
              </header>
              <div className={`worker-activity ${worker.current_task_id ? 'busy' : ''}`}>
                {worker.current_task_id
                  ? <><span>Executing</span><code>{shortId(worker.current_task_id)}</code></>
                  : <span>{worker.status === 'ONLINE' ? 'Idle, waiting for work' : 'State unknown'}</span>}
                <i aria-hidden="true" />
              </div>
              <dl>
                <div><dt>Processed</dt><dd>{worker.processed_tasks}</dd></div>
                <div><dt>Heartbeat</dt><dd>{ago(worker.last_heartbeat_at)}</dd></div>
                <div><dt>Started</dt><dd>{ago(worker.started_at)}</dd></div>
              </dl>
            </article>
          ))}
        </div>
      )}
      {offline.length > 0 && (
        <div className="offline-workers">
          <h3>Offline · {offline.length}</h3>
          <ul>
            {offline.map(worker => (
              <li key={worker.worker_id}>
                <span className="worker-id">{worker.worker_id}</span>
                <span>{worker.processed_tasks} processed</span>
                <span>last seen {ago(worker.last_heartbeat_at)}</span>
                <WorkerState status={worker.status} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function HealthCard({ title, status, detail, healthy, icon, unmonitored = false }: {
  title: string; status: string; detail: string; healthy: boolean | null; icon: ReactNode; unmonitored?: boolean;
}) {
  const tone = healthy === true ? 'healthy' : healthy === false ? 'unhealthy' : 'unknown';
  return (
    <div className={`health-card ${tone} ${unmonitored ? 'unmonitored' : ''}`}>
      <span className="health-icon">{icon}</span>
      <span className="health-title">{title}</span>
      <strong>{status}</strong>
      <p>{detail}</p>
    </div>
  );
}

export function DetailItem({ label, value }: { label: string; value: string }) {
  return <div className="detail-item"><span>{label}</span><strong>{value}</strong></div>;
}
