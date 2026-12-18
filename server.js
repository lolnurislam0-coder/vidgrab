import express from 'express';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const HISTORY_FILE = path.join(DOWNLOADS_DIR, 'history.json');
const VENV_YTDLP = path.join(__dirname, '.venv', 'bin', 'yt-dlp');
const YTDLP_BIN = fs.existsSync(VENV_YTDLP) ? VENV_YTDLP : 'yt-dlp';

await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });

const app = express();
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** @type {Map<string, any>} */
const jobs = new Map();
/** @type {Map<string, import('node:child_process').ChildProcess>} */
const activeProcesses = new Map();
/** @type {Set<import('express').Response>} */
const sseClients = new Set();

function isValidHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeFilename(name, fallback = 'video') {
  const cleaned = String(name || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function serializeJob(job) {
  return {
    id: job.id,
    url: job.url,
    quality: job.quality,
    formatId: job.formatId || null,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    speed: job.speed,
    eta: job.eta,
    title: job.title,
    uploader: job.uploader,
    thumbnail: job.thumbnail,
    duration: job.duration,
    durationText: job.durationText,
    extractor: job.extractor,
    ext: job.ext,
    fileSize: job.fileSize,
    filename: job.filename,
    error: job.error,
    createdAt: job.createdAt,
    completedAt: job.completedAt
  };
}

function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function loadHistory() {
  try {
    const raw = await fsp.readFile(HISTORY_FILE, 'utf8');
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item?.id) continue;
      if (item.diskFile) {
        const diskPath = path.join(DOWNLOADS_DIR, item.diskFile);
        if (!fs.existsSync(diskPath) && item.status === 'completed') {
          continue;
        }
      }
      if (['queued', 'fetching', 'downloading', 'processing'].includes(item.status)) {
        item.status = 'failed';
        item.error = 'Загрузка прервана из-за перезапуска сервера';
      }
      jobs.set(item.id, item);
    }
  } catch {
    // No existing history yet
  }
}

let persistTimer = null;
function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    try {
      const list = Array.from(jobs.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100);
      await fsp.writeFile(HISTORY_FILE, JSON.stringify(list, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to persist history:', err);
    }
  }, 250);
}

await loadHistory();

function runCommandJson(args, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_BIN, args, { shell: false });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('Превышено время ожидания ответа от сайта'));
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const cleanErr = stderr
          .split('\n')
          .filter((l) => l.includes('ERROR:'))
          .pop()
          ?.replace(/^ERROR:\s*/, '')
          .trim();
        return reject(new Error(cleanErr || stderr.trim() || `yt-dlp exited with code ${code}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('Не удалось разобрать информацию о видео'));
      }
    });
  });
}

function extractFormatsSummary(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const seenHeights = new Map();
  for (const f of formats) {
    if (!f.vcodec || f.vcodec === 'none') continue;
    const height = Number(f.height);
    if (!height || height < 144) continue;
    const existing = seenHeights.get(height);
    const size = f.filesize || f.filesize_approx || 0;
    const score = (f.ext === 'mp4' ? 10 : 0) + (f.acodec && f.acodec !== 'none' ? 5 : 0);
    if (!existing || score > existing.score || (score === existing.score && size > existing.size)) {
      seenHeights.set(height, {
        formatId: f.format_id,
        height,
        label: `${height}p${f.fps >= 50 ? ` ${Math.round(f.fps)}fps` : ''}`,
        ext: f.ext || 'mp4',
        size,
        score
      });
    }
  }
  return Array.from(seenHeights.values())
    .sort((a, b) => b.height - a.height)
    .slice(0, 6)
    .map(({ formatId, height, label, ext, size }) => ({ formatId, height, label, ext, size }));
}

function buildQualityArgs(quality, formatId) {
  if (formatId && /^[a-zA-Z0-9+_-]+$/.test(formatId)) {
    return ['-f', `${formatId}+ba[ext=m4a]/${formatId}+ba/${formatId}/b`, '--merge-output-format', 'mp4'];
  }
  switch (quality) {
    case '1080':
      return ['-f', 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b', '--merge-output-format', 'mp4'];
    case '720':
      return ['-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b', '--merge-output-format', 'mp4'];
    case '480':
      return ['-f', 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/bv*[height<=480]+ba/b[height<=480]/b', '--merge-output-format', 'mp4'];
    case 'audio':
      return ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];
    case 'best':
    default:
      return ['-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4'];
  }
}

async function findDownloadedFile(id) {
  const files = await fsp.readdir(DOWNLOADS_DIR);
  const match = files.find((name) => name.startsWith(`${id}.`) && !name.endsWith('.part') && !name.endsWith('.ytdl'));
  return match || null;
}

async function processJob(job) {
  const updateAndEmit = () => {
    schedulePersist();
    broadcast('job', serializeJob(job));
  };

  try {
    if (!job.title) {
      job.status = 'fetching';
      job.stage = 'Получение информации о видео...';
      updateAndEmit();

      try {
        const info = await runCommandJson([
          '--dump-single-json',
          '--no-playlist',
          '--no-warnings',
          '--socket-timeout', '15',
          job.url
        ]);
        if (job.status === 'cancelled') return;
        job.title = info.title || info.fulltitle || 'Видео';
        job.uploader = info.uploader || info.channel || info.extractor_key || '';
        job.thumbnail = info.thumbnail || null;
        job.duration = Number(info.duration) || null;
        job.durationText = formatDuration(job.duration);
        job.extractor = info.extractor_key || info.extractor || '';
      } catch {
        job.title = job.title || 'Видео';
      }
    }

    if (job.status === 'cancelled') return;

    job.status = 'downloading';
    job.stage = 'Загрузка...';
    job.progress = 0;
    updateAndEmit();

    const outputTemplate = path.join(DOWNLOADS_DIR, `${job.id}.%(ext)s`);
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--progress-template',
      'download:VGPROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
      ...buildQualityArgs(job.quality, job.formatId),
      '-o',
      outputTemplate,
      job.url
    ];

    await new Promise((resolve, reject) => {
      const proc = spawn(YTDLP_BIN, args, { shell: false });
      activeProcesses.set(job.id, proc);

      let stderrBuf = '';
      let stdoutBuf = '';
      let lastEmit = 0;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        if (trimmed.startsWith('VGPROG|')) {
          const [, pctRaw, speedRaw, etaRaw] = trimmed.split('|');
          const pctNum = parseFloat(String(pctRaw || '').replace('%', '').trim());
          if (Number.isFinite(pctNum)) {
            job.progress = Math.min(99, Math.max(0, pctNum));
          }
          job.speed = speedRaw && speedRaw !== 'NA' ? speedRaw.trim() : null;
          job.eta = etaRaw && etaRaw !== 'NA' ? etaRaw.trim() : null;
          job.stage = 'Загрузка видео...';
          const now = Date.now();
          if (now - lastEmit >= 200) {
            lastEmit = now;
            broadcast('job', serializeJob(job));
          }
        } else if (trimmed.includes('[Merger]') || trimmed.includes('[ExtractAudio]') || trimmed.includes('[ffmpeg]')) {
          job.status = 'processing';
          job.progress = 99;
          job.speed = null;
          job.eta = null;
          job.stage = job.quality === 'audio' ? 'Конвертация в MP3...' : 'Объединение видео и аудио...';
          broadcast('job', serializeJob(job));
        }
      };

      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const l of lines) handleLine(l);
      });

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderrBuf += text;
        for (const l of text.split(/\r?\n/)) {
          if (l.includes('VGPROG|') || l.includes('[Merger]') || l.includes('[ExtractAudio]')) {
            handleLine(l);
          }
        }
      });

      proc.on('error', (err) => {
        activeProcesses.delete(job.id);
        reject(err);
      });

      proc.on('close', (code) => {
        activeProcesses.delete(job.id);
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        if (job.status === 'cancelled') {
          return reject(new Error('Отменено пользователем'));
        }
        if (code !== 0) {
          const cleanErr = stderrBuf
            .split('\n')
            .filter((l) => l.includes('ERROR:'))
            .pop()
            ?.replace(/^ERROR:\s*/, '')
            .trim();
          return reject(new Error(cleanErr || `Ошибка загрузки (код ${code})`));
        }
        resolve();
      });
    });

    const diskFile = await findDownloadedFile(job.id);
    if (!diskFile) {
      throw new Error('Файл не найден после завершения загрузки');
    }

    const stat = await fsp.stat(path.join(DOWNLOADS_DIR, diskFile));
    const ext = path.extname(diskFile).slice(1) || (job.quality === 'audio' ? 'mp3' : 'mp4');

    job.diskFile = diskFile;
    job.ext = ext;
    job.fileSize = stat.size;
    job.filename = `${sanitizeFilename(job.title)}.${ext}`;
    job.progress = 100;
    job.speed = null;
    job.eta = null;
    job.status = 'completed';
    job.stage = 'Готово';
    job.completedAt = Date.now();
    updateAndEmit();
  } catch (err) {
    try {
      const files = await fsp.readdir(DOWNLOADS_DIR);
      await Promise.all(
        files
          .filter((name) => name.startsWith(`${job.id}.`))
          .map((name) => fsp.unlink(path.join(DOWNLOADS_DIR, name)).catch(() => {}))
      );
    } catch {
      // ignore cleanup error
    }

    if (job.status !== 'cancelled') {
      job.status = 'failed';
      job.stage = 'Ошибка';
      job.error = err?.message || 'Не удалось скачать видео';
    } else {
      job.stage = 'Отменено';
    }
    job.speed = null;
    job.eta = null;
    updateAndEmit();
  }
}

function sendJobFile(res, job, asAttachment) {
  if (!job || job.status !== 'completed' || !job.diskFile) {
    return res.status(404).json({ error: 'Файл не найден' });
  }
  const filePath = path.join(DOWNLOADS_DIR, job.diskFile);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Файл удален с диска' });
  }
  if (asAttachment) {
    const downloadName = job.filename || `video.${job.ext || 'mp4'}`;
    return res.download(filePath, downloadName, { dotfiles: 'allow' });
  }
  return res.sendFile(job.diskFile, { root: DOWNLOADS_DIR });
}

// SSE live updates endpoint
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  sseClients.add(res);
  const snapshot = Array.from(jobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(serializeJob);
  res.write(`event: init\ndata: ${JSON.stringify(snapshot)}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// Inspect video metadata without downloading
app.post('/api/info', async (req, res) => {
  const { url } = req.body || {};
  if (!isValidHttpUrl(url)) {
    return res.status(400).json({ error: 'Введите корректную ссылку (http:// или https://)' });
  }

  try {
    const info = await runCommandJson([
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout', '15',
      url.trim()
    ]);

    return res.json({
      title: info.title || info.fulltitle || 'Видео',
      uploader: info.uploader || info.channel || info.extractor_key || '',
      thumbnail: info.thumbnail || null,
      duration: Number(info.duration) || null,
      durationText: formatDuration(Number(info.duration)),
      extractor: info.extractor_key || info.extractor || '',
      formats: extractFormatsSummary(info)
    });
  } catch (err) {
    return res.status(422).json({ error: err?.message || 'Не удалось получить данные о видео' });
  }
});

// Start a new download job
app.post('/api/download', (req, res) => {
  const { url, quality = 'best', formatId = null, meta = null } = req.body || {};
  if (!isValidHttpUrl(url)) {
    return res.status(400).json({ error: 'Введите корректную ссылку (http:// или https://)' });
  }

  const allowedQualities = new Set(['best', '1080', '720', '480', 'audio']);
  const safeQuality = allowedQualities.has(quality) ? quality : 'best';
  const safeFormatId = typeof formatId === 'string' && /^[a-zA-Z0-9+_-]+$/.test(formatId) ? formatId : null;

  const id = crypto.randomUUID();
  const job = {
    id,
    url: url.trim(),
    quality: safeQuality,
    formatId: safeFormatId,
    status: 'queued',
    stage: 'Подготовка...',
    progress: 0,
    speed: null,
    eta: null,
    title: meta?.title ? String(meta.title).slice(0, 200) : null,
    uploader: meta?.uploader ? String(meta.uploader).slice(0, 120) : null,
    thumbnail: meta?.thumbnail && isValidHttpUrl(meta.thumbnail) ? meta.thumbnail : null,
    duration: Number.isFinite(meta?.duration) ? meta.duration : null,
    durationText: meta?.durationText || null,
    extractor: meta?.extractor ? String(meta.extractor).slice(0, 60) : null,
    ext: null,
    fileSize: null,
    filename: null,
    diskFile: null,
    error: null,
    createdAt: Date.now(),
    completedAt: null
  };

  jobs.set(id, job);
  schedulePersist();
  broadcast('job', serializeJob(job));

  processJob(job);

  return res.status(202).json(serializeJob(job));
});

// List jobs
app.get('/api/jobs', (_req, res) => {
  const list = Array.from(jobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(serializeJob);
  res.json(list);
});

// Cancel active job
app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Задача не найдена' });

  job.status = 'cancelled';
  job.stage = 'Отмена...';
  const proc = activeProcesses.get(job.id);
  if (proc) {
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (activeProcesses.has(job.id)) proc.kill('SIGKILL');
    }, 1500);
  }
  schedulePersist();
  broadcast('job', serializeJob(job));
  return res.json(serializeJob(job));
});

// Download completed file as attachment
app.get('/api/files/:id/download', (req, res) => {
  sendJobFile(res, jobs.get(req.params.id), true);
});

// Stream completed file for built-in media player (supports HTTP Range)
app.get('/api/files/:id/stream', (req, res) => {
  sendJobFile(res, jobs.get(req.params.id), false);
});

// Delete a job and its downloaded file
app.delete('/api/files/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Запись не найдена' });

  const proc = activeProcesses.get(job.id);
  if (proc) {
    job.status = 'cancelled';
    proc.kill('SIGKILL');
  }

  if (job.diskFile) {
    await fsp.unlink(path.join(DOWNLOADS_DIR, job.diskFile)).catch(() => {});
  }
  jobs.delete(job.id);
  schedulePersist();
  broadcast('deleted', { id: req.params.id });
  return res.json({ ok: true });
});

app.get('/api/health', async (_req, res) => {
  res.json({ ok: true, ytdlp: YTDLP_BIN });
});

app.listen(PORT, HOST, () => {
  console.log(`VidGrab server running at http://localhost:${PORT}`);
});
