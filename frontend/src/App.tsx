import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity, ArrowRight, Check, CheckCircle2, ChevronRight, CircleAlert, Clock3, Cpu, Database,
  FileJson2, Filter, GitBranch, Globe, LayoutDashboard, Layers3, ListTodo, LoaderCircle, Plus,
  Radio, RefreshCw, Search, Send, Server, X, Zap,
} from 'lucide-react';
import { api, type Attempt, type HealthResponse, type ReadinessResult, type Stats, type Task, type Worker } from './api';
import {
  DetailItem, Distribution, HealthCard, Logo, MetricCard, MetricSkeletons, PanelHeading, StatusPill,
  TaskTable, WorkerGrid, WorkerList, ago, duration, shortId,
} from './components';

type Section = 'overview' | 'tasks' | 'workers' | 'health' | 'topology';

const initialStats: Stats = { total_tasks: 0, pending_tasks: 0, running_tasks: 0, retrying_tasks: 0, completed_tasks: 0, failed_tasks: 0, cancelled_tasks: 0, active_workers: 0 };
// Shorter than the 5-second poll, so a hung check is reported before the next one starts.
const HEALTH_TIMEOUT_MS = 4000;

const pages: Record<Section, { title: string; description: string }> = {
  overview: { title: 'Overview', description: 'Live view of tasks and workers' },
  tasks: { title: 'Tasks', description: 'Inspect, filter and control submitted work' },
  workers: { title: 'Workers', description: 'Processes consuming the Redis stream' },
  health: { title: 'Execution health', description: 'API and infrastructure dependency checks' },
  topology: { title: 'Queue topology', description: 'How a task moves through FLOWGRID' },
};

const taskTypes = [
  { id: 'demo.echo', summary: 'Returns your payload', example: '{\n  "message": "Hello from FLOWGRID"\n}' },
  { id: 'demo.add', summary: 'Adds numbers a and b', example: '{\n  "a": 24,\n  "b": 18\n}' },
  { id: 'demo.delay', summary: 'Waits up to 10 seconds', example: '{\n  "seconds": 8\n}' },
  { id: 'demo.fail_once', summary: 'Fails once, then succeeds', example: '{}' },
  { id: 'demo.fail', summary: 'Always fails', example: '{}' },
];

const topology = [
  { name: 'Dashboard', role: 'Submits tasks over HTTP', icon: Globe, watch: '' },
  { name: 'FastAPI', role: 'Validates and saves the task', icon: Server, watch: 'Health check' },
  { name: 'PostgreSQL', role: 'Stores the task and its outbox record in one transaction', icon: Database, watch: 'Readiness check' },
  { name: 'Dispatcher', role: 'Publishes committed outbox records', icon: Send, watch: 'Not monitored' },
  { name: 'Redis Streams', role: 'Delivers task IDs to the consumer group', icon: Radio, watch: 'Readiness check' },
  { name: 'Workers', role: 'Claim, execute and record each task', icon: Cpu, watch: 'Heartbeats' },
];

// undefined means no check has finished yet; null means the last check failed.
function dependencyState(readiness: ReadinessResult | null | undefined, name: 'postgres' | 'redis') {
  if (readiness === undefined) return { status: 'Checking…', healthy: null };
  if (readiness?.[name] === 'ok') return { status: 'Healthy', healthy: true };
  if (readiness?.[name] === 'error') return { status: 'Unhealthy', healthy: false };
  return { status: 'Unknown', healthy: null };
}

function payloadProblem(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'Payload must be a JSON object.';
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid JSON payload.';
  }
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

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setShowSubmit(false);
      setSelected(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, []);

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
    const problem = payloadProblem(payloadText);
    if (problem) { setActionError(problem); return; }
    const payload = JSON.parse(payloadText) as Record<string, unknown>;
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

  function openSubmit(type?: string) {
    const preset = taskTypes.find(t => t.id === type);
    if (preset) {
      setTaskType(preset.id);
      setPayloadText(preset.example);
      setMaxAttempts(3);
    }
    setActionError('');
    setShowSubmit(true);
  }

  const share = (value: number) => stats.total_tasks ? value / stats.total_tasks : 0;
  const onlineWorkers = sortedWorkers.filter(w => w.status === 'ONLINE').length;
  const busyWorkers = sortedWorkers.filter(w => w.status === 'ONLINE' && w.current_task_id).length;
  const processedTotal = workers.reduce((sum, w) => sum + w.processed_tasks, 0);
  const chosenType = taskTypes.find(t => t.id === taskType) ?? taskTypes[0];
  const liveProblem = payloadProblem(payloadText);

  const apiState = {
    status: health === undefined ? 'Checking…' : health === null ? 'Unknown' : health.status === 'ok' ? 'Healthy' : 'Unhealthy',
    healthy: health ? health.status === 'ok' : null,
  };
  const monitored = [apiState, dependencyState(readiness, 'postgres'), dependencyState(readiness, 'redis')];
  const healthyCount = monitored.filter(m => m.healthy === true).length;
  const anyUnhealthy = monitored.some(m => m.healthy === false);
  const overall = healthyCount === monitored.length ? 'healthy' : anyUnhealthy ? 'unhealthy' : 'unknown';

  // `short` replaces the label in the phone tab bar, where the full one does not fit.
  const navButton = (id: Section, label: string, Icon: typeof Activity, count?: number, short = label) => (
    <button className={section === id ? 'active' : ''} aria-current={section === id ? 'page' : undefined} onClick={() => setSection(id)}>
      <Icon size={17} />
      <span className="nav-label full">{label}</span>
      <span className="nav-label short">{short}</span>
      {count !== undefined && <span className="nav-count">{hasData ? count : '—'}</span>}
    </button>
  );

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <Logo />
          <div><strong>FLOWGRID</strong><span>Task execution platform</span></div>
        </div>

        <div className="sidebar-nav">
          <div className="nav-caption">Operate</div>
          <nav className="primary-nav">
            {navButton('overview', 'Overview', LayoutDashboard)}
            {navButton('tasks', 'Tasks', ListTodo, stats.total_tasks)}
            {navButton('workers', 'Workers', Cpu, stats.active_workers)}
          </nav>
          <div className="nav-caption">Observe</div>
          <nav className="primary-nav">
            {navButton('health', 'Execution health', Activity, undefined, 'Health')}
            {navButton('topology', 'Queue topology', GitBranch, undefined, 'Topology')}
          </nav>
        </div>

        <div className="sidebar-status">
          <span className={`pulse-dot ${connected ? 'online' : 'offline'}`} />
          <div>
            <strong>{connected ? 'API connected' : 'API disconnected'}</strong>
            <span>{connected ? `${stats.active_workers} worker${stats.active_workers === 1 ? '' : 's'} online` : 'Waiting for backend'}</span>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{pages[section].title}</h1>
            <p>{pages[section].description}</p>
          </div>
          <div className="topbar-actions">
            <span className={`connection-chip ${connected ? 'online' : 'offline'}`} role="status">
              <span className={`pulse-dot ${connected ? 'online' : 'offline'}`} />
              {lastUpdated ? `${connected ? 'Live' : 'Stale'} · updated ${ago(lastUpdated.toISOString())}` : 'Awaiting data'}
            </span>
            <button className="icon-button" aria-label="Refresh data" title="Refresh data" onClick={() => { void refresh(); void refreshHealth(); }}>
              <RefreshCw size={16} className={loading ? 'spin' : ''} />
            </button>
            <button className="button-primary" onClick={() => openSubmit()}><Plus size={16} />New task</button>
          </div>
        </header>

        <div className="content-wrap" key={section}>
          {error && (
            <div className="connection-banner" role="alert">
              <CircleAlert size={18} />
              <div><strong>Backend unavailable</strong><span>{error}. Start the Docker Compose stack or run the API locally to populate live data.</span></div>
              <button className="button-secondary" onClick={() => void refresh()}><RefreshCw size={14} />Retry</button>
            </div>
          )}

          {(section === 'overview' || section === 'tasks') && !hasData && loading && <MetricSkeletons />}

          {(section === 'overview' || section === 'tasks') && hasData && (
            <section className="metric-grid">
              <MetricCard label="Total tasks" value={stats.total_tasks} detail="All submitted work" icon={<Layers3 size={15} />} tone="total" share={stats.total_tasks ? 1 : 0} />
              <MetricCard label="Pending" value={stats.pending_tasks} detail="Queued for a worker" icon={<Clock3 size={15} />} tone="pending" share={share(stats.pending_tasks)} />
              <MetricCard label="Running" value={stats.running_tasks} detail={`${stats.retrying_tasks} waiting to retry`} icon={<Zap size={15} />} tone="running" share={share(stats.running_tasks)} />
              <MetricCard label="Completed" value={stats.completed_tasks} detail={stats.total_tasks ? `${Math.round(share(stats.completed_tasks) * 100)}% of all tasks` : 'No completed tasks yet'} icon={<CheckCircle2 size={15} />} tone="completed" share={share(stats.completed_tasks)} />
              <MetricCard label="Failed" value={stats.failed_tasks} detail={`${stats.cancelled_tasks} cancelled`} icon={<CircleAlert size={15} />} tone="failed" share={share(stats.failed_tasks)} />
            </section>
          )}

          {section === 'overview' && (
            <>
              {hasData && (
                <section className="panel distribution-panel">
                  <PanelHeading title="Task distribution" subtitle={`${stats.total_tasks.toLocaleString()} tasks by current state`} />
                  <Distribution stats={stats} />
                </section>
              )}
              <div className="overview-grid">
                <section className="panel">
                  <PanelHeading title="Recent tasks" subtitle="Newest first. Select a task to inspect it.">
                    <button className="text-button" onClick={() => setSection('tasks')}>View all <ArrowRight size={14} /></button>
                  </PanelHeading>
                  <TaskTable tasks={tasks.slice(0, 8)} onSelect={openTask} loading={loading} compact />
                </section>
                <div className="side-column">
                  <section className="panel">
                    <PanelHeading title="Workers" subtitle={connected ? `${onlineWorkers} online · ${busyWorkers} busy` : 'Status unavailable'}>
                      <button className="text-button" onClick={() => setSection('workers')}>View fleet <ArrowRight size={14} /></button>
                    </PanelHeading>
                    <WorkerList workers={sortedWorkers.slice(0, 4)} />
                  </section>
                  <section className="panel">
                    <PanelHeading title="Run a sample" subtitle="Opens the form with an example filled in" />
                    <div className="sample-grid">
                      <button onClick={() => openSubmit('demo.add')}><span><strong>Successful task</strong><small>demo.add</small></span><ChevronRight size={16} /></button>
                      <button onClick={() => openSubmit('demo.fail_once')}><span><strong>Retry, then succeed</strong><small>demo.fail_once</small></span><ChevronRight size={16} /></button>
                      <button onClick={() => openSubmit('demo.fail')}><span><strong>Permanent failure</strong><small>demo.fail</small></span><ChevronRight size={16} /></button>
                    </div>
                  </section>
                </div>
              </div>
            </>
          )}

          {section === 'tasks' && (
            <section className="panel">
              <PanelHeading
                title={<>{filter ? 'Filtered tasks' : 'All tasks'} <span className="heading-count">{matchingTasks}</span></>}
                subtitle={matchingTasks > tasks.length ? `Showing the ${tasks.length} most recent. Search covers only these.` : 'Search task identifiers and filter by execution state.'}
              >
                <div className="table-tools">
                  <label className="search-box"><Search size={15} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search ID or type…" aria-label="Search tasks" /></label>
                  <label className="filter-box">
                    <Filter size={14} />
                    <select value={filter} onChange={e => setFilter(e.target.value)} aria-label="Filter by status">
                      <option value="">All statuses</option>
                      <option value="PENDING">Queued</option>
                      <option value="RUNNING">Running</option>
                      <option value="RETRYING">Retrying</option>
                      <option value="COMPLETED">Completed</option>
                      <option value="FAILED">Failed</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>
                  </label>
                </div>
              </PanelHeading>
              <TaskTable tasks={visibleTasks} onSelect={openTask} loading={loading} filtered={Boolean(filter || search)} />
            </section>
          )}

          {section === 'workers' && (
            <>
              {hasData && (
                <div className="summary-strip">
                  <div><span>Online</span><strong>{connected ? onlineWorkers : '—'}</strong></div>
                  <div><span>Executing now</span><strong>{connected ? busyWorkers : '—'}</strong></div>
                  <div><span>Registered</span><strong>{workers.length}</strong></div>
                  <div><span>Attempts processed</span><strong>{processedTotal.toLocaleString()}</strong></div>
                </div>
              )}
              <section className="panel">
                <PanelHeading title="Worker fleet" subtitle="A worker counts as online only while its heartbeat is fresh.">
                  <button className="button-secondary" onClick={() => void refresh()}><RefreshCw size={14} />Refresh</button>
                </PanelHeading>
                <WorkerGrid workers={sortedWorkers} />
              </section>
            </>
          )}

          {section === 'health' && (
            <>
              <div className={`health-summary ${overall}`}>
                <span className="health-summary-icon">{overall === 'healthy' ? <CheckCircle2 size={22} /> : <CircleAlert size={22} />}</span>
                <div>
                  <strong>{overall === 'healthy' ? 'All monitored services are healthy' : overall === 'unhealthy' ? 'A monitored service is unhealthy' : 'Health could not be confirmed'}</strong>
                  <span>{healthyCount} of {monitored.length} checks passing. The dispatcher is not monitored.</span>
                </div>
                <button className="button-secondary" onClick={() => void refreshHealth()}><RefreshCw size={14} />Refresh health</button>
              </div>

              {healthError && <div className="error-banner" role="alert">{healthError}</div>}

              <div className="health-grid">
                <HealthCard
                  title="API service"
                  icon={<Server size={16} />}
                  {...apiState}
                  detail={health ? `${health.app} · ${health.environment}` : health === undefined ? 'Waiting for the health endpoint' : 'Health endpoint not responding'}
                />
                <HealthCard title="PostgreSQL" icon={<Database size={16} />} detail="Database readiness check" {...dependencyState(readiness, 'postgres')} />
                <HealthCard title="Redis" icon={<Radio size={16} />} detail="Redis connectivity check" {...dependencyState(readiness, 'redis')} />
                <HealthCard title="Dispatcher" icon={<Send size={16} />} status="Not monitored" detail="No dispatcher heartbeat or health endpoint is currently configured." healthy={null} unmonitored />
              </div>

              <section className="panel">
                <PanelHeading title="Worker heartbeats" subtitle="Availability based on the latest recorded heartbeat." />
                <WorkerGrid workers={sortedWorkers} />
              </section>
            </>
          )}

          {section === 'topology' && (
            <section className="panel">
              <PanelHeading title="Execution pipeline" subtitle="The path of one task, from submission to result." />
              <ol className="topology-flow">
                {topology.map((node, index) => (
                  <li className={`topology-node ${node.watch === 'Not monitored' ? 'unmonitored' : ''}`} key={node.name}>
                    <span className="topology-icon"><node.icon size={18} /></span>
                    <span className="topology-step">Step {index + 1}</span>
                    <strong>{node.name}</strong>
                    <small>{node.role}</small>
                    {node.watch && <em>{node.watch}</em>}
                  </li>
                ))}
              </ol>
              <p className="topology-return"><Check size={15} />Workers write each outcome back to PostgreSQL. Retries re-enter the pipeline through a new, delayed outbox record.</p>
              <div className="topology-note">
                <strong>Monitoring boundary</strong>
                <p>This diagram is static. API, PostgreSQL and Redis have live checks on the Execution health page, and workers report heartbeats. Dispatcher health is not instrumented, so its live state is not inferred from Redis availability.</p>
              </div>
            </section>
          )}

          <footer className="page-footer">
            <span>FLOWGRID · Distributed task execution</span>
            <span>Metrics reflect persisted API data · Auto-refresh every 5s</span>
          </footer>
        </div>
      </main>

      {showSubmit && (
        <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setShowSubmit(false); }}>
          <form className="modal submit-modal" onSubmit={submitTask} role="dialog" aria-modal="true" aria-labelledby="submit-title">
            <div className="modal-head">
              <div><h2 id="submit-title">Submit a task</h2><p>It is saved to PostgreSQL and queued for a worker.</p></div>
              <button type="button" className="icon-button" aria-label="Close" onClick={() => setShowSubmit(false)}><X size={16} /></button>
            </div>

            <fieldset className="type-picker">
              <legend>Task type</legend>
              {taskTypes.map(type => (
                <label key={type.id} className={taskType === type.id ? 'selected' : ''}>
                  <input type="radio" name="task-type" value={type.id} checked={taskType === type.id} onChange={() => setTaskType(type.id)} />
                  <strong>{type.id}</strong>
                  <span>{type.summary}</span>
                </label>
              ))}
            </fieldset>

            <div className="field-head">
              <label htmlFor="payload">JSON payload</label>
              <button type="button" className="text-button" onClick={() => { setPayloadText(chosenType.example); setActionError(''); }}>Use example for {chosenType.id}</button>
            </div>
            <textarea id="payload" rows={6} spellCheck={false} value={payloadText} onChange={e => setPayloadText(e.target.value)} aria-invalid={Boolean(liveProblem)} />
            <div className={`field-hint ${liveProblem ? 'invalid' : 'valid'}`}>
              {liveProblem ? <><CircleAlert size={13} />Not a valid JSON object yet</> : <><Check size={13} />Valid JSON object</>}
            </div>

            <div className="field-head"><label htmlFor="attempts">Maximum attempts</label></div>
            <div className="attempt-control">
              <input id="attempts" type="range" min="1" max="5" value={maxAttempts} onChange={e => setMaxAttempts(Number(e.target.value))} />
              <strong>{maxAttempts}</strong>
            </div>

            {actionError && <div className="form-error" role="alert"><CircleAlert size={15} />{actionError}</div>}

            <div className="modal-actions">
              <button type="button" className="button-secondary" onClick={() => setShowSubmit(false)}>Cancel</button>
              <button className="button-primary" disabled={submitting}>
                {submitting ? <LoaderCircle className="spin" size={15} /> : <Zap size={15} />}
                {submitting ? 'Submitting…' : 'Submit task'}
              </button>
            </div>
          </form>
        </div>
      )}

      {selected && (
        <div className="modal-backdrop drawer" onMouseDown={e => { if (e.target === e.currentTarget) setSelected(null); }}>
          <section className="modal detail-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title">
            <div className="modal-head">
              <div><h2 id="detail-title">{selected.task_type}</h2><p className="mono">{selected.id}</p></div>
              <button type="button" className="icon-button" aria-label="Close" onClick={() => setSelected(null)}><X size={16} /></button>
            </div>
            <div className="detail-status">
              <StatusPill status={selected.status} />
              <span className="mono">{shortId(selected.id)}</span>
              <span className="detail-attempts">{selected.attempts}/{selected.max_attempts} attempts</span>
            </div>
            {actionError && <div className="form-error" role="alert"><CircleAlert size={15} />{actionError}</div>}
            <div className="detail-grid">
              <DetailItem label="Created" value={new Date(selected.created_at).toLocaleString()} />
              <DetailItem label="Started" value={selected.started_at ? new Date(selected.started_at).toLocaleString() : 'Not started'} />
              <DetailItem label="Duration" value={duration(selected)} />
              <DetailItem label="Completed" value={selected.completed_at ? new Date(selected.completed_at).toLocaleString() : '—'} />
            </div>
            <div className="json-block">
              <div className="json-title"><FileJson2 size={14} />Input payload</div>
              <pre>{JSON.stringify(selected.payload, null, 2)}</pre>
            </div>
            {selected.result && (
              <div className="json-block result-block">
                <div className="json-title"><Check size={14} />Result</div>
                <pre>{JSON.stringify(selected.result, null, 2)}</pre>
              </div>
            )}
            {selected.error_message && (
              <div className="error-block">
                <div className="json-title"><CircleAlert size={14} />Last error</div>
                <p>{selected.error_message}</p>
              </div>
            )}
            <div className="attempt-section">
              <div className="attempt-heading"><strong>Execution attempts</strong><span>{detailLoading ? 'Loading…' : `${attempts.length} recorded`}</span></div>
              {attempts.length ? (
                <ol className="timeline">
                  {attempts.map(a => (
                    <li className={`attempt-row ${a.status.toLowerCase()}`} key={a.id}>
                      <span className="attempt-number">#{a.attempt_number}</span>
                      <span className="attempt-worker">{a.worker_id}</span>
                      <StatusPill status={a.status} />
                      <span className="attempt-time">{ago(a.started_at)}</span>
                      {a.error_message && <p className="attempt-error">{a.error_message}</p>}
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="attempt-empty">{detailLoading ? 'Loading execution history…' : 'No execution attempts recorded yet.'}</div>
              )}
            </div>
            <div className="modal-actions">
              <button className="button-secondary" onClick={() => setSelected(null)}>Close</button>
              {['PENDING', 'RETRYING', 'RUNNING'].includes(selected.status) && (
                <button className="button-danger" onClick={() => void cancelSelected()}><X size={14} />Request cancellation</button>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

export default App;
