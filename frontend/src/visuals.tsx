/* Data visualisations. Everything drawn here comes from API values. */
import type { Stats, Task, Worker } from './api';
import { durationSeconds, shortId, statusLabels } from './components';

const segments: { key: keyof Stats; label: string; tone: string }[] = [
  { key: 'completed_tasks', label: 'Completed', tone: 'completed' },
  { key: 'running_tasks', label: 'Running', tone: 'running' },
  { key: 'pending_tasks', label: 'Queued', tone: 'pending' },
  { key: 'retrying_tasks', label: 'Retrying', tone: 'retrying' },
  { key: 'failed_tasks', label: 'Failed', tone: 'failed' },
  { key: 'cancelled_tasks', label: 'Cancelled', tone: 'cancelled' },
];

const SIZE = 440;
const MID = SIZE / 2;
const RING = 104;
const ORBIT = 172;
const MAX_NODES = 8;

/** Status ring with one orbiting node per online worker. */
export function ExecutionCore({ stats, workers, ready, onWorkers }: {
  stats: Stats; workers: Worker[]; ready: boolean; onWorkers: () => void;
}) {
  const online = workers.filter(w => w.status === 'ONLINE');
  // Fixed order, so a node keeps its place while the data refreshes.
  const nodes = [...online].sort((a, b) => a.worker_id.localeCompare(b.worker_id)).slice(0, MAX_NODES);
  const finished = stats.completed_tasks + stats.failed_tasks;
  const success = finished ? Math.round(stats.completed_tasks / finished * 100) : null;
  const circumference = 2 * Math.PI * RING;
  const present = segments.filter(s => stats[s.key] > 0);
  const gap = present.length > 1 ? 5 : 0;
  let offset = 0;

  return (
    <div className="core">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={`${online.length} workers online. ${present.map(s => `${s.label} ${stats[s.key]}`).join(', ')}`}>
        <defs>
          <radialGradient id="core-glow">
            <stop offset="0%" stopColor="#7c6cff" stopOpacity=".42" />
            <stop offset="65%" stopColor="#4f7dff" stopOpacity=".1" />
            <stop offset="100%" stopColor="#4f7dff" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx={MID} cy={MID} r="150" fill="url(#core-glow)" />
        <circle cx={MID} cy={MID} r={ORBIT} className="core-orbit" />
        <circle cx={MID} cy={MID} r={RING + 28} className="core-halo" />
        <circle cx={MID} cy={MID} r={RING} className="core-track" />
        {ready && present.map(segment => {
          const length = stats[segment.key] / Math.max(1, stats.total_tasks) * circumference;
          const arc = (
            <circle
              key={segment.key}
              cx={MID}
              cy={MID}
              r={RING}
              className={`core-arc ${segment.tone}`}
              strokeDasharray={`${Math.max(1.5, length - gap)} ${circumference}`}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${MID} ${MID})`}
            />
          );
          offset += length;
          return arc;
        })}
        {nodes.map((worker, index) => {
          const angle = (index / nodes.length) * 2 * Math.PI - Math.PI / 2;
          const x = MID + ORBIT * Math.cos(angle);
          const y = MID + ORBIT * Math.sin(angle);
          const busy = Boolean(worker.current_task_id);
          return (
            <g key={worker.worker_id} className={`core-node ${busy ? 'busy' : 'idle'}`}>
              {busy && <line x1={x} y1={y} x2={MID + (RING + 9) * Math.cos(angle)} y2={MID + (RING + 9) * Math.sin(angle)} className="core-beam" />}
              {busy && <circle cx={x} cy={y} r="21" className="core-pulse" />}
              <circle cx={x} cy={y} r="19" className="core-node-body" />
              <text x={x} y={y + 4}>W{index + 1}</text>
              <title>{`${worker.worker_id}: ${busy ? `executing ${shortId(worker.current_task_id!)}` : 'idle'}`}</title>
            </g>
          );
        })}
        <text x={MID} y={MID - 4} className="core-value">{ready && success !== null ? `${success}%` : '—'}</text>
        <text x={MID} y={MID + 24} className="core-caption">success rate</text>
        <text x={MID} y={MID + 43} className="core-sub">{ready ? `${finished} finished tasks` : 'awaiting data'}</text>
      </svg>
      <button className="core-footer" onClick={onWorkers}>
        <span><i className="key idle" />{online.length - online.filter(w => w.current_task_id).length} idle</span>
        <span><i className="key busy" />{online.filter(w => w.current_task_id).length} executing</span>
        {online.length > MAX_NODES && <span>+{online.length - MAX_NODES} more</span>}
        <span className="core-link">View workers</span>
      </button>
    </div>
  );
}

/** Legend for the status ring. */
export function StatusLegend({ stats }: { stats: Stats }) {
  return (
    <ul className="legend">
      {segments.map(s => <li key={s.key} className={s.tone}><i />{s.label}<strong>{stats[s.key]}</strong></li>)}
    </ul>
  );
}

/** One bar per recent task, oldest on the left. Height is execution time, colour is outcome. */
export function HistoryStrip({ tasks, onSelect }: { tasks: Task[]; onSelect: (task: Task) => void }) {
  const ordered = [...tasks].reverse();
  const longest = Math.max(1, ...ordered.map(durationSeconds));
  if (!ordered.length) return <div className="history-empty">Run history appears here after the first task.</div>;
  return (
    <div className="history">
      <div className="history-bars">
        {ordered.map(task => {
          const seconds = durationSeconds(task);
          // Square root keeps instant tasks visible next to long ones.
          const height = 14 + Math.sqrt(seconds / longest) * 86;
          const label = `${task.task_type} · ${statusLabels[task.status]} · ${task.started_at ? `${seconds}s` : 'not started'}`;
          return (
            <button key={task.id} className={`history-bar ${task.status.toLowerCase()}`} aria-label={label} onClick={() => onSelect(task)}>
              <i style={{ height: `${height}%` }} />
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      <div className="history-axis"><span>Older</span><span>Bar height: run time (longest {longest}s)</span><span>Newest</span></div>
    </div>
  );
}
