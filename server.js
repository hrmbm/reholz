const express = require('express');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

function validateSupabaseOrigin(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return { ok: false, error: 'URL Supabase wajib diisi.' };
  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    return { ok: false, error: 'Format URL Supabase tidak valid.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL Supabase wajib menggunakan HTTPS.' };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return { ok: false, error: 'URL Supabase tidak boleh memuat kredensial atau port khusus.' };
  }
  if (!/^[a-z0-9-]+\.supabase\.co$/i.test(parsed.hostname)) {
    return { ok: false, error: 'Host harus berupa domain project *.supabase.co yang valid.' };
  }
  const projectRef = parsed.hostname.split('.')[0].toLowerCase();
  return {
    ok: true,
    origin: `https://${parsed.hostname.toLowerCase()}`,
    hostname: parsed.hostname.toLowerCase(),
    projectRef
  };
}

function isValidSessionPoolerUri(rawUri) {
  const input = String(rawUri || '').trim();
  if (!input) return { ok: false, configured: false, error: 'URI Session Pooler belum diisi.' };
  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    return { ok: false, configured: true, error: 'Format URI Postgres Session Pooler tidak valid.' };
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return { ok: false, configured: true, error: 'Skema URI harus postgres:// atau postgresql://.' };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!/^([a-z0-9-]+\.)?pooler\.supabase\.com$/.test(host) && !/^db\.[a-z0-9-]+\.supabase\.co$/.test(host)) {
    return { ok: false, configured: true, error: 'Host harus mengarah ke Supabase Session Pooler (*.pooler.supabase.com) atau db.*.supabase.co.' };
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (port !== 5432 && port !== 6543) {
    return { ok: false, configured: true, error: 'Port pooler Supabase yang didukung adalah 5432 (Session) atau 6543 (Transaction).' };
  }
  const user = decodeURIComponent(parsed.username || '');
  const database = decodeURIComponent((parsed.pathname || '/postgres').replace(/^\//, '') || 'postgres');
  return {
    ok: true,
    configured: true,
    host,
    port,
    user: user ? `${user.slice(0, 6)}…` : '',
    database,
    isSessionPooler: port === 5432 && host.includes('pooler.supabase.com')
  };
}

async function fetchJsonWithTimeout(url, options, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      signal: controller.signal,
      redirect: 'manual'
    });
    const text = await resp.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) {}
    return { ok: resp.ok, status: resp.status, json, rawLength: text.length };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.message ? err.message : 'Timeout / jaringan gagal.' };
  } finally {
    clearTimeout(timer);
  }
}

async function probeSupabaseSide(cfg, pat) {
  const checked = validateSupabaseOrigin(cfg && cfg.url);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  const anonKey = String((cfg && cfg.anonKey) || '').trim();
  const serviceKey = String((cfg && cfg.serviceRoleKey) || '').trim();
  const pooler = isValidSessionPoolerUri(cfg && cfg.poolerUri);

  const restHeaders = { Accept: 'application/json' };
  const activeKey = serviceKey || anonKey;
  if (activeKey) {
    restHeaders.apikey = activeKey;
    restHeaders.Authorization = `Bearer ${activeKey}`;
  }

  const restProbe = activeKey
    ? await fetchJsonWithTimeout(`${checked.origin}/rest/v1/`, { method: 'GET', headers: restHeaders })
    : { ok: false, status: 0, error: 'Anon/Service Key belum diisi.' };

  let tableCount = null;
  let rpcCount = null;
  if (restProbe.ok && restProbe.json && restProbe.json.paths && typeof restProbe.json.paths === 'object') {
    const paths = Object.keys(restProbe.json.paths);
    tableCount = paths.filter((p) => p !== '/' && !p.startsWith('/rpc/')).length;
    rpcCount = paths.filter((p) => p.startsWith('/rpc/')).length;
  }

  let storageProbe = { ok: false, skipped: true, reason: 'Service Role Key belum diisi' };
  if (serviceKey) {
    const st = await fetchJsonWithTimeout(`${checked.origin}/storage/v1/bucket`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`
      }
    });
    const buckets = Array.isArray(st.json) ? st.json.map((b) => ({ id: b.id, name: b.name, public: !!b.public })) : [];
    storageProbe = {
      ok: st.ok && Array.isArray(st.json),
      status: st.status,
      bucketCount: buckets.length,
      buckets,
      error: st.ok ? null : (st.error || (st.json && st.json.message) || `HTTP ${st.status}`)
    };
  }

  let functionsProbe = { ok: false, skipped: true, reason: 'PAT Supabase belum diisi' };
  const cleanPat = String(pat || (cfg && cfg.pat) || '').trim();
  if (cleanPat) {
    const mgmt = await fetchJsonWithTimeout(`https://api.supabase.com/v1/projects/${encodeURIComponent(checked.projectRef)}/functions`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${cleanPat}`
      }
    });
    const fns = Array.isArray(mgmt.json)
      ? mgmt.json.map((f) => ({ slug: f.slug, name: f.name, status: f.status, verify_jwt: !!f.verify_jwt }))
      : [];
    functionsProbe = {
      ok: mgmt.ok && Array.isArray(mgmt.json),
      status: mgmt.status,
      functionCount: fns.length,
      functions: fns,
      error: mgmt.ok ? null : (mgmt.error || (mgmt.json && mgmt.json.message) || `HTTP ${mgmt.status}`)
    };
  }

  const summaryParts = [];
  if (restProbe.ok) {
    summaryParts.push(`REST OK (${tableCount != null ? `${tableCount} tabel` : 'terhubung'}, ${rpcCount != null ? `${rpcCount} RPC` : '0 RPC'})`);
  } else {
    summaryParts.push(`REST gagal (${restProbe.error || `HTTP ${restProbe.status}`})`);
  }
  if (!storageProbe.skipped) {
    summaryParts.push(storageProbe.ok ? `Storage OK (${storageProbe.bucketCount} bucket)` : `Storage gagal (${storageProbe.error})`);
  }
  if (!functionsProbe.skipped) {
    summaryParts.push(functionsProbe.ok ? `Edge Functions OK (${functionsProbe.functionCount})` : `PAT/Edge gagal (${functionsProbe.error})`);
  }
  if (pooler.configured) {
    summaryParts.push(pooler.ok ? `Pooler ${pooler.isSessionPooler ? 'Session :5432 OK' : `:${pooler.port} valid`}` : `Pooler invalid (${pooler.error})`);
  }

  return {
    ok: restProbe.ok && (!pooler.configured || pooler.ok) && (storageProbe.skipped || storageProbe.ok) && (functionsProbe.skipped || functionsProbe.ok),
    origin: checked.origin,
    projectRef: checked.projectRef,
    summary: summaryParts.join(' · '),
    rest: {
      ok: restProbe.ok,
      status: restProbe.status,
      tableCount,
      rpcCount,
      error: restProbe.ok ? null : (restProbe.error || (restProbe.json && restProbe.json.message) || `HTTP ${restProbe.status}`)
    },
    storage: storageProbe,
    functions: functionsProbe,
    pooler
  };
}

app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  const reqPath = decodeURIComponent(req.path || '');
  if (/^\/(?:database|tests|\.git|\.aistudio)(?:\/|$)/i.test(reqPath)
      || /^\/(?:PROGRESS_ANALYSIS\.md|AI_CONTEXT)/i.test(reqPath)) {
    return res.status(404).end();
  }
  next();
});

app.post('/api/migration/probe', async (req, res) => {
  try {
    const body = (req && req.body && typeof req.body === 'object') ? req.body : {};
    const side = body.side === 'target' ? 'target' : (body.side === 'source' ? 'source' : null);
    const flatCfg = body.supabaseUrl ? {
      url: body.supabaseUrl,
      anonKey: body.anonKey,
      serviceRoleKey: body.serviceRoleKey,
      poolerUri: body.poolerUri,
      pat: body.pat
    } : null;

    const sourceCfg = body.source || (side === 'source' || (!side && flatCfg) ? flatCfg : null);
    const targetCfg = body.target || (side === 'target' ? flatCfg : null);
    const sourcePat = body.sourcePat || (sourceCfg && sourceCfg.pat) || '';
    const targetPat = body.targetPat || (targetCfg && targetCfg.pat) || sourcePat || '';

    const sourceResult = (sourceCfg && String(sourceCfg.url || '').trim())
      ? await probeSupabaseSide(sourceCfg, sourcePat)
      : (side === 'source' ? await probeSupabaseSide(sourceCfg || {}, sourcePat) : null);
    const targetResult = (targetCfg && String(targetCfg.url || '').trim())
      ? await probeSupabaseSide(targetCfg, targetPat)
      : (side === 'target' ? await probeSupabaseSide(targetCfg || {}, targetPat) : null);

    if (!sourceResult && !targetResult) {
      return res.status(400).json({ ok: false, error: 'URL Supabase wajib diisi.' });
    }
    if (side === 'source' && sourceResult && !sourceResult.ok && /HTTPS|valid|wajib/i.test(String(sourceResult.error || ''))) {
      return res.status(400).json({ ok: false, error: sourceResult.error, source: sourceResult });
    }
    if (side === 'target' && targetResult && !targetResult.ok && /HTTPS|valid|wajib/i.test(String(targetResult.error || ''))) {
      return res.status(400).json({ ok: false, error: targetResult.error, target: targetResult });
    }

    const activeRes = side === 'target' ? targetResult : (sourceResult || targetResult);
    return res.json({
      ok: (!sourceResult || sourceResult.ok) && (!targetResult || targetResult.ok),
      mode: 'light_readonly_probe',
      checkedAt: new Date().toISOString(),
      summary: (activeRes && (activeRes.summary || activeRes.error)) || '',
      source: sourceResult,
      target: targetResult
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err && err.message ? err.message : 'Gagal menjalankan test ringan.'
    });
  }
});

app.use(express.static(__dirname, {
  setHeaders(res, filePath) {
    const base = path.basename(filePath);
    if (base === 'sw.js' || base === 'index.html' || base === 'manifest.webmanifest') {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (base === 'manifest.webmanifest') {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
  }
}));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    console.log(`ReHolz HRIS server listening on http://${HOST}:${PORT}`);
  });
}

module.exports = {
  app,
  validateSupabaseOrigin,
  isValidSessionPoolerUri,
  probeSupabaseSide
};
