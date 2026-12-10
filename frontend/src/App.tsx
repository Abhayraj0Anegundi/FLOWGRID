import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity, ArrowUpRight, AudioWaveform, Check, CheckCircle2,
  ChevronRight, CircleAlert, Clock3, Command, Cpu, FileJson2,
  Filter, Gauge, GitBranch, Layers3, ListTodo, LoaderCircle, Plus, RefreshCw,
  Search, Server, TerminalSquare, X, Zap,
} from 'lucide-react';
import { api, type Attempt, type HealthResponse, type ReadinessResult, type Stats, type Task, type TaskStatus, type Worker } from './api';
type Section = 'overview' | 'tasks' | 'workers' | 'health' | 'topology';
const statusLabels: Record<TaskStatus, string> = {
  PENDING: 'Queued', RUNNING: 'Running', RETRYING: 'Retrying', COMPLETED: 'Completed', FAILED: 'Failed', CANCELLED: 'Cancelled',
};
const initialStats: Stats = { total_tasks: 0, pending_tasks: 0, running_tasks: 0, retrying_tasks: 0, completed_tasks: 0, failed_tasks: 0, cancelled_tasks: 0, active_workers: 0 };
// Shorter than the 5-second poll, so a hung check is reported before the next one starts.
const HEALTH_TIMEOUT_MS = 4000;

// undefined means no check has finished yet; null means the last check failed.
function dependencyState(readiness: ReadinessResult | null | undefined, name: 'postgres' | 'redis') {
  if (readiness === undefined) return { status: 'Checking…', healthy: null };
  if (readiness?.[name] === 'ok') return { status: 'Healthy', healthy: true };
  if (readiness?.[name] === 'error') return { status: 'Unhealthy', healthy: false };
  return { status: 'Unknown', healthy: null };
}

function ago(value?: string | null) {
  if (!value) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(value).toLocaleDateString();
}
function duration(task: Task) {
  if (!task.started_at) return '—';
  const end = task.completed_at ? new Date(task.completed_at).getTime() : Date.now();
  const seconds = Math.max(0, Math.round((end - new Date(task.started_at).getTime()) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
function shortId(id: string) { return `${id.slice(0, 8)}…${id.slice(-4)}`; }

function StatusPill({ status }: { status: TaskStatus | string }) {
  const cls = status.toLowerCase();
  const Icon = status === 'COMPLETED' ? CheckCircle2 : status === 'RUNNING' ? LoaderCircle : status === 'FAILED' ? CircleAlert : status === 'RETRYING' ? RefreshCw : Clock3;
  return <span className={`status-pill ${cls}`}><Icon size={12} className={status === 'RUNNING' ? 'spin' : ''} />{statusLabels[status as TaskStatus] ?? status}</span>;
}

function App() {
  const [section, setSection] = useState<Section>('overview');
  const [stats, setStats] = useState<Stats>(initialStats);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [matchingTasks, setMatchingTasks] = useState(0);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [health, setHealth] = useState<HealthResponse | null | undefined>(undefined);
  const [readiness, setReadiness] = useState<ReadinessResult | null | undefined>(undefined);
  const [healthError, setHealthError] = useState('');
  const healthRequest = useRef<AbortController | null>(null);
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [showSubmit, setShowSubmit] = useState(false);
  const [taskType, setTaskType] = useState('demo.echo');
  const [payloadText, setPayloadText] = useState('{\n  "message": "Hello from FLOWGRID"\n}');
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [submitting, setSubmitting] = useState(false);
  const [selected, setSelected] = useState<Task | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionError, setActionError] = useState('');

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const [nextStats, nextTasks, nextWorkers] = await Promise.all([api.stats(), api.tasks(filter), api.workers()]);
      setStats(nextStats);
      setTasks(nextTasks.items);
      setMatchingTasks(nextTasks.total);
      setWorkers(nextWorkers);
      setConnected(true);
      setError('');
      setLastUpdated(new Date());
    } catch (err) {
      setConnected(false);
      setError(err instanceof Error ? err.message : 'Could not connect to the FLOWGRID API.');
    } finally {
      setLoading(false);
    }
  }, [filter]);

  const refreshHealth = useCallback(async () => {
    // Let a running check finish, so repeated clicks cannot keep postponing its timeout.
    if (healthRequest.current) return;
    const controller = new AbortController();
    healthRequest.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);

    const [healthResult, readinessResult] = await Promise.allSettled([
      api.health(controller.signal),
      api.readiness(controller.signal),
    ]);
    window.clearTimeout(timeout);

    // The effect cleanup dropped this check (the page has gone): discard its result.
    if (healthRequest.current !== controller) return;
    healthRequest.current = null;

    const failures: string[] = [];

    if (healthResult.status === 'fulfilled') {
      setHealth(healthResult.value);
    } else {
      setHealth(null);
      failures.push('API health check failed.');
    }

    if (readinessResult.status === 'fulfilled') {
      setReadiness(readinessResult.value);
    } else {
      setReadiness(null);
      failures.push('Dependency readiness check failed.');
    }

    setHealthError(failures.join(' '));
  }, []);

  useEffect(() => {
    void refreshHealth();

    const interval = setInterval(() => {
      void refreshHealth();
    }, 5000);

    return () => {
      clearInterval(interval);
      healthRequest.current?.abort();
      healthRequest.current = null;
    };
  }, [refreshHealth]);

  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(true), 5000); return () => window.clearInterval(timer); }, [refresh]);

  const selectedTaskId = selected?.id;
  useEffect(() => {
    if (!selectedTaskId) return;
    let active = true;
    const refreshDetails = async () => {
      try {
        const [nextTask, nextAttempts] = await Promise.all([
          api.task(selectedTaskId),
          api.attempts(selectedTaskId),
        ]);
        if (active) {
          setSelected(nextTask);
          setAttempts(nextAttempts);
          setActionError('');
        }
      } catch (err) {
        if (active) setActionError(err instanceof Error ? err.message : 'Could not refresh task details.');
      }
    };
    const timer = window.setInterval(() => void refreshDetails(), 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedTaskId]);

  // While the API is unreachable the last known statuses may be wrong, so show them as unknown.
  const sortedWorkers = useMemo(() => [...workers]
    .sort((a, b) => Number(b.status === 'ONLINE') - Number(a.status === 'ONLINE') || b.last_heartbeat_at.localeCompare(a.last_heartbeat_at))
    .map((worker): Worker => connected ? worker : { ...worker, status: 'UNKNOWN', current_task_id: null }),
  [workers, connected]);

  const hasData = lastUpdated !== null;

  const visibleTasks = useMemo(() => tasks.filter(task =>
    !search || task.task_type.toLowerCase().includes(search.toLowerCase()) || task.id.toLowerCase().includes(search.toLowerCase()),
  ), [tasks, search]);

  async function submitTask(event: FormEvent) {
    event.preventDefault();
    setActionError('');
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(payloadText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Payload must be a JSON object.');
      payload = parsed as Record<string, unknown>;
    } catch (err) { setActionError(err instanceof Error ? err.message : 'Invalid JSON payload.'); return; }
    setSubmitting(true);
    try {
      await api.createTask(taskType, payload, maxAttempts);
      setShowSubmit(false);
      setSection('tasks');
      await refresh(true);
    } catch (err) { setActionError(err instanceof Error ? err.message : 'Task submission failed.'); }
    finally { setSubmitting(false); }
  }

  async function openTask(task: Task) {
    setSelected(task); setAttempts([]); setDetailLoading(true); setActionError('');
    try { setAttempts(await api.attempts(task.id)); }
    catch (err) { setActionError(err instanceof Error ? err.message : 'Could not load task attempts.'); }
    finally { setDetailLoading(false); }
  }

  async function cancelSelected() {
    if (!selected) return;
    setActionError('');
    try {
      const updated = await api.cancelTask(selected.id);
      setSelected(updated);
      await refresh(true);
    } catch (err) { setActionError(err instanceof Error ? err.message : 'Cancellation failed.'); }
  }

 const pageTitle =
  section === 'overview' ? 'System overview' :
  section === 'tasks' ? 'Task explorer' :
  section === 'workers' ? 'Worker fleet' :
  section === 'health' ? 'Execution health' :
  'Queue topology';

const pageDescription =
  section === 'overview' ? 'A live view of your distributed execution plane.' :
  section === 'tasks' ? 'Inspect, filter and control submitted workloads.' :
  section === 'workers' ? 'Processes consuming work from the Redis stream.' :
  section === 'health' ? 'Live status of API services and infrastructure dependencies.' :
  'Visualize how tasks move through the FLOWGRID execution system.';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup"><div className="brand-mark"><AudioWaveform size={21} strokeWidth={2.2} /></div><div><strong>flowgrid</strong><span>CONTROL PLANE</span></div></div>
        <div className="workspace-switch"><div className="workspace-avatar">FG</div><div className="workspace-copy"><strong>Local workspace</strong><span>Development environment</span></div></div>
        <div className="nav-caption">WORKSPACE</div>
        <nav className="primary-nav">
          <button className={section === 'overview' ? 'active' : ''} onClick={() => setSection('overview')}><Gauge size={17} />Overview</button>
          <button className={section === 'tasks' ? 'active' : ''} onClick={() => setSection('tasks')}><ListTodo size={17} />Tasks <span className="nav-count">{hasData ? stats.total_tasks : '—'}</span></button>
          <button className={section === 'workers' ? 'active' : ''} onClick={() => setSection('workers')}><Server size={17} />Workers <span className="nav-count">{hasData ? stats.active_workers : '—'}</span></button>
        </nav>
       <div className="nav-caption section-caption">OBSERVABILITY</div>
<nav className="primary-nav">
  <button className={section === 'health' ? 'active' : ''} onClick={() => setSection('health')}>
    <Activity size={17} />Execution health
  </button>
  <button className={section === 'topology' ? 'active' : ''} onClick={() => setSection('topology')}>
    <GitBranch size={17} />Queue topology
  </button>
</nav>
        <div className="sidebar-bottom">
          <div className="sidebar-status"><span className={`pulse-dot ${connected ? 'online' : 'offline'}`} /><div><strong>{connected ? 'API connected' : 'API disconnected'}</strong><span>{connected ? 'Polling every 5 seconds' : 'Waiting for backend'}</span></div></div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar"><div className="breadcrumbs"><span>Workspace</span><ChevronRight size={14} /><strong>{pageTitle}</strong></div><div className="topbar-right"><span className="environment-tag"><span />DEVELOPMENT</span><button className="icon-button" aria-label="Refresh data" onClick={() => void refresh()}><RefreshCw size={16} /></button></div></header>
        <div className="content-wrap">
          <section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />DISTRIBUTED EXECUTION / 01</div><h1>{pageTitle}<span className="heading-period">.</span></h1><p>{pageDescription}</p></div><div className="heading-actions"><div className="updated-label"><span className={`pulse-dot ${connected ? 'online' : 'offline'}`} />{lastUpdated ? `Updated ${ago(lastUpdated.toISOString())}` : 'Awaiting data'}</div><button className="button-primary" onClick={() => setShowSubmit(true)}><Plus size={16} />New task</button></div></section>

          {error && <div className="connection-banner"><CircleAlert size={17} /><div><strong>Backend unavailable</strong><span>{error}. Start the Docker Compose stack or run the API locally to populate live data.</span></div><button onClick={() => void refresh()}><RefreshCw size={15} />Retry</button></div>}

          {(section === 'overview' || section === 'tasks') && hasData && <section className="metric-grid">
            <MetricCard label="Total tasks" value={stats.total_tasks} detail="All submitted workloads" icon={<Layers3 size={17} />} tone="blue" />
            <MetricCard label="In progress" value={stats.running_tasks} detail={`${stats.pending_tasks} queued · ${stats.retrying_tasks} retrying`} icon={<Zap size={17} />} tone="violet" />
            <MetricCard label="Completed" value={stats.completed_tasks} detail={stats.total_tasks ? `${Math.round(stats.completed_tasks / stats.total_tasks * 100)}% of all tasks` : 'No completed tasks yet'} icon={<CheckCircle2 size={17} />} tone="green" />
            <MetricCard label="Failed" value={stats.failed_tasks} detail={`${stats.cancelled_tasks} cancelled`} icon={<CircleAlert size={17} />} tone="red" />
            <MetricCard label="Active workers" value={stats.active_workers} detail="Heartbeat-confirmed workers" icon={<Cpu size={17} />} tone="cyan" />
          </section>}

          {section === 'overview' && <div className="overview-grid">
            <section className="panel task-panel"><div className="panel-heading"><div><div className="panel-kicker">LIVE FEED</div><h2>Recent tasks</h2><p>Latest workload activity across the queue.</p></div><button className="text-button" onClick={() => setSection('tasks')}>View all <ArrowUpRight size={14} /></button></div><TaskTable tasks={tasks.slice(0, 7)} onSelect={openTask} loading={loading} /></section>
            <section className="panel workers-panel"><div className="panel-heading"><div><div className="panel-kicker">FLEET STATUS</div><h2>Worker processes</h2><p>Heartbeat-based availability.</p></div><button className="icon-button small" onClick={() => void refresh(true)}><RefreshCw size={14} /></button></div><WorkerList workers={sortedWorkers.slice(0, 5)} /><div className="panel-footer"><span>{workers.length} registered workers</span><button className="text-button" onClick={() => setSection('workers')}>View fleet <ArrowUpRight size={14} /></button></div></section>
            <section className="panel queue-panel"><div className="panel-heading"><div><div className="panel-kicker">WORKLOAD BREAKDOWN</div><h2>Task distribution</h2><p>Current state of persisted tasks.</p></div><span className="live-tag">LIVE COUNTS</span></div><Distribution stats={stats} /></section>
            <section className="panel quick-panel"><div className="panel-heading"><div><div className="panel-kicker">QUICK START</div><h2>Run a sample workload</h2><p>Submit a deterministic demo task to the queue.</p></div><div className="quick-icon"><TerminalSquare size={18} /></div></div><div className="sample-grid"><button onClick={() => { setTaskType('demo.echo'); setPayloadText('{\n  "message": "Hello from FLOWGRID"\n}'); setShowSubmit(true); }}><span className="sample-code">01</span><strong>Echo payload</strong><small>Return the input as output</small><ChevronRight size={15} /></button><button onClick={() => { setTaskType('demo.add'); setPayloadText('{\n  "a": 24,\n  "b": 18\n}'); setShowSubmit(true); }}><span className="sample-code">02</span><strong>Run calculation</strong><small>Execute a validated task</small><ChevronRight size={15} /></button><button onClick={() => { setTaskType('demo.fail_once'); setPayloadText('{}'); setMaxAttempts(3); setShowSubmit(true); }}><span className="sample-code">03</span><strong>Test retry flow</strong><small>Fail once, then succeed</small><ChevronRight size={15} /></button></div></section>
          </div>}

          {section === 'tasks' && <section className="panel full-panel"><div className="panel-heading"><div><div className="panel-kicker">WORKLOAD REGISTRY</div><h2>{filter ? 'Filtered tasks' : 'All tasks'} <span className="heading-count">{matchingTasks}</span></h2><p>{matchingTasks > tasks.length ? `Showing the ${tasks.length} most recent. Search covers only these.` : 'Search task identifiers and filter by execution state.'}</p></div><div className="table-tools"><label className="search-box"><Search size={15} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search task or type..." /></label><label className="filter-box"><Filter size={14} /><select value={filter} onChange={e => setFilter(e.target.value)}><option value="">All statuses</option><option value="PENDING">Queued</option><option value="RUNNING">Running</option><option value="RETRYING">Retrying</option><option value="COMPLETED">Completed</option><option value="FAILED">Failed</option><option value="CANCELLED">Cancelled</option></select></label></div></div><TaskTable tasks={visibleTasks} onSelect={openTask} loading={loading} filtered={Boolean(filter || search)} /></section>}

          {section === 'workers' && <section className="panel full-panel"><div className="panel-heading"><div><div className="panel-kicker">EXECUTION FLEET</div><h2>Worker processes <span className="heading-count">{workers.length}</span></h2><p>Workers are considered online only while their heartbeat is fresh.</p></div><button className="button-secondary" onClick={() => void refresh()}><RefreshCw size={15} />Refresh fleet</button></div><WorkerList workers={sortedWorkers} expanded /></section>}

          {section === 'health' && (
  <section className="panel full-panel">
    <div className="panel-heading">
      <div>
        <div className="panel-kicker">SYSTEM OBSERVABILITY</div>
        <h2>Execution health</h2>
        <p>Live health checks for FLOWGRID services and infrastructure.</p>
      </div>
      <button className="button-secondary" onClick={() => void refreshHealth()}>
        <RefreshCw size={15} />Refresh health
      </button>
    </div>

    {healthError && <div className="error-banner">{healthError}</div>}

    <div className="health-grid">
      <HealthCard
        title="API service"
        status={health === undefined ? 'Checking…' : health === null ? 'Unknown' : health.status === 'ok' ? 'Healthy' : 'Unhealthy'}
        detail={health ? `${health.app} · ${health.environment}` : health === undefined ? 'Waiting for the health endpoint' : 'Health endpoint not responding'}
        healthy={health ? health.status === 'ok' : null}
      />
      <HealthCard
        title="PostgreSQL"
        detail="Database readiness check"
        {...dependencyState(readiness, 'postgres')}
      />
      <HealthCard
        title="Redis"
        detail="Redis connectivity check"
        {...dependencyState(readiness, 'redis')}
      />
      <HealthCard
        title="Dispatcher"
        status="Not monitored"
        detail="No dispatcher heartbeat or health endpoint is currently configured."
        healthy={null}
      />
    </div>

    <div className="panel-heading health-subheading">
      <div>
        <div className="panel-kicker">WORKER HEARTBEATS</div>
        <h2>Worker fleet</h2>
        <p>Worker availability based on the latest recorded heartbeat.</p>
      </div>
    </div>
    <WorkerList workers={sortedWorkers} expanded />
  </section>
)}
{section === 'topology' && (
  <section className="panel full-panel">
    <div className="panel-heading">
      <div>
        <div className="panel-kicker">SYSTEM ARCHITECTURE</div>
        <h2>Queue topology</h2>
        <p>How a submitted workload travels through FLOWGRID.</p>
      </div>
    </div>

    <div className="topology-flow">
      <div className="topology-node">
        <span>01</span>
        <strong>Frontend</strong>
        <small>React control plane</small>
      </div>
      <div className="topology-connector">↓</div>
      <div className="topology-node">
        <span>02</span>
        <strong>FastAPI</strong>
        <small>Task submission API</small>
      </div>
      <div className="topology-connector">↓</div>
      <div className="topology-node">
        <span>03</span>
        <strong>PostgreSQL</strong>
        <small>Persistent tasks and transactional outbox</small>
      </div>
      <div className="topology-connector">↓</div>
      <div className="topology-node">
        <span>04</span>
        <strong>Dispatcher</strong>
        <small>Publishes committed outbox events</small>
        <em>Live health not monitored</em>
      </div>
      <div className="topology-connector">↓</div>
      <div className="topology-node">
        <span>05</span>
        <strong>Redis Streams</strong>
        <small>Distributed task queue</small>
      </div>
      <div className="topology-connector">↓</div>
      <div className="topology-node">
        <span>06</span>
        <strong>Workers</strong>
        <small>Consume and execute tasks</small>
      </div>
    </div>

    <div className="topology-note">
      <strong>Monitoring boundary</strong>
      <p>API, PostgreSQL and Redis have live readiness checks. Workers expose heartbeat status. Dispatcher health is not currently instrumented, so its live state is not inferred from Redis availability.</p>
    </div>
  </section>
)}
<footer className="page-footer"><span><Command size={13} /> FLOWGRID <b>·</b> DISTRIBUTED TASK CONTROL PLANE</span><span>Metrics reflect persisted API data <b>·</b> Auto-refresh 5s</span></footer>
        </div>
      </main>

      {showSubmit && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setShowSubmit(false); }}><form className="modal submit-modal" onSubmit={submitTask}><div className="modal-head"><div><div className="panel-kicker">NEW WORKLOAD</div><h2>Submit a task</h2><p>Create a persisted task and enqueue it for a worker.</p></div><button type="button" className="icon-button" onClick={() => setShowSubmit(false)}><X size={17} /></button></div><label className="form-label">TASK TYPE<select value={taskType} onChange={e => setTaskType(e.target.value)}><option value="demo.echo">demo.echo — Echo payload</option><option value="demo.add">demo.add — Add numbers</option><option value="demo.delay">demo.delay — Delay execution</option><option value="demo.fail_once">demo.fail_once — Retry demonstration</option><option value="demo.fail">demo.fail — Controlled failure</option></select></label><label className="form-label">JSON PAYLOAD<textarea rows={7} spellCheck={false} value={payloadText} onChange={e => setPayloadText(e.target.value)} /></label><label className="form-label">MAXIMUM ATTEMPTS <div className="attempt-control"><input type="range" min="1" max="5" value={maxAttempts} onChange={e => setMaxAttempts(Number(e.target.value))} /><strong>{maxAttempts}</strong></div></label>{actionError && <div className="form-error"><CircleAlert size={15} />{actionError}</div>}<div className="modal-actions"><button type="button" className="button-secondary" onClick={() => setShowSubmit(false)}>Cancel</button><button className="button-primary" disabled={submitting}>{submitting ? <LoaderCircle className="spin" size={15} /> : <Zap size={15} />}{submitting ? 'Submitting...' : 'Submit task'}</button></div></form></div>}

      {selected && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSelected(null); }}><section className="modal detail-modal"><div className="modal-head"><div><div className="panel-kicker">TASK INSPECTOR</div><h2>{selected.task_type}</h2><p className="mono muted">{selected.id}</p></div><button type="button" className="icon-button" onClick={() => setSelected(null)}><X size={17} /></button></div><div className="detail-status"><StatusPill status={selected.status} /><span className="mono muted">{shortId(selected.id)}</span><span className="detail-attempts">{selected.attempts}/{selected.max_attempts} attempts</span></div>{actionError && <div className="form-error"><CircleAlert size={15} />{actionError}</div>}<div className="detail-grid"><DetailItem label="CREATED" value={new Date(selected.created_at).toLocaleString()} /><DetailItem label="STARTED" value={selected.started_at ? new Date(selected.started_at).toLocaleString() : 'Not started'} /><DetailItem label="DURATION" value={duration(selected)} /><DetailItem label="COMPLETED" value={selected.completed_at ? new Date(selected.completed_at).toLocaleString() : '—'} /></div><div className="json-block"><div className="json-title"><FileJson2 size={14} /> INPUT PAYLOAD</div><pre>{JSON.stringify(selected.payload, null, 2)}</pre></div>{selected.result && <div className="json-block result-block"><div className="json-title"><Check size={14} /> RESULT</div><pre>{JSON.stringify(selected.result, null, 2)}</pre></div>}{selected.error_message && <div className="error-block"><div className="json-title"><CircleAlert size={14} /> LAST ERROR</div><p>{selected.error_message}</p></div>}<div className="attempt-section"><div className="attempt-heading"><strong>Execution attempts</strong><span>{detailLoading ? 'Loading...' : `${attempts.length} recorded`}</span></div>{attempts.length ? attempts.map(a => <div className="attempt-row" key={a.id}><span className="attempt-number">#{a.attempt_number}</span><span className="attempt-worker">{a.worker_id}</span><StatusPill status={a.status} /><span className="attempt-time">{ago(a.started_at)}</span>{a.error_message && <p className="attempt-error">{a.error_message}</p>}</div>) : <div className="attempt-empty">{detailLoading ? 'Loading execution history...' : 'No execution attempts recorded yet.'}</div>}</div><div className="modal-actions"><button className="button-secondary" onClick={() => setSelected(null)}>Close</button>{['PENDING', 'RETRYING', 'RUNNING'].includes(selected.status) && <button className="button-danger" onClick={() => void cancelSelected()}><X size={14} />Request cancellation</button>}</div></section></div>}
    </div>
  );
}

function MetricCard({ label, value, detail, icon, tone }: { label: string; value: number; detail: string; icon: ReactNode; tone: string }) {
  return <div className={`metric-card ${tone}`}><div className="metric-top"><span>{label}</span><div className="metric-icon">{icon}</div></div><div className="metric-value">{value.toLocaleString()}</div><div className="metric-detail">{detail}</div><div className="metric-accent" /></div>;
}
function HealthCard({ title, status, detail, healthy }: {
  title: string;
  status: string;
  detail: string;
  healthy: boolean | null;
}) {
  const tone = healthy === true ? 'healthy' : healthy === false ? 'unhealthy' : 'unknown';

  return (
    <div className={`health-card ${tone}`}>
      <div className="health-card-top">
        <span>{title}</span>
        <span className="health-indicator" />
      </div>
      <strong>{status}</strong>
      <p>{detail}</p>
    </div>
  );
}

function TaskTable({ tasks, onSelect, loading, filtered = false }: { tasks: Task[]; onSelect: (task: Task) => void; loading: boolean; filtered?: boolean }) {
  if (loading && tasks.length === 0) return <div className="table-empty"><LoaderCircle className="spin" size={19} />Loading task data…</div>;
  if (tasks.length === 0 && filtered) return <div className="table-empty"><strong>No matching tasks</strong><span>Change the search text or status filter.</span></div>;
  if (tasks.length === 0) return <div className="table-empty"><div className="empty-icon"><ListTodo size={20} /></div><strong>No tasks yet</strong><span>Submit a sample workload to see it move through the queue.</span></div>;
  return <div className="table-scroll"><table className="task-table"><thead><tr><th>TASK</th><th>TYPE</th><th>STATUS</th><th>ATTEMPTS</th><th>CREATED</th><th /></tr></thead><tbody>{tasks.map(task => <tr key={task.id} onClick={() => onSelect(task)}><td><div className="task-id"><span className="task-type-icon"><TerminalSquare size={14} /></span><div><strong>{shortId(task.id)}</strong><small>{task.task_type}</small></div></div></td><td><span className="type-code">{task.task_type}</span></td><td><StatusPill status={task.status} /></td><td><span className="attempt-count">{task.attempts}<span> / {task.max_attempts}</span></span></td><td className="time-cell">{ago(task.created_at)}</td><td><ChevronRight size={15} className="row-arrow" /></td></tr>)}</tbody></table></div>;
}

function WorkerList({ workers, expanded = false }: { workers: Worker[]; expanded?: boolean }) {
  if (!workers.length) return <div className="worker-empty"><div className="worker-empty-icon"><Cpu size={20} /></div><strong>No workers detected</strong><span>Start the FLOWGRID worker service to register its heartbeat.</span></div>;
  return <div className="worker-list">{workers.map(worker => <div className={`worker-row ${expanded ? 'expanded' : ''}`} key={worker.worker_id}><div className={`worker-avatar ${worker.status.toLowerCase()}`}><Cpu size={16} /></div><div className="worker-info"><strong>{worker.worker_id}</strong><span>{worker.hostname}{expanded ? ` · ${worker.processed_tasks} processed` : ''}</span></div><div className="worker-current">{worker.current_task_id ? <><span>EXECUTING</span><code>{shortId(worker.current_task_id)}</code></> : <span className="idle-label">{worker.status === 'ONLINE' ? 'IDLE' : '—'}</span>}</div><div className={`worker-state ${worker.status.toLowerCase()}`}><i />{worker.status}</div><span className="worker-heartbeat">{ago(worker.last_heartbeat_at)}</span></div>)}</div>;
}

function Distribution({ stats }: { stats: Stats }) {
  const rows = [
    { label: 'Completed', value: stats.completed_tasks, color: 'green' },
    { label: 'Queued', value: stats.pending_tasks, color: 'blue' },
    { label: 'Running', value: stats.running_tasks, color: 'violet' },
    { label: 'Retrying', value: stats.retrying_tasks, color: 'amber' },
    { label: 'Failed', value: stats.failed_tasks, color: 'red' },
    { label: 'Cancelled', value: stats.cancelled_tasks, color: 'grey' },
  ];
  const total = Math.max(1, stats.total_tasks);
  return <div className="distribution"><div className="distribution-total"><strong>{stats.total_tasks}</strong><span>tasks currently recorded</span></div><div className="distribution-bar">{rows.map(row => <i key={row.label} className={row.color} style={{ width: `${row.value / total * 100}%` }} />)}</div><div className="distribution-legend">{rows.map(row => <div key={row.label}><span className={`legend-dot ${row.color}`} />{row.label}<strong>{row.value}</strong></div>)}</div></div>;
}

function DetailItem({ label, value }: { label: string; value: string }) { return <div className="detail-item"><span>{label}</span><strong>{value}</strong></div>; }

export default App;
