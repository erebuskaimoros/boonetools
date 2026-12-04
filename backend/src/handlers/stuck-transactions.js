import { error, json } from '../lib/http.js';
import { getStatusDashboardReadModel } from '../shared/status-dashboard.js';

export async function handleStuckTransactions(_request, _url, options = {}) {
  const loadReadModel = options.getReadModel || getStatusDashboardReadModel;
  const model = await loadReadModel({ allowStale: true });
  const stuck = model?.payload?.stuck_transactions;

  if (!stuck) {
    return error('Status dashboard read model is warming up. Retrying shortly.', 503, {
      'Retry-After': '30',
      'Cache-Control': 'no-store'
    });
  }

  const stale = Boolean(model.stale || model.payload?.stale || stuck.stale);
  const payload = {
    ...stuck,
    scanned_at: model.payload?.sources?.stuck?.as_of || model.payload?.as_of || model.generatedAt || null,
    height: stuck.scanned_height ?? model.payload?.network?.height ?? 0,
    stale
  };

  return json(payload, 200, {
    'Cache-Control': stale ? 'public, max-age=15' : 'public, max-age=30'
  });
}
