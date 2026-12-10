import type { KeyboardEvent, ReactNode } from 'react';
import { Ban, CheckCircle2, ChevronRight, CircleAlert, Clock3, Cpu, ListTodo, LoaderCircle, RefreshCw, SearchX } from 'lucide-react';
import type { Stats, Task, TaskStatus, Worker } from './api';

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

export function duration(task: Task) {
  if (!task.started_at) return '—';
  const end = task.completed_at ? new Date(task.completed_at).getTime() : Date.now();
  const seconds = Math.max(0, Math.round((end - new Date(task.started_at).getTime()) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function shortId(id: string) { return `${id.slice(0, 8)}…${id.slice(-4)}`; }

/** Three lanes merging into one node: many tasks, one flow. */
export function Logo() {
  return (
    <svg className="logo" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="9" className="logo-bg" />
      <path d="M8 9h5c5 0 4 7 9 7M8 16h14M8 23h5c5 0 4-7 9-7" className="logo-lines" />
      <circle cx="23" cy="16" r="3" className="logo-node" />
    </svg>
  );
}

function statusIcon(status: string) {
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
      <Icon size={12} className={status === 'RUNNING' ? 'spin' : ''} />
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
      <div className="metric-top"><span>{label}</span><span className="metric-icon">{icon}</span></div>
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

export function Distribution({ stats }: { stats: Stats }) {
  const rows = [
    { label: 'Completed', value: stats.completed_tasks, tone: 'completed' },
    { label: 'Queued', value: stats.pending_tasks, tone: 'pending' },
    { label: 'Running', value: stats.running_tasks, tone: 'running' },
    { label: 'Retrying', value: stats.retrying_tasks, tone: 'retrying' },
    { label: 'Failed', value: stats.failed_tasks, tone: 'failed' },
    { label: 'Cancelled', value: stats.cancelled_tasks, tone: 'cancelled' },
  ];
  const total = Math.max(1, stats.total_tasks);
  return (
    <div className="distribution">
      <div className="distribution-bar" role="img" aria-label={rows.map(r => `${r.label} ${r.value}`).join(', ')}>
        {rows.filter(r => r.value > 0).map(r => <i key={r.label} className={r.tone} style={{ width: `${r.value / total * 100}%` }} />)}
      </div>
      <div className="distribution-legend">
        {rows.map(r => <div key={r.label}><span className={`legend-dot ${r.tone}`} />{r.label}<strong>{r.value}</strong></div>)}
      </div>
    </div>
  );
}

export function TaskTable({ tasks, onSelect, loading, filtered = false, compact = false }: {
  tasks: Task[]; onSelect: (task: Task) => void; loading: boolean; filtered?: boolean; compact?: boolean;
}) {
  if (loading && tasks.length === 0) {
    return <div className="table-empty"><LoaderCircle className="spin" size={20} /><span>Loading task data…</span></div>;
  }
  if (tasks.length === 0 && filtered) {
    return <div className="table-empty"><div className="empty-icon"><SearchX size={20} /></div><strong>No matching tasks</strong><span>Change the search text or status filter.</span></div>;
  }
  if (tasks.length === 0) {
    return <div className="table-empty"><div className="empty-icon"><ListTodo size={20} /></div><strong>No tasks yet</strong><span>Submit a sample workload to see it move through the queue.</span></div>;
  }

  const openOnKey = (event: KeyboardEvent, task: Task) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(task);
    }
  };

  return (
    <div className="table-scroll">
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
              <tr key={task.id} tabIndex={0} onClick={() => onSelect(task)} onKeyDown={e => openOnKey(e, task)}>
                <td>
                  <div className="task-id">
                    <span className={`task-mark ${task.status.toLowerCase()}`}><Icon size={14} className={task.status === 'RUNNING' ? 'spin' : ''} /></span>
                    <div><strong>{task.task_type}</strong><small>{shortId(task.id)}</small></div>
                  </div>
                </td>
                <td><StatusPill status={task.status} /></td>
                <td className="col-attempts">
                  <span className="attempt-count">{task.attempts}<span> / {task.max_attempts}</span></span>
                </td>
                {!compact && <td className="col-duration time-cell">{duration(task)}</td>}
                <td className="col-created time-cell">{ago(task.created_at)}</td>
                {!compact && <td className="col-updated time-cell">{ago(task.updated_at)}</td>}
                <td className="col-open"><ChevronRight size={16} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NoWorkers() {
  return (
    <div className="table-empty">
      <div className="empty-icon"><Cpu size={20} /></div>
      <strong>No workers detected</strong>
      <span>Start the FLOWGRID worker service to register its heartbeat.</span>
    </div>
  );
}

function WorkerState({ status }: { status: Worker['status'] }) {
  return <span className={`worker-state ${status.toLowerCase()}`}><i />{status}</span>;
}

/** Compact rows for the overview. */
export function WorkerList({ workers }: { workers: Worker[] }) {
  if (!workers.length) return <NoWorkers />;
  return (
    <div className="worker-list">
      {workers.map(worker => (
        <div className="worker-row" key={worker.worker_id}>
          <span className={`worker-avatar ${worker.status.toLowerCase()}`}><Cpu size={15} /></span>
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

/** Detailed cards for the worker and health pages. */
export function WorkerGrid({ workers }: { workers: Worker[] }) {
  if (!workers.length) return <NoWorkers />;
  return (
    <div className="worker-grid">
      {workers.map(worker => (
        <article className={`worker-card ${worker.status.toLowerCase()}`} key={worker.worker_id}>
          <header>
            <span className={`worker-avatar ${worker.status.toLowerCase()}`}><Cpu size={17} /></span>
            <div className="worker-info">
              <strong title={worker.worker_id}>{worker.worker_id}</strong>
              <span>{worker.hostname}</span>
            </div>
            <WorkerState status={worker.status} />
          </header>
          <div className={`worker-activity ${worker.current_task_id ? 'busy' : ''}`}>
            {worker.current_task_id
              ? <><LoaderCircle size={13} className="spin" /><span>Executing</span><code>{shortId(worker.current_task_id)}</code></>
              : <span>{worker.status === 'ONLINE' ? 'Idle, waiting for work' : worker.status === 'OFFLINE' ? 'Not running' : 'State unknown'}</span>}
          </div>
          <dl>
            <div><dt>Processed</dt><dd>{worker.processed_tasks}</dd></div>
            <div><dt>Last heartbeat</dt><dd>{ago(worker.last_heartbeat_at)}</dd></div>
            <div><dt>Started</dt><dd>{ago(worker.started_at)}</dd></div>
          </dl>
        </article>
      ))}
    </div>
  );
}

export function HealthCard({ title, status, detail, healthy, icon, unmonitored = false }: {
  title: string; status: string; detail: string; healthy: boolean | null; icon: ReactNode; unmonitored?: boolean;
}) {
  const tone = healthy === true ? 'healthy' : healthy === false ? 'unhealthy' : 'unknown';
  return (
    <div className={`health-card ${tone} ${unmonitored ? 'unmonitored' : ''}`}>
      <div className="health-card-top">
        <span className="health-icon">{icon}</span>
        <span className="health-title">{title}</span>
        <span className="health-indicator" />
      </div>
      <strong>{status}</strong>
      <p>{detail}</p>
    </div>
  );
}

export function DetailItem({ label, value }: { label: string; value: string }) {
  return <div className="detail-item"><span>{label}</span><strong>{value}</strong></div>;
}
