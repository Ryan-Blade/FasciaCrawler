export const API_UNREACHABLE_MSG =
  'API server not reachable on this port — run npm start and open http://localhost:3234/src/viewer/';

function withCacheBuster(url) {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}t=${Date.now()}`;
}

function isValidClusterId(clusterId) {
  return (
    clusterId !== undefined &&
    clusterId !== null &&
    clusterId !== '' &&
    Number.isFinite(Number(clusterId))
  );
}

export async function fetchJsonSafe(url, options = {}) {
  const res = await fetch(url, { cache: 'no-store', ...options });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!contentType.includes('application/json')) {
    throw new Error(API_UNREACHABLE_MSG);
  }
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(API_UNREACHABLE_MSG);
  }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function fetchTextNoStore(url) {
  const res = await fetch(withCacheBuster(url), { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} loading ${url}`);
  }
  return res.text();
}

export async function fetchDesktopApps() {
  return fetchJsonSafe(withCacheBuster('/api/apps'));
}

export async function scanTarget(targetOrPayload) {
  const payload =
    targetOrPayload && typeof targetOrPayload === 'object'
      ? targetOrPayload
      : { target: targetOrPayload };
  return fetchJsonSafe('/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function checkClustersAvailable() {
  try {
    const res = await fetch(withCacheBuster('/output/clusters.json'), {
      method: 'HEAD',
      cache: 'no-store'
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchClusters() {
  return fetchJsonSafe(withCacheBuster('/output/clusters.json'));
}

export async function extractCluster({
  clusterId,
  slug,
  mode = 'auto',
  source,
  rootSelector,
  clustersPath,
  force = false
} = {}) {
  const body = { mode };
  if (isValidClusterId(clusterId)) {
    body.clusterId = Number(clusterId);
  }
  if (slug) body.slug = slug;
  if (source) body.source = source;
  if (rootSelector) body.rootSelector = rootSelector;
  if (clustersPath) body.clustersPath = clustersPath;
  if (force === true) body.force = true;

  return fetchJsonSafe('/api/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function fetchVerticalSplit(clusterId) {
  if (!isValidClusterId(clusterId)) {
    throw new Error(`Invalid clusterId: ${clusterId}`);
  }
  const numericId = Number(clusterId);
  return fetchJsonSafe(
    withCacheBuster(`/api/extract?clusterId=C${encodeURIComponent(numericId)}`)
  );
}

export async function fetchVault() {
  return fetchJsonSafe(withCacheBuster('/api/vault'));
}

export async function deleteVaultItem(slug) {
  return fetchJsonSafe(`/api/vault/${encodeURIComponent(slug)}`, {
    method: 'DELETE'
  });
}

export async function computeDiff(payload) {
  return fetchJsonSafe('/api/diff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function reconcileComponent(payload) {
  const res = await fetch('/api/reconcile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(payload)
  });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!contentType.includes('application/json')) {
    throw new Error(API_UNREACHABLE_MSG);
  }
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(API_UNREACHABLE_MSG);
  }
  return { status: res.status, ok: res.ok, data };
}
