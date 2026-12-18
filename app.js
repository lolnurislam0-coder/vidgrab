const urlInput = document.getElementById('urlInput');
const clearBtn = document.getElementById('clearBtn');
const pasteBtn = document.getElementById('pasteBtn');
const inspectBtn = document.getElementById('inspectBtn');
const downloadBtn = document.getElementById('downloadBtn');
const downloadForm = document.getElementById('downloadForm');
const previewCard = document.getElementById('previewCard');
const jobsList = document.getElementById('jobsList');
const emptyState = document.getElementById('emptyState');
const jobsCount = document.getElementById('jobsCount');
const connectionBadge = document.getElementById('connectionBadge');
const autoSaveToggle = document.getElementById('autoSaveToggle');
const playerModal = document.getElementById('playerModal');
const playerTitle = document.getElementById('playerTitle');
const playerBody = document.getElementById('playerBody');
const closeModalBtn = document.getElementById('closeModalBtn');
const toastContainer = document.getElementById('toastContainer');
const qualityPills = Array.from(document.querySelectorAll('.quality-pill'));
const serverBtn = document.getElementById('serverBtn');
const serverConfigCard = document.getElementById('serverConfigCard');
const serverForm = document.getElementById('serverForm');
const serverUrlInput = document.getElementById('serverUrlInput');
const resetServerBtn = document.getElementById('resetServerBtn');

const STORAGE_SERVER_KEY = 'vidgrab_server_url';
const queryServer = new URLSearchParams(window.location.search).get('server');
if (queryServer) {
  localStorage.setItem(STORAGE_SERVER_KEY, queryServer.replace(/\/+$/, ''));
}

const isStaticHost = window.location.hostname.endsWith('github.io');
let apiBase = (localStorage.getItem(STORAGE_SERVER_KEY) || '').replace(/\/+$/, '');
serverUrlInput.value = apiBase;
if (isStaticHost && !apiBase) {
  serverConfigCard.classList.remove('hidden');
}

function apiUrl(p) {
  return `${apiBase}${p}`;
}

let backendConnected = false;
let sseSource = null;

function isDirectMediaUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return /\.(mp4|webm|mov|m4v|mp3|m4a|ogg)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function safeFetchJson(url, options) {
  const res = await fetch(url, options);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    throw new Error('Сервер VidGrab не подключён. Укажите адрес работающего сервера в панели «Сервер».');
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка запроса к серверу');
  }
  return data;
}
let selectedQuality = 'best';
let inspectedInfo = null;
let inspectedUrl = '';
const jobsMap = new Map();
const autoDownloadedIds = new Set();
const sessionJobIds = new Set();

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function triggerBrowserDownload(jobId) {
  const link = document.createElement('a');
  link.href = apiUrl(`/api/files/${encodeURIComponent(jobId)}/download`);
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function syncClearBtn() {
  clearBtn.classList.toggle('hidden', !urlInput.value.trim());
}

urlInput.addEventListener('input', () => {
  syncClearBtn();
  if (urlInput.value.trim() !== inspectedUrl) {
    previewCard.classList.add('hidden');
    inspectedInfo = null;
  }
});

clearBtn.addEventListener('click', () => {
  urlInput.value = '';
  inspectedInfo = null;
  inspectedUrl = '';
  previewCard.classList.add('hidden');
  syncClearBtn();
  urlInput.focus();
});

pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text && text.trim()) {
      urlInput.value = text.trim();
      syncClearBtn();
      showToast('Ссылка вставлена', 'success');
    } else {
      showToast('Буфер обмена пуст', 'error');
    }
  } catch {
    urlInput.focus();
    showToast('Нажмите и вставьте ссылку вручную', 'info');
  }
});

qualityPills.forEach((pill) => {
  pill.addEventListener('click', () => {
    qualityPills.forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    selectedQuality = pill.dataset.quality || 'best';
  });
});

function renderPreview(info, url) {
  const formatsHtml = (info.formats || [])
    .map((f) => {
      const sizeText = f.size ? `<span class="format-chip-size">${escapeHtml(formatBytes(f.size))}</span>` : '';
      return `
        <button type="button" class="format-chip-btn" data-format-id="${escapeHtml(f.formatId)}">
          <span>${escapeHtml(f.label)}</span>
          ${sizeText}
        </button>
      `;
    })
    .join('');

  const thumbContent = info.thumbnail
    ? `<img src="${escapeHtml(info.thumbnail)}" alt="" loading="lazy" />`
    : `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect width="18" height="14" x="3" y="5" rx="3"/><path d="m10 9 5 3-5 3Z"/></svg>`;

  const durationHtml = info.durationText
    ? `<span class="duration-badge">${escapeHtml(info.durationText)}</span>`
    : '';

  previewCard.innerHTML = `
    <div class="preview-layout">
      <div class="thumb-box">
        ${thumbContent}
        ${durationHtml}
      </div>
      <div class="preview-info">
        <h3>${escapeHtml(info.title)}</h3>
        <div class="preview-meta">
          ${info.extractor ? `<span class="tag-badge">${escapeHtml(info.extractor)}</span>` : ''}
          ${info.uploader ? `<span>${escapeHtml(info.uploader)}</span>` : ''}
        </div>
        <div class="format-chips">
          ${formatsHtml}
          <button type="button" class="format-chip-btn" data-quality-override="audio">
            <span>Только аудио (MP3)</span>
          </button>
        </div>
      </div>
    </div>
  `;

  previewCard.querySelectorAll('[data-format-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      startDownload(url, selectedQuality, btn.dataset.formatId, info);
    });
  });

  const audioBtn = previewCard.querySelector('[data-quality-override="audio"]');
  if (audioBtn) {
    audioBtn.addEventListener('click', () => {
      startDownload(url, 'audio', null, info);
    });
  }

  previewCard.classList.remove('hidden');
}

inspectBtn.addEventListener('click', async () => {
  const url = urlInput.value.trim();
  if (!url) {
    showToast('Сначала вставьте ссылку на видео', 'error');
    urlInput.focus();
    return;
  }

  const origHtml = inspectBtn.innerHTML;
  inspectBtn.disabled = true;
  inspectBtn.innerHTML = '<span class="spinner"></span><span>Анализ...</span>';

  try {
    if (!backendConnected && isStaticHost && !apiBase) {
      serverConfigCard.classList.remove('hidden');
      if (isDirectMediaUrl(url)) {
        const ext = new URL(url).pathname.split('.').pop()?.toLowerCase() || 'mp4';
        const info = {
          title: decodeURIComponent(new URL(url).pathname.split('/').pop() || 'Видео'),
          uploader: new URL(url).hostname,
          extractor: 'Прямая ссылка',
          formats: [{ formatId: 'direct', label: ext.toUpperCase(), ext, size: 0 }]
        };
        inspectedInfo = info;
        inspectedUrl = url;
        renderPreview(info, url);
        return;
      }
      throw new Error('Для анализа ссылок с YouTube/TikTok/Instagram подключите сервер VidGrab в панели выше.');
    }

    const data = await safeFetchJson(apiUrl('/api/info'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    inspectedInfo = data;
    inspectedUrl = url;
    renderPreview(data, url);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    inspectBtn.disabled = false;
    inspectBtn.innerHTML = origHtml;
  }
});

async function startDownload(url, quality, formatId = null, meta = null) {
  if (!url) return;
  downloadBtn.disabled = true;
  try {
    if (!backendConnected && isStaticHost && !apiBase) {
      if (isDirectMediaUrl(url)) {
        const parsed = new URL(url);
        const ext = parsed.pathname.split('.').pop()?.toLowerCase() || 'mp4';
        const title = decodeURIComponent(parsed.pathname.split('/').pop() || 'video').replace(/\.[^.]+$/, '');
        const job = {
          id: `direct-${Date.now()}`,
          url,
          quality,
          status: 'completed',
          stage: 'Прямая ссылка',
          progress: 100,
          title,
          uploader: parsed.hostname,
          extractor: 'Прямая ссылка',
          ext,
          directUrl: url,
          createdAt: Date.now()
        };
        jobsMap.set(job.id, job);
        renderJobs();
        showToast('Готово (прямая ссылка)', 'success');
        if (autoSaveToggle.checked) {
          const link = document.createElement('a');
          link.href = url;
          link.download = `${title}.${ext}`;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          document.body.appendChild(link);
          link.click();
          link.remove();
        }
        return;
      }
      serverConfigCard.classList.remove('hidden');
      throw new Error('Подключите сервер VidGrab (нажмите «Задеплоить на Render» или укажите URL сервера выше).');
    }

    const job = await safeFetchJson(apiUrl('/api/download'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, quality, formatId, meta })
    });

    sessionJobIds.add(job.id);
    jobsMap.set(job.id, job);
    renderJobs();
    showToast('Загрузка добавлена в очередь', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    downloadBtn.disabled = false;
  }
}

downloadForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();
  if (!url) {
    showToast('Вставьте ссылку на видео', 'error');
    return;
  }
  const meta = url === inspectedUrl ? inspectedInfo : null;
  startDownload(url, selectedQuality, null, meta);
});

function qualityLabel(q) {
  const map = { best: 'Лучшее', 1080: '1080p', 720: '720p', 480: '480p', audio: 'MP3' };
  return map[q] || q;
}

function openPlayer(job) {
  playerTitle.textContent = job.title || 'Предпросмотр';
  const streamUrl = job.directUrl || apiUrl(`/api/files/${encodeURIComponent(job.id)}/stream`);
  if (job.ext === 'mp3' || job.quality === 'audio') {
    playerBody.innerHTML = `<audio controls autoplay src="${streamUrl}"></audio>`;
  } else {
    playerBody.innerHTML = `<video controls autoplay playsinline src="${streamUrl}"></video>`;
  }
  playerModal.classList.remove('hidden');
}

function closePlayer() {
  playerModal.classList.add('hidden');
  playerBody.innerHTML = '';
}

closeModalBtn.addEventListener('click', closePlayer);
playerModal.addEventListener('click', (e) => {
  if (e.target === playerModal) closePlayer();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !playerModal.classList.contains('hidden')) closePlayer();
});

function renderJobs() {
  const sorted = Array.from(jobsMap.values()).sort((a, b) => b.createdAt - a.createdAt);
  jobsCount.textContent = String(sorted.length);
  emptyState.classList.toggle('hidden', sorted.length > 0);

  jobsList.innerHTML = sorted
    .map((job) => {
      const isActive = ['queued', 'fetching', 'downloading', 'processing'].includes(job.status);
      const isCompleted = job.status === 'completed';
      const isFailed = job.status === 'failed' || job.status === 'cancelled';

      const thumbHtml = job.thumbnail
        ? `<img src="${escapeHtml(job.thumbnail)}" alt="" loading="lazy" />`
        : `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect width="18" height="14" x="3" y="5" rx="3"/><path d="m10 9 5 3-5 3Z"/></svg>`;

      const durationBadge = job.durationText
        ? `<span class="duration-badge">${escapeHtml(job.durationText)}</span>`
        : '';

      const statusBadge = isCompleted
        ? `<span class="tag-badge success">Готово</span>`
        : isFailed
        ? `<span class="tag-badge error">${job.status === 'cancelled' ? 'Отменено' : 'Ошибка'}</span>`
        : `<span class="tag-badge">${escapeHtml(qualityLabel(job.quality))}</span>`;

      const sizeBadge = job.fileSize ? `<span>${escapeHtml(formatBytes(job.fileSize))}</span>` : '';
      const extBadge = job.ext ? `<span class="tag-badge">${escapeHtml(job.ext)}</span>` : '';

      let middleHtml = '';
      if (isActive) {
        const indeterminate = job.status === 'queued' || job.status === 'fetching' || job.status === 'processing';
        const pct = Math.round(job.progress || 0);
        const rightStat = [job.speed, job.eta ? `осталось ${job.eta}` : null].filter(Boolean).join(' • ') || `${pct}%`;
        middleHtml = `
          <div class="progress-wrap">
            <div class="progress-track">
              <div class="progress-fill ${indeterminate ? 'indeterminate' : ''}" style="width: ${pct}%"></div>
            </div>
            <div class="progress-stats">
              <span>${escapeHtml(job.stage || 'Обработка...')}</span>
              <span>${escapeHtml(indeterminate && job.status !== 'processing' ? '' : rightStat)}</span>
            </div>
          </div>
        `;
      } else if (isFailed && job.error) {
        middleHtml = `<div class="job-error-text">${escapeHtml(job.error)}</div>`;
      }

      let actionsHtml = '';
      if (isActive) {
        actionsHtml = `<button type="button" class="btn-sm danger" data-action="cancel" data-id="${escapeHtml(job.id)}">Отмена</button>`;
      } else if (isCompleted) {
        const downloadHref = job.directUrl || apiUrl(`/api/files/${encodeURIComponent(job.id)}/download`);
        actionsHtml = `
          <a class="btn-sm primary" href="${escapeHtml(downloadHref)}" download ${job.directUrl ? 'target="_blank" rel="noopener noreferrer"' : ''}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>
            Сохранить файл
          </a>
          <button type="button" class="btn-sm" data-action="play" data-id="${escapeHtml(job.id)}">Смотреть</button>
          <button type="button" class="btn-sm danger" data-action="delete" data-id="${escapeHtml(job.id)}">Удалить</button>
        `;
      } else {
        actionsHtml = `
          <button type="button" class="btn-sm" data-action="retry" data-id="${escapeHtml(job.id)}">Повторить</button>
          <button type="button" class="btn-sm danger" data-action="delete" data-id="${escapeHtml(job.id)}">Удалить</button>
        `;
      }

      return `
        <article class="job-card glass-panel" data-job-id="${escapeHtml(job.id)}">
          <div class="job-thumb">
            ${thumbHtml}
            ${durationBadge}
          </div>
          <div class="job-body">
            <div class="job-top">
              <div class="job-title">${escapeHtml(job.title || job.url)}</div>
              ${statusBadge}
            </div>
            <div class="job-meta-row">
              ${job.extractor ? `<span>${escapeHtml(job.extractor)}</span>` : ''}
              ${job.uploader ? `<span>• ${escapeHtml(job.uploader)}</span>` : ''}
              ${extBadge}
              ${sizeBadge}
            </div>
            ${middleHtml}
            <div class="job-actions">${actionsHtml}</div>
          </div>
        </article>
      `;
    })
    .join('');
}

jobsList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  const job = jobsMap.get(id);
  if (!job) return;

  if (action === 'play') {
    openPlayer(job);
  } else if (action === 'cancel') {
    await fetch(apiUrl(`/api/jobs/${encodeURIComponent(id)}/cancel`), { method: 'POST' });
    showToast('Загрузка отменена', 'info');
  } else if (action === 'delete') {
    if (!job.directUrl) {
      await fetch(apiUrl(`/api/files/${encodeURIComponent(id)}`), { method: 'DELETE' });
    }
    jobsMap.delete(id);
    renderJobs();
  } else if (action === 'retry') {
    startDownload(job.url, job.quality, job.formatId);
  }
});

serverBtn.addEventListener('click', () => {
  serverConfigCard.classList.toggle('hidden');
});

serverForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const next = serverUrlInput.value.trim().replace(/\/+$/, '');
  apiBase = next;
  if (next) {
    localStorage.setItem(STORAGE_SERVER_KEY, next);
  } else {
    localStorage.removeItem(STORAGE_SERVER_KEY);
  }
  connectSSE();
  showToast('Адрес сервера обновлён', 'success');
});

resetServerBtn.addEventListener('click', () => {
  apiBase = '';
  serverUrlInput.value = '';
  localStorage.removeItem(STORAGE_SERVER_KEY);
  connectSSE();
  showToast('Адрес сервера сброшен', 'info');
});

function connectSSE() {
  if (sseSource) {
    sseSource.close();
    sseSource = null;
  }

  if (isStaticHost && !apiBase) {
    backendConnected = false;
    connectionBadge.classList.remove('online');
    connectionBadge.querySelector('.status-text').textContent = 'Нужен сервер';
    serverConfigCard.classList.remove('hidden');
    return;
  }

  const es = new EventSource(apiUrl('/api/events'));
  sseSource = es;

  es.onopen = () => {
    backendConnected = true;
    connectionBadge.classList.add('online');
    connectionBadge.querySelector('.status-text').textContent = 'Готов к работе';
    if (isStaticHost) {
      serverConfigCard.classList.add('hidden');
    }
  };

  es.onerror = () => {
    backendConnected = false;
    connectionBadge.classList.remove('online');
    connectionBadge.querySelector('.status-text').textContent =
      isStaticHost && !apiBase ? 'Нужен сервер' : 'Переподключение...';
    if (isStaticHost) {
      serverConfigCard.classList.remove('hidden');
    }
  };

  es.addEventListener('init', (e) => {
    const list = JSON.parse(e.data);
    jobsMap.clear();
    for (const job of list) jobsMap.set(job.id, job);
    renderJobs();
  });

  es.addEventListener('job', (e) => {
    const job = JSON.parse(e.data);
    const prev = jobsMap.get(job.id);
    jobsMap.set(job.id, job);
    renderJobs();

    if (
      job.status === 'completed' &&
      prev?.status !== 'completed' &&
      sessionJobIds.has(job.id) &&
      !autoDownloadedIds.has(job.id)
    ) {
      autoDownloadedIds.add(job.id);
      showToast(`Готово: ${job.title || 'Видео'}`, 'success');
      if (autoSaveToggle.checked) {
        triggerBrowserDownload(job.id);
      }
    }
  });

  es.addEventListener('deleted', (e) => {
    const { id } = JSON.parse(e.data);
    jobsMap.delete(id);
    renderJobs();
  });
}

connectSSE();
