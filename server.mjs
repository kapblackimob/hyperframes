// HyperFrames render service for KAP Black
// Endpoints:
//   GET  /health           — healthcheck
//   POST /render           — recebe { html, assets?, fps?, quality?, workers? } → retorna MP4 binário
//   POST /render-to-minio  — renderiza + faz upload pra MinIO → retorna { url }

import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes, createHash, createHmac } from 'node:crypto';

const execFileP = promisify(execFile);

const app = express();
app.use(express.json({ limit: '100mb' }));

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.API_KEY;
const MAX_DURATION_MS = parseInt(process.env.MAX_DURATION_MS || '600000', 10);

// Auth middleware
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (!API_KEY) return next();
  const auth = req.headers.authorization || '';
  if (auth === `Bearer ${API_KEY}`) return next();
  res.status(401).json({ error: 'unauthorized' });
});

// Healthcheck
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'kap-hyperframes-render', port: PORT });
});

// Core render
async function renderHtml({ html, assets = {}, fps = 30, quality = 'standard', workers = 'auto' }) {
  if (!html || typeof html !== 'string') {
    throw new Error('missing or invalid "html" field');
  }

  const id = randomBytes(8).toString('hex');
  const workDir = await mkdtemp(join(tmpdir(), `hf-${id}-`));
  const inputPath = join(workDir, 'index.html');
  const outputPath = join(workDir, `output-${id}.mp4`);

  try {
    await writeFile(inputPath, html, 'utf8');

    for (const [relPath, payload] of Object.entries(assets)) {
      if (relPath.includes('..')) throw new Error('invalid asset path');
      const assetPath = join(workDir, relPath);
      await mkdir(dirname(assetPath), { recursive: true });
      const buf = typeof payload === 'string'
        ? Buffer.from(payload, 'base64')
        : Buffer.from(payload);
      await writeFile(assetPath, buf);
    }

    const args = [
      'hyperframes', 'render',
      workDir,
      '--output', outputPath,
      '--workers', '1',
      '--quality', String(quality),
      '--fps', String(fps),
    ];

    const startedAt = Date.now();
    const { stdout, stderr } = await execFileP('npx', args, {
      cwd: workDir,
      timeout: MAX_DURATION_MS,
      maxBuffer: 50 * 1024 * 1024,
    });

    const mp4 = await readFile(outputPath);
    return {
      mp4,
      id,
      durationMs: Date.now() - startedAt,
      size: mp4.length,
      stdout: stdout.slice(-2000),
      stderr: stderr.slice(-2000),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// POST /render
app.post('/render', async (req, res) => {
  try {
    const result = await renderHtml(req.body || {});
    res.set('Content-Type', 'video/mp4');
    res.set('Content-Disposition', `attachment; filename="render-${result.id}.mp4"`);
    res.set('X-Render-Duration-Ms', String(result.durationMs));
    res.set('X-Render-Id', result.id);
    res.send(result.mp4);
  } catch (err) {
    console.error('[render] error:', err);
    res.status(500).json({
      error: err.message,
      stderr: err.stderr?.toString?.().slice(-2000),
    });
  }
});

// POST /render-to-minio
app.post('/render-to-minio', async (req, res) => {
  const { bucket = process.env.MINIO_BUCKET, keyPrefix = 'renders', ...renderOpts } = req.body || {};
  if (!process.env.MINIO_ENDPOINT) {
    return res.status(501).json({ error: 'MinIO not configured' });
  }

  try {
    const result = await renderHtml(renderOpts);
    const dateStr = new Date().toISOString().slice(0, 10);
    const objectKey = `${keyPrefix}/${dateStr}/${result.id}.mp4`;
    const publicUrl = await uploadToMinio({
      buffer: result.mp4,
      bucket,
      objectKey,
      contentType: 'video/mp4',
    });

    res.json({
      id: result.id,
      url: publicUrl,
      size: result.size,
      durationMs: result.durationMs,
    });
  } catch (err) {
    console.error('[render-to-minio] error:', err);
    res.status(500).json({ error: err.message });
  }
});

// MinIO upload (S3 SigV4 path-style)
async function uploadToMinio({ buffer, bucket, objectKey, contentType }) {
  const endpoint = process.env.MINIO_ENDPOINT;
  const accessKey = process.env.MINIO_ACCESS_KEY;
  const secretKey = process.env.MINIO_SECRET_KEY;
  const region = process.env.MINIO_REGION || 'us-east-1';
  const publicBase = process.env.MINIO_PUBLIC_BASE_URL || endpoint;

  const endpointUrl = new URL(endpoint);
  const host = endpointUrl.host;
  const path = `/${bucket}/${objectKey}`;
  const fullUrl = `${endpoint.replace(/\/$/, '')}${path}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const dateStamp = amzDate.slice(0, 8);

  const payloadHash = createHash('sha256').update(buffer).digest('hex');

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  console.log(`[minio] PUT ${fullUrl}`);

  const response = await fetch(fullUrl, {
    method: 'PUT',
    headers: {
      'Authorization': authHeader,
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      'Content-Length': String(buffer.length),
      'Host': host,
    },
    body: buffer,
  });

  if (!response.ok) {
    const txt = await response.text();
    throw new Error(`MinIO upload failed (${response.status}): ${txt.slice(0, 500)}`);
  }

  const publicBaseClean = publicBase.replace(/\/$/, '');
  return `${publicBaseClean}/${bucket}/${objectKey}`;
}

// Start
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[kap-hyperframes] listening on :${PORT}`);
  console.log(`[kap-hyperframes] API_KEY auth: ${API_KEY ? 'enabled' : 'DISABLED'}`);
  console.log(`[kap-hyperframes] MinIO: ${process.env.MINIO_ENDPOINT ? 'configured' : 'not configured'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[kap-hyperframes] received ${sig}, shutting down`);
    process.exit(0);
  });
}