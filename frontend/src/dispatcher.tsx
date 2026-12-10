/* Dispatcher status, shared by the Execution health card and the Queue topology stage. */
import { Send } from 'lucide-react';
import type { DispatcherHealth } from './api';
import { HealthCard } from './components';

export interface DispatcherView {
  state: DispatcherHealth['status'] | 'checking' | 'unknown';
  label: string;
  detail: string;
  healthy: boolean | null;
}

const labels = { healthy: 'Healthy', unhealthy: 'Unhealthy', not_monitored: 'Not monitored' };

// undefined means no check has finished yet; null means the last check failed.
export function dispatcherView(data: DispatcherHealth | null | undefined): DispatcherView {
  if (data === undefined) return { state: 'checking', label: 'Checking…', detail: 'Waiting for monitoring data', healthy: null };
  if (data === null) return { state: 'unknown', label: 'Unknown', detail: 'Monitoring data unavailable', healthy: null };
  return {
    state: data.status,
    label: labels[data.status],
    detail: data.detail,
    healthy: data.status === 'not_monitored' ? null : data.status === 'healthy',
  };
}

export function DispatcherCard({ view }: { view: DispatcherView }) {
  return (
    <HealthCard
      title="Dispatcher"
      icon={<Send size={20} />}
      status={view.label}
      detail={view.detail}
      healthy={view.healthy}
      unmonitored={view.state === 'not_monitored'}
    />
  );
}

export function DispatcherStatus({ view }: { view: DispatcherView }) {
  return (
    <>
      <em className={`dispatcher-badge ${view.state}`}>{view.label}</em>
      <span className="topology-caption">{view.detail}</span>
    </>
  );
}
