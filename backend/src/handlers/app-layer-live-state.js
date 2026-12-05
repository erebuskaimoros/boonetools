import { json } from '../lib/http.js';
import { ANALYTICS_READ_MODEL_KEYS } from '../shared/analytics-read-model-keys.js';
import { getReadModel } from '../shared/read-models.js';

function resolveLiveStateModelRevision(model) {
  const fromPayload = String(model?.payload?.model_revision || '').trim();
  if (fromPayload) return fromPayload;
  const fromMeta = String(model?.metadata?.model_revision || '').trim();
  if (fromMeta) return fromMeta;
  const timestamp = String(
    model?.payload?.as_of
      || model?.generatedAt
      || model?.publishedAt
      || ''
  ).trim();
  const cleanEtag = String(model?.etag || '').replaceAll('"', '').trim().slice(0, 12);
  if (timestamp && cleanEtag) return `${timestamp}#${cleanEtag}`;
  return timestamp || cleanEtag || null;
}

export async function handleAppLayerLiveState(request, _url, deps = {}) {
  const loadReadModel = deps.getReadModel || getReadModel;
  const model = await loadReadModel(ANALYTICS_READ_MODEL_KEYS.appLayerLiveState);
  if (!model) {
    return json({
      error: 'App Layer live-state snapshot is warming',
      retryable: true,
      model_key: ANALYTICS_READ_MODEL_KEYS.appLayerLiveState
    }, 503, {
      'Cache-Control': 'no-store',
      'Retry-After': '30'
    });
  }
  const modelRevision = resolveLiveStateModelRevision(model);
  const headers = {
    'Cache-Control': 'public, max-age=10, must-revalidate',
    ...(!model.stale ? { ETag: model.etag } : {}),
    'X-Boone-Cache': model.stale ? 'read-model-stale' : 'read-model',
    'X-Boone-Age': String(model.ageSeconds ?? 0)
  };
  if (!model.stale && String(request?.headers?.['if-none-match'] || '') === model.etag) {
    return json({}, 304, headers);
  }
  const basePayload = model.payload && typeof model.payload === 'object' ? model.payload : {};
  return json(model.stale ? {
    ...basePayload,
    ...(modelRevision ? { model_revision: modelRevision } : {}),
    stale: true,
    warning: basePayload.warning || 'Serving the last successful App Layer live-state snapshot'
  } : {
    ...basePayload,
    ...(modelRevision ? { model_revision: modelRevision } : {})
  }, 200, headers);
}
