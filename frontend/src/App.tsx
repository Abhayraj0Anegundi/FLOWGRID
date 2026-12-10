import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity, ArrowRight, Calculator, Check, CheckCircle2, CircleAlert, Clock3, Cpu, Database,
  FileJson2, GitBranch, Globe, LayoutDashboard, Layers3, ListTodo, LoaderCircle, MessageSquare, Plus,
  Radio, RefreshCw, RotateCcw, Search, Send, Server, Timer, X, XOctagon, Zap,
} from 'lucide-react';
import { api, type Attempt, type DispatcherHealth, type HealthResponse, type ReadinessResult, type Stats, type Task, type Worker } from './api';
import {
  DetailItem, HealthCard, Logo, MetricCard, MetricSkeletons, PanelHeading, StatusPill,
  TaskTable, WorkerGrid, WorkerList, ago, duration, shortId,
} from './components';
import { ExecutionCore, HistoryStrip, StatusLegend } from './visuals';
import { DispatcherCard, DispatcherStatus, dispatcherView } from './dispatcher';

type Section = 'overview' | 'tasks' | 'workers' | 'health' | 'topology';

const initialStats: Stats = { total_tasks: 0, pending_tasks: 0, running_tasks: 0, retrying_tasks: 0, completed_tasks: 0, failed_tasks: 0, cancelled_tasks: 0, active_workers: 0 };
// Shorter than the 5-second poll, so a hung check is reported before the next one starts.
const HEALTH_TIMEOUT_MS = 4000;

const pages: Record<Section, { title: string; description: string }> = {
  overview: { title: 'Overview', description: 'Live view of tasks and workers' },
  tasks: { title: 'Tasks', description: 'Every submitted task, its state and its full attempt history.' },
  workers: { title: 'Workers', description: 'Independent processes sharing one Redis consumer group.' },
  health: { title: 'Execution health', description: 'Live checks on the API and its dependencies, plus worker heartbeats.' },
  topology: { title: 'Queue topology', description: 'How one task travels from your browser to a worker and back.' },
};

const taskTypes = [
  { id: 'demo.echo', summary: 'Returns your payload', icon: MessageSquare, example: '{\n  "message": "Hello from FLOWGRID"\n}' },
  { id: 'demo.add', summary: 'Adds numbers a and b', icon: Calculator, example: '{\n  "a": 24,\n  "b": 18\n}' },
  { id: 'demo.delay', summary: 'Waits up to 10 seconds', icon: Timer, example: '{\n  "seconds": 8\n}' },
  { id: 'demo.fail_once', summary: 'Fails once, then succeeds', icon: RotateCcw, example: '{}' },
  { id: 'demo.fail', summary: 'Always fails', icon: XOctagon, example: '{}' },
];

const topology = [
  { name: 'Dashboard', role: 'Submits a task over HTTP', icon: Globe, watch: '' },
  { name: 'FastAPI', role: 'Validates the request', icon: Server, watch: 'Health check' },
  { name: 'PostgreSQL · Outbox', role: 'Saves task and outbox record in one transaction', icon: Database, watch: 'Readiness check' },
  { name: 'Dispatcher', role: 'Publishes committed outbox records', icon: Send, watch: '' }, // status is live, see DispatcherStatus
  { name: 'Redis Streams', role: 'Delivers task IDs to the consumer group', icon: Radio, watch: 'Readiness check' },
  { name: 'Workers', role: 'Claim, execute and record the task', icon: Cpu, watch: 'Heartbeats' },
];

const statusFilters = [
  { value: '', label: 'All', key: 'total_tasks' },
  { value: 'PENDING', label: 'Queued', key: 'pending_tasks' },
  { value: 'RUNNING', label: 'Running', key: 'running_tasks' },
  { value: 'RETRYING', label: 'Retrying', key: 'retrying_tasks' },
  { value: 'COMPLETED', label: 'Completed', key: 'completed_tasks' },
  { value: 'FAILED', label: 'Failed', key: 'failed_tasks' },
  { value: 'CANCELLED', label: 'Cancelled', key: 'cancelled_tasks' },
] as const;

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

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function App() {
  const [section, setSection] = useState<Section>('overview');
  const [stats, setStats] = useState<Stats>(initialStats);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [matchingTasks, setMatchingTasks] = useState(0);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [health, setHealth] = useState<HealthResponse | null | undefined>(undefined);
  const [readiness, setReadiness] = useState<ReadinessResult | null | undefined>(undefined);
  const [dispatcher, setDispatcher] = useState<DispatcherHealth | null | undefined>(undefined);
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
  const gutter = useRef<HTMLPreElement>(null);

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

    const [healthResult, readinessResult, dispatcherResult] = await Promise.allSettled([
      api.health(controller.signal),
      api.readiness(controller.signal),
      api.dispatcher(controller.signal),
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

    if (dispatcherResult.status === 'fulfilled') {
      setDispatcher(dispatcherResult.value);
    } else {
      setDispatcher(null);
      failures.push('Dispatcher monitoring check failed.');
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

  useEffect(() => { window.scrollTo({ top: 0 }); }, [section]);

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
  const inFlight = stats.running_tasks + stats.pending_tasks + stats.retrying_tasks;
  const chosenType = taskTypes.find(t => t.id === taskType) ?? taskTypes[0];
  const liveProblem = payloadProblem(payloadText);
  const lineCount = payloadText.split('\n').length;

  const apiState = {
    status: health === undefined ? 'Checking…' : health === null ? 'Unknown' : health.status === 'ok' ? 'Healthy' : 'Unhealthy',
    healthy: health ? health.status === 'ok' : null,
  };
  const dispatcherState = dispatcherView(dispatcher);
  const dispatcherMonitored = dispatcherState.state !== 'not_monitored';
  const monitored = [
    apiState, dependencyState(readiness, 'postgres'), dependencyState(readiness, 'redis'),
    ...(dispatcherMonitored ? [dispatcherState] : []),
  ];
  const healthyCount = monitored.filter(m => m.healthy === true).length;
  const anyUnhealthy = monitored.some(m => m.healthy === false);
  const overall = healthyCount === monitored.length ? 'healthy' : anyUnhealthy ? 'unhealthy' : 'unknown';

  const headline = !hasData ? 'Connecting to your grid…'
    : !connected ? 'The grid is out of reach.'
      : inFlight > 0 ? 'Work is flowing.'
        : 'Every task, accounted for.';
  const summary = !hasData ? 'Waiting for the first response from the API.'
    : !connected ? 'Showing the last data received. It may be out of date.'
      : inFlight > 0
        ? `${plural(stats.running_tasks, 'task')} running, ${stats.pending_tasks} queued and ${stats.retrying_tasks} waiting to retry, across ${plural(onlineWorkers, 'worker')}.`
        : `${plural(onlineWorkers, 'worker')} standing by. ${stats.completed_tasks} of ${plural(stats.total_tasks, 'task')} completed, with every attempt on record.`;

  // `short` replaces the label in the phone tab bar, where the full one does not fit.
  const navButton = (id: Section, label: string, Icon: typeof Activity, count?: number, short = label) => (
    <button className={section === id ? 'active' : ''} aria-current={section === id ? 'page' : undefined} onClick={() => setSection(id)}>
      <span className="nav-icon"><Icon size={18} /></span>
      <span className="nav-label full">{label}</span>
      <span className="nav-label short">{short}</span>
      {count !== undefined && <span className="nav-count">{hasData ? count : '—'}</span>}
    </button>
  );

  const newTaskButton = <button className="button-primary" onClick={() => openSubmit()}><Plus size={17} />New task</button>;

  return (
    <div className="app-shell">
      <div className="ambient" aria-hidden="true"><i /><i /><i /></div>

      <aside className="sidebar">
        <div className="brand">
          <Logo />
          <div><strong>FLOWGRID</strong><span>Task orchestration</span></div>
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

        <div className={`sidebar-status ${connected ? 'online' : 'offline'}`}>
          <div className="signal" aria-hidden="true"><i /><i /><i /><i /></div>
          <strong>{connected ? 'API connected' : 'API disconnected'}</strong>
          <span>{connected ? `${plural(stats.active_workers, 'worker')} online` : 'Waiting for backend'}</span>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>FLOWGRID</span><b>/</b><strong>{pages[section].title}</strong></div>
          <div className="topbar-actions">
            <span className={`connection-chip ${connected ? 'online' : 'offline'}`} role="status">
              <span className="pulse-dot" />
              {lastUpdated ? `${connected ? 'Live' : 'Stale'} · updated ${ago(lastUpdated.toISOString())}` : 'Awaiting data'}
            </span>
            <button className="icon-button" aria-label="Refresh data" title="Refresh data" onClick={() => { void refresh(); void refreshHealth(); }}>
              <RefreshCw size={16} className={loading ? 'spin' : ''} />
            </button>
            {section !== 'overview' && newTaskButton}
          </div>
        </header>

        <div className="content-wrap" key={section}>
          {error && (
            <div className="connection-banner" role="alert">
              <CircleAlert size={19} />
              <div><strong>Backend unavailable</strong><span>{error}. Start the Docker Compose stack or run the API locally to populate live data.</span></div>
              <button className="button-ghost" onClick={() => void refresh()}><RefreshCw size={14} />Retry</button>
            </div>
          )}

          {section === 'overview' && (
            <section className="hero">
              <div className="hero-copy">
                <span className="eyebrow">Distributed task orchestration</span>
                <h1>{headline}</h1>
                <p>{summary}</p>
                <div className="hero-actions">
                  {newTaskButton}
                  <button className="button-ghost" onClick={() => setSection('topology')}>See how it works <ArrowRight size={16} /></button>
                </div>
                <StatusLegend stats={stats} />
              </div>
              <ExecutionCore stats={stats} workers={sortedWorkers} ready={hasData} onWorkers={() => setSection('workers')} />
            </section>
          )}

          {section !== 'overview' && (
            <header className="page-hero">
              <h1>{pages[section].title}</h1>
              <p>{pages[section].description}</p>
            </header>
          )}

          {(section === 'overview' || section === 'tasks') && !hasData && loading && <MetricSkeletons />}

          {(section === 'overview' || section === 'tasks') && hasData && (
            <section className={`metric-grid ${section === 'tasks' ? 'slim' : ''}`}>
              <MetricCard label="Total tasks" value={stats.total_tasks} detail="All submitted work" icon={<Layers3 size={15} />} tone="total" share={stats.total_tasks ? 1 : 0} />
              <MetricCard label="Pending" value={stats.pending_tasks} detail="Queued for a worker" icon={<Clock3 size={15} />} tone="pending" share={share(stats.pending_tasks)} />
              <MetricCard label="Running" value={stats.running_tasks} detail={`${stats.retrying_tasks} waiting to retry`} icon={<Zap size={15} />} tone="running" share={share(stats.running_tasks)} />
              <MetricCard label="Completed" value={stats.completed_tasks} detail={stats.total_tasks ? `${Math.round(share(stats.completed_tasks) * 100)}% of all tasks` : 'No completed tasks yet'} icon={<CheckCircle2 size={15} />} tone="completed" share={share(stats.completed_tasks)} />
              <MetricCard label="Failed" value={stats.failed_tasks} detail={`${stats.cancelled_tasks} cancelled`} icon={<CircleAlert size={15} />} tone="failed" share={share(stats.failed_tasks)} />
            </section>
          )}

          {section === 'overview' && (
            <>
              <section className="panel">
                <PanelHeading title="Run history" subtitle={`The ${tasks.length} most recent tasks${filter ? ' matching the status filter' : ''}. Select a bar to inspect it.`} />
                <HistoryStrip tasks={tasks} onSelect={openTask} />
              </section>
              <div className="overview-grid">
                <section className="panel">
                  <PanelHeading title="Recent tasks" subtitle="Newest first">
                    <button className="text-button" onClick={() => setSection('tasks')}>View all <ArrowRight size={14} /></button>
                  </PanelHeading>
                  <TaskTable tasks={tasks.slice(0, 7)} onSelect={openTask} loading={loading} compact />
                </section>
                <div className="side-column">
                  <section className="panel">
                    <PanelHeading title="Workers" subtitle={connected ? `${onlineWorkers} online · ${busyWorkers} busy` : 'Status unavailable'}>
                      <button className="text-button" onClick={() => setSection('workers')}>View fleet <ArrowRight size={14} /></button>
                    </PanelHeading>
                    <WorkerList workers={sortedWorkers.slice(0, 4)} />
                  </section>
                  <section className="panel launch-panel">
                    <PanelHeading title="Launch a scenario" subtitle="Opens the form with an example filled in" />
                    <div className="sample-grid">
                      <button className="completed" onClick={() => openSubmit('demo.add')}><Calculator size={18} /><span><strong>Successful task</strong><small>demo.add</small></span><ArrowRight size={16} /></button>
                      <button className="retrying" onClick={() => openSubmit('demo.fail_once')}><RotateCcw size={18} /><span><strong>Retry, then succeed</strong><small>demo.fail_once</small></span><ArrowRight size={16} /></button>
                      <button className="failed" onClick={() => openSubmit('demo.fail')}><XOctagon size={18} /><span><strong>Permanent failure</strong><small>demo.fail</small></span><ArrowRight size={16} /></button>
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
                <label className="search-box"><Search size={16} /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search ID or type…" aria-label="Search tasks" /></label>
              </PanelHeading>
              <div className="filter-bar" role="group" aria-label="Filter by status">
                {statusFilters.map(option => (
                  <button
                    key={option.label}
                    className={`filter-chip ${option.value.toLowerCase() || 'total'} ${filter === option.value ? 'active' : ''}`}
                    aria-pressed={filter === option.value}
                    onClick={() => setFilter(option.value)}
                  >
                    <i />{option.label}<span>{hasData ? stats[option.key] : '—'}</span>
                  </button>
                ))}
              </div>
              <TaskTable tasks={visibleTasks} onSelect={openTask} loading={loading} filtered={Boolean(filter || search)} />
            </section>
          )}

          {section === 'workers' && (
            <>
              {hasData && (
                <div className="summary-strip">
                  <div className="completed"><strong>{connected ? onlineWorkers : '—'}</strong><span>Online</span></div>
                  <div className="running"><strong>{connected ? busyWorkers : '—'}</strong><span>Executing now</span></div>
                  <div className="pending"><strong>{workers.length}</strong><span>Registered</span></div>
                  <div className="total"><strong>{processedTotal.toLocaleString()}</strong><span>Attempts processed</span></div>
                </div>
              )}
              <section className="panel">
                <PanelHeading title="Worker fleet" subtitle="A worker counts as online only while its heartbeat is fresh.">
                  <button className="button-ghost" onClick={() => void refresh()}><RefreshCw size={14} />Refresh</button>
                </PanelHeading>
                <WorkerGrid workers={sortedWorkers} />
              </section>
            </>
          )}

          {section === 'health' && (
            <>
              <div className={`health-summary ${overall}`}>
                <div className="gauge" style={{ ['--filled' as string]: healthyCount / monitored.length }}>
                  <span>{healthyCount}<small>/{monitored.length}</small></span>
                </div>
                <div>
                  <strong>{overall === 'healthy' ? 'All monitored services are healthy' : overall === 'unhealthy' ? 'A monitored service is unhealthy' : 'Health could not be confirmed'}</strong>
                  <span>{healthyCount} of {monitored.length} checks passing.{dispatcherMonitored ? '' : ' The dispatcher is not monitored.'}</span>
                </div>
                <button className="button-ghost" onClick={() => void refreshHealth()}><RefreshCw size={14} />Refresh health</button>
              </div>

              {healthError && <div className="error-banner" role="alert">{healthError}</div>}

              <div className="health-grid">
                <HealthCard
                  title="API service"
                  icon={<Server size={20} />}
                  {...apiState}
                  detail={health ? `${health.app} · ${health.environment}` : health === undefined ? 'Waiting for the health endpoint' : 'Health endpoint not responding'}
                />
                <HealthCard title="PostgreSQL" icon={<Database size={20} />} detail="Database readiness check" {...dependencyState(readiness, 'postgres')} />
                <HealthCard title="Redis" icon={<Radio size={20} />} detail="Redis connectivity check" {...dependencyState(readiness, 'redis')} />
                <DispatcherCard view={dispatcherState} />
              </div>

              <section className="panel">
                <PanelHeading title="Worker heartbeats" subtitle="Availability based on the latest recorded heartbeat." />
                <WorkerGrid workers={sortedWorkers} />
              </section>
            </>
          )}

          {section === 'topology' && (
            <>
              <section className="panel pipeline">
                <ol className="topology-flow">
                  {topology.map((node, index) => (
                    <li className="topology-node" key={node.name} style={{ ['--step' as string]: index }}>
                      <span className="topology-orb"><node.icon size={24} /></span>
                      <strong>{node.name}</strong>
                      <small>{node.role}</small>
                      {node.watch && <em>{node.watch}</em>}
                      {node.name === 'Dispatcher' && <DispatcherStatus view={dispatcherState} />}
                    </li>
                  ))}
                </ol>
                <div className="topology-return"><span><RotateCcw size={14} />Workers write outcomes back to PostgreSQL. A retry is a new, delayed outbox record.</span></div>
              </section>

              <div className="guarantees">
                <div><span>01</span><strong>Nothing lost between save and queue</strong><p>The task and its outbox record are committed together, then published by the dispatcher.</p></div>
                <div><span>02</span><strong>One worker per attempt</strong><p>A worker claims the task with a PostgreSQL row lock before running it.</p></div>
                <div><span>03</span><strong>Crashes are recovered</strong><p>A running task holds a lease. If its worker stops renewing it, the task is retried.</p></div>
              </div>

              <div className="topology-note">
                <strong>Monitoring boundary</strong>
                <p>The layout is static and the motion only shows direction. The Dispatcher badge is live, based on its heartbeat. API, PostgreSQL and Redis checks are on the Execution health page, and workers report their own heartbeats.</p>
              </div>
            </>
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

            <div className="submit-body">
              <fieldset className="type-picker">
                <legend>Task type</legend>
                {taskTypes.map(type => (
                  <label key={type.id} className={taskType === type.id ? 'selected' : ''}>
                    <input type="radio" name="task-type" value={type.id} checked={taskType === type.id} onChange={() => setTaskType(type.id)} />
                    <type.icon size={17} />
                    <span><strong>{type.id}</strong><small>{type.summary}</small></span>
                  </label>
                ))}
              </fieldset>

              <div className="submit-fields">
                <div className="field-head">
                  <label htmlFor="payload">JSON payload</label>
                  <button type="button" className="text-button" onClick={() => { setPayloadText(chosenType.example); setActionError(''); }}>Use example for {chosenType.id}</button>
                </div>
                <div className={`editor ${liveProblem ? 'invalid' : ''}`}>
                  <div className="editor-bar">
                    <span><FileJson2 size={13} />payload.json</span>
                    <span className={`field-hint ${liveProblem ? 'invalid' : 'valid'}`}>
                      {liveProblem ? <><CircleAlert size={13} />Not a valid JSON object yet</> : <><Check size={13} />Valid JSON object</>}
                    </span>
                  </div>
                  <div className="editor-body">
                    <pre ref={gutter} aria-hidden="true">{Array.from({ length: lineCount }, (_, i) => i + 1).join('\n')}</pre>
                    <textarea
                      id="payload"
                      wrap="off"
                      spellCheck={false}
                      value={payloadText}
                      onChange={e => setPayloadText(e.target.value)}
                      onScroll={e => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }}
                      aria-invalid={Boolean(liveProblem)}
                    />
                  </div>
                </div>

                <div className="field-head"><label htmlFor="attempts">Maximum attempts</label></div>
                <div className="attempt-control">
                  <input id="attempts" type="range" min="1" max="5" value={maxAttempts} onChange={e => setMaxAttempts(Number(e.target.value))} />
                  <strong>{maxAttempts}</strong>
                </div>

                {actionError && <div className="form-error" role="alert"><CircleAlert size={15} />{actionError}</div>}
              </div>
            </div>

            <div className="modal-actions">
              <button type="button" className="button-ghost button-secondary" onClick={() => setShowSubmit(false)}>Cancel</button>
              <button className="button-primary" disabled={submitting}>
                {submitting ? <LoaderCircle className="spin" size={16} /> : <Zap size={16} />}
                {submitting ? 'Submitting…' : 'Submit task'}
              </button>
            </div>
          </form>
        </div>
      )}

      {selected && (
        <div className="modal-backdrop drawer" onMouseDown={e => { if (e.target === e.currentTarget) setSelected(null); }}>
          <section className={`modal detail-modal ${selected.status.toLowerCase()}`} role="dialog" aria-modal="true" aria-labelledby="detail-title">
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
                      <span className="attempt-number">{a.attempt_number}</span>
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
              <button className="button-ghost button-secondary" onClick={() => setSelected(null)}>Close</button>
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
