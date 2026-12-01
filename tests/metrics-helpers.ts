import { metrics, type OperationalMetrics } from '../src/shared/infrastructure/observability/metrics';

export async function observation(name: string, labels: Record<string, string> = {}, suffix = '', registry: OperationalMetrics = metrics) {
  const metric = (await registry.registry.getMetricsAsJSON()).find(metric => metric.name === `wagering_${name}`);
  return metric?.values.filter(value => (!suffix || ('metricName' in value && value.metricName === `wagering_${name}${suffix}`)) &&
    Object.entries(labels).every(([key, label]) => value.labels[key] === label)).reduce((sum, value) => sum + value.value, 0) ?? 0;
}

export function scrapeValue(text: string, name: string, labels: Record<string, string> = {}) {
  const line = text.split('\n').find(line => (line.startsWith(`wagering_${name} `) || line.startsWith(`wagering_${name}{`)) &&
    Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`)));
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0;
}
