/* ==========================================================================
   Swarg Social v4.0 — Frontend Engine
   Features: Secret AI QA Sandbox, @amar Owner Pro Panel, Instagram SVG Blue Tick,
   Overhauled Notifications w/ Live Badges, Mobile-First 100dvh Chat w/ Typing,
   Interactive Polls, Multi-Reactions, Double-Tap Like, Hashtags/Mentions,
   Private Accounts, Profile Cover Banners, Dark/Midnight/Light Themes.
   ========================================================================== */

let token = localStorage.getItem('token');
let currentUser = null;
let socket = null;
let currentView = 'feed';
let activeChat = null; // { type: 'private'|'group', id, chatId, user, group }
let cropper = null;
let croppedDpData = null;
let pendingPostMedia = [];
let pendingEditDp = null;
let pendingEditCover = null;
let pendingGroupCreateDp = null;
let pendingGroupEditDp = null;
let selectedGroupMembers = [];
let currentCommentPostId = null;
let currentEditPostId = null;
let currentStory = null;
let currentGroupSettingsId = null;

let onlineUserIds = new Set();
let bookmarkedPostIds = new Set();
let feedPage = 1;
let feedHasMore = true;
let activeTagFilter = '';
let unreadNotifCount = 0;
let unreadChatCount = 0;
let typingTimeout = null;
let isCurrentlyTyping = false;
let searchDebounce = null;
let memberSearchDebounce = null;
let ownerUsersCache = [];
let lastTapTime = 0;
let lastTapPostId = null;

const POST_REACTIONS = ['❤️', '😂', '🔥', '😮', '😢'];
const THEMES = ['dark', 'midnight', 'light'];
const THEME_LABELS = { dark: 'Dark', midnight: 'Midnight', light: 'Light' };

// ========== Official SVG Badges ==========
function getVerifiedBadgeSvg() {
  return `<span class="verified-badge-svg" title="Verified Account"><svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="#0095F6" d="M12 1.5l2.25 1.85 2.9-.35 1.15 2.68 2.68 1.15-.35 2.9L22.5 12l-1.85 2.25.35 2.9-2.68 1.15-1.15 2.68-2.9-.35L12 22.5l-2.25-1.85-2.9.35-1.15-2.68-2.68-1.15.35-2.9L1.5 12l1.85-2.25-.35-2.9 2.68-1.15 1.15-2.68 2.9.35L12 1.5z"/><path fill="#FFFFFF" d="M10.4 15.6l-3.1-3.1 1.35-1.35 1.75 1.75 4.85-4.85 1.35 1.35-6.2 6.2z"/></svg></span>`;
}

function getOwnerBadgeSvg() {
  return `<span class="owner-badge-svg" title="Owner of Swarg Social"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><defs><linearGradient id="swargGoldGrad" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#fde047"/><stop offset="50%" stop-color="#f59e0b"/><stop offset="100%" stop-color="#d97706"/></linearGradient></defs><path fill="url(#swargGoldGrad)" d="M3 18h18v2H3v-2zm0-2l2-9 4.5 4L12 5l2.5 6L19 7l2 9H3z"/></svg></span>`;
}

function renderBadges(user) {
  if (!user) return '';
  let html = '';
  if (user.verified || (user.username && user.username.toLowerCase() === 'amar')) {
    html += getVerifiedBadgeSvg();
  }
  if (user.ownerBadge || (user.username && user.username.toLowerCase() === 'amar')) {
    html += getOwnerBadgeSvg();
  }
  return html;
}

function isOwner() {
  return Boolean(currentUser && currentUser.username && currentUser.username.toLowerCase() === 'amar');
}

// ========== Utilities ==========
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPostText(text) {
  if (!text) return '';
  let safe = escapeHtml(text);
  safe = safe.replace(/(^|[^&\w])#([a-zA-Z0-9_]+)/g, '$1<span class="hashtag-link" onclick="event.stopPropagation(); filterByTag(\'$2\')">#$2</span>');
  safe = safe.replace(/(^|[^&\w.])@([a-zA-Z0-9_]+)/g, '$1<span class="mention-link" onclick="event.stopPropagation(); openProfileByUsername(\'$2\')">@$2</span>');
  return safe;
}

function timeAgo(dateInput) {
  if (!dateInput) return '';
  const diff = Math.floor((Date.now() - new Date(dateInput).getTime()) / 1000);
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  return new Date(dateInput).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function formatClock(dateInput) {
  if (!dateInput) return '';
  return new Date(dateInput).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getAvatarHtml(user, size = 40, extraClass = '') {
  const name = user?.name || user?.username || 'U';
  const initial = escapeHtml(name.trim().charAt(0).toUpperCase() || 'U');
  if (user?.profilePic) {
    return `<img src="${escapeHtml(user.profilePic)}" alt="${escapeHtml(name)}" class="${extraClass}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;flex-shrink:0;">`;
  }
  const fontSize = Math.max(12, Math.round(size * 0.42));
  return `<div class="default-avatar ${extraClass}" style="width:${size}px;height:${size}px;font-size:${fontSize}px;">${initial}</div>`;
}

function showLoading() {
  document.getElementById('loading')?.classList.remove('hidden');
}

function hideLoading() {
  document.getElementById('loading')?.classList.add('hidden');
}

function showToast(message, type = 'info', onClick = null) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  if (typeof onClick === 'function') {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => {
      onClick();
      el.remove();
    });
  }
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-10px)';
    el.style.transition = 'all 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

function showPopup(title, message, showCancel = false) {
  return new Promise((resolve) => {
    const modal = document.getElementById('popup-modal');
    const titleEl = document.getElementById('popup-title');
    const msgEl = document.getElementById('popup-message');
    const confirmBtn = document.getElementById('popup-confirm');
    const cancelBtn = document.getElementById('popup-cancel');
    const closeBtn = modal.querySelector('.close-popup');

    titleEl.textContent = title || 'Notification';
    msgEl.textContent = message || '';
    cancelBtn.classList.toggle('hidden', !showCancel);
    modal.classList.add('active');

    const cleanup = (result) => {
      modal.classList.remove('active');
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
      resolve(result);
    };

    confirmBtn.onclick = () => cleanup(true);
    cancelBtn.onclick = () => cleanup(false);
    closeBtn.onclick = () => cleanup(false);
  });
}

let _webpEncodeSupportedCache = null;

function detectWebpEncodeSupport() {
  if (_webpEncodeSupportedCache !== null) return Promise.resolve(_webpEncodeSupportedCache);
  return new Promise((resolve) => {
    try {
      const c = document.createElement('canvas');
      c.width = 1; c.height = 1;
      if (!c.toBlob) { _webpEncodeSupportedCache = false; return resolve(false); }
      c.toBlob((blob) => {
        _webpEncodeSupportedCache = !!(blob && blob.type === 'image/webp');
        resolve(_webpEncodeSupportedCache);
      }, 'image/webp', 0.8);
    } catch { _webpEncodeSupportedCache = false; resolve(false); }
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image data'));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

function canvasToBlobAsync(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    if (!canvas.toBlob) {
      try {
        const dataUrl = canvas.toDataURL(mimeType, quality);
        const bin = atob(dataUrl.split(',')[1]);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return resolve(new Blob([arr], { type: mimeType }));
      } catch (e) { return reject(e); }
    }
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Canvas encoding failed')), mimeType, quality);
  });
}

async function compressImageToBlob(file, maxWidth = 2048, quality = 0.88) {
  if (!file) throw new Error('No file selected');
  const MAX_SAFE_BYTES = 8.5 * 1024 * 1024;
  const isStandardWebImage = /^image\/(jpeg|jpg|png|webp)$/i.test(file.type || '');
  let source = null, origW = 0, origH = 0, objectUrl = null;
  try {
    if (typeof createImageBitmap === 'function') {
      try {
        source = file.size > 4 * 1024 * 1024
          ? await createImageBitmap(file, { resizeWidth: maxWidth, resizeQuality: 'high' })
          : await createImageBitmap(file);
        origW = source.width; origH = source.height;
      } catch { source = null; }
    }
    if (!source) {
      objectUrl = URL.createObjectURL(file);
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Unsupported or corrupted image'));
        img.src = objectUrl;
      });
      origW = source.naturalWidth || source.width;
      origH = source.naturalHeight || source.height;
    }
    if (isStandardWebImage && file.size <= 2 * 1024 * 1024 && Math.max(origW, origH) <= maxWidth) {
      return file;
    }
    const canWebp = await detectWebpEncodeSupport();
    const outMime = canWebp ? 'image/webp' : 'image/jpeg';
    let targetMax = Math.min(maxWidth, 3840);
    const qualities = [quality, Math.max(0.76, quality - 0.08), 0.70, 0.62];
    for (let s = 0; s < 3; s++) {
      let w = origW, h = origH;
      if (Math.max(w, h) > targetMax) {
        if (w >= h) { h = Math.max(1, Math.round((h * targetMax) / w)); w = targetMax; }
        else { w = Math.max(1, Math.round((w * targetMax) / h)); h = targetMax; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (outMime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(source, 0, 0, w, h);
      for (const q of qualities) {
        const blob = await canvasToBlobAsync(canvas, outMime, q);
        if (blob && blob.size <= MAX_SAFE_BYTES) return blob;
      }
      targetMax = Math.round(targetMax * 0.72);
    }
    throw new Error('Could not compress image under 10 MB');
  } finally {
    if (source && typeof source.close === 'function') { try { source.close(); } catch {} }
    if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch {} }
  }
}

async function compressImageFile(file, maxWidth = 2048, quality = 0.88) {
  const blob = await compressImageToBlob(file, maxWidth, quality);
  return blobToDataUrl(blob);
}

async function uploadFileDirectToCloudinary(fileOrBlob, { folder = 'swarg_social/messages', resourceType = 'auto', filename = '', onProgress = null } = {}) {
  const sign = await apiFetch('/api/upload/sign', {
    method: 'POST',
    body: JSON.stringify({ folder, resourceType })
  });
  if (!sign?.ok || !sign.cloudName || !sign.signature) {
    throw new Error(sign?.error || 'Could not initialize direct upload');
  }
  const endpointType = sign.resourceType || resourceType || 'auto';
  const uploadUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(sign.cloudName)}/${encodeURIComponent(endpointType)}/upload`;
  const formData = new FormData();
  formData.append('file', fileOrBlob, filename || fileOrBlob.name || (endpointType === 'video' ? 'video.mp4' : 'upload.webp'));
  formData.append('api_key', sign.apiKey);
  formData.append('timestamp', String(sign.timestamp));
  formData.append('signature', sign.signature);
  formData.append('folder', sign.folder);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', uploadUrl, true);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.ontimeout = () => reject(new Error('Upload timed out'));
    xhr.timeout = 180000;
    xhr.onload = () => {
      try {
        const res = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300 && res.secure_url) {
          if (typeof onProgress === 'function') onProgress(100);
          resolve({ url: res.secure_url, publicId: res.public_id || '', bytes: res.bytes || fileOrBlob.size || 0, resourceType: res.resource_type || endpointType });
        } else {
          reject(new Error(res?.error?.message || `Upload failed (${xhr.status})`));
        }
      } catch { reject(new Error(`Upload failed (${xhr.status})`)); }
    };
    xhr.send(formData);
  });
}


async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (!(options.body instanceof FormData) && !headers['Content-Type'] && options.body) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...options, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401 && token && !url.includes('/api/auth/login') && !url.includes('/api/auth/ai-test')) {
    logout(true);
    throw new Error(data.error || 'Session expired. Please login again.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ========== Theme Switcher ==========
function applyTheme(theme) {
  const valid = THEMES.includes(theme) ? theme : 'dark';
  document.body.classList.remove('theme-light', 'theme-midnight');
  if (valid === 'light') document.body.classList.add('theme-light');
  if (valid === 'midnight') document.body.classList.add('theme-midnight');
  localStorage.setItem('swarg_theme', valid);
  const label = document.getElementById('theme-label');
  if (label) label.textContent = THEME_LABELS[valid];
}

function cycleTheme() {
  const current = localStorage.getItem('swarg_theme') || 'dark';
  const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length];
  applyTheme(next);
  showToast(`Theme switched to ${THEME_LABELS[next]}`, 'success');
}

// ========== About & Legal Modals ==========
function showAbout() {
  document.getElementById('about-modal')?.classList.add('active');
}

function showLegalModal(type) {
  const modal = document.getElementById('legal-modal');
  const titleEl = document.getElementById('legal-modal-title');
  const bodyEl = document.getElementById('legal-modal-body');
  if (!modal) return;
  if (type === 'terms') {
    titleEl.textContent = 'Terms of Service';
    bodyEl.innerHTML = `
      <p><strong>1. Community Conduct:</strong> Be respectful. Spam, harassment, impersonation, or harmful content may result in account removal.</p>
      <p><strong>2. Virtual Swarg SSN:</strong> Your Swarg Social Number is a fun in-app identifier generated automatically and is not a real phone number.</p>
      <p><strong>3. Account Control:</strong> You can update your privacy or permanently delete your account anytime from Edit Profile.</p>
    `;
  } else {
    titleEl.textContent = 'Privacy Policy';
    bodyEl.innerHTML = `
      <p><strong>1. Data Stored:</strong> We store your profile details, posts, stories, and messages securely to power your Swarg Social experience.</p>
      <p><strong>2. Private Account Option:</strong> Enable Private Account in Edit Profile so only followers can view your posts.</p>
      <p><strong>3. Deletion:</strong> Deleting your account permanently removes your posts, stories, messages, and profile data.</p>
    `;
  }
  modal.classList.add('active');
}

// ========== Badge Counters ==========
function updateBadgeEl(id, count) {
  const el = document.getElementById(id);
  if (!el) return;
  const n = Math.max(0, parseInt(count, 10) || 0);
  if (n > 0) {
    el.textContent = n > 99 ? '99+' : String(n);
    el.classList.remove('hidden');
  } else {
    el.textContent = '0';
    el.classList.add('hidden');
  }
}

async function refreshUnreadBadges() {
  if (!token) return;
  try {
    const [notifData, chatsData] = await Promise.all([
      apiFetch('/api/notifications/unread-count').catch(() => ({ count: 0 })),
      apiFetch('/api/chats').catch(() => [])
    ]);
    unreadNotifCount = notifData?.count || 0;
    updateBadgeEl('notif-badge', unreadNotifCount);
    unreadChatCount = Array.isArray(chatsData)
      ? chatsData.reduce((sum, c) => sum + (c.unreadCount || 0), 0)
      : 0;
    updateBadgeEl('chat-badge', unreadChatCount);
  } catch {
    // ignore transient errors
  }
}


// ========== Chrome Push/System Notifications & Sound Engine ==========
let audioCtx = null;

function unlockAudioContext() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch {}
}
document.addEventListener('pointerdown', unlockAudioContext, { once: true });

function playNotificationSound() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.exponentialRampToValueAtTime(990, now + 0.11);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.25);
  } catch {}
}

function updateNotifPermissionUI() {
  const banner = document.getElementById('notif-perm-banner');
  const statusEl = document.getElementById('notif-perm-status');
  if (!('Notification' in window)) {
    if (statusEl) statusEl.textContent = 'Unsupported';
    banner?.classList.add('hidden');
    return;
  }
  const perm = Notification.permission;
  if (statusEl) {
    statusEl.textContent = perm === 'granted' ? 'On' : (perm === 'denied' ? 'Blocked' : 'Off');
  }
  const dismissed = sessionStorage.getItem('swarg_notif_banner_dismissed') === '1';
  if (banner) {
    banner.classList.toggle('hidden', perm !== 'default' || dismissed);
  }
}

function dismissNotifPermBanner() {
  sessionStorage.setItem('swarg_notif_banner_dismissed', '1');
  document.getElementById('notif-perm-banner')?.classList.add('hidden');
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function subscribeUserToWebPush() {
  if (!token || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  try {
    const keyRes = await fetch('/api/push/vapid-public-key');
    const keyData = await keyRes.json();
    if (!keyData.enabled || !keyData.publicKey) return false;

    const reg = await navigator.serviceWorker.ready;
    const appServerKey = urlBase64ToUint8Array(keyData.publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey) {
      const existing = new Uint8Array(sub.options.applicationServerKey);
      const sameKey = existing.length === appServerKey.length && existing.every((v, i) => v === appServerKey[i]);
      if (!sameKey) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey
      });
    }
    await apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON() })
    });
    const statusEl = document.getElementById('notif-perm-status');
    if (statusEl) statusEl.textContent = 'Push Active ✓';
    return true;
  } catch (err) {
    console.warn('Web Push subscribe skipped:', err.message);
    return false;
  }
}

async function requestBrowserNotificationPermission(fromSettings = false) {
  unlockAudioContext();
  if (!('Notification' in window)) {
    showToast('Your browser does not support system notifications.', 'warning');
    return;
  }
  if (Notification.permission === 'denied') {
    showToast('Notifications are blocked in Chrome. Open Chrome Site Settings → Notifications → Allow.', 'warning');
    updateNotifPermissionUI();
    return;
  }
  if (Notification.permission === 'granted') {
    updateNotifPermissionUI();
    const ok = await subscribeUserToWebPush();
    if (fromSettings) {
      if (!ok) {
        showToast('Could not register Chrome Push. Try refreshing once.', 'warning');
        return;
      }
      if (!isOwner()) {
        playNotificationSound();
        showToast('Chrome Notifications are active! 🔔', 'success');
        return;
      }
      document.getElementById('settings-modal')?.classList.remove('active');
      const runDelayed = await showPopup(
        'Test Background Push 🔔',
        'Tap OK to send a push notification in 5 seconds — then immediately close Chrome to test lock-screen delivery!',
        true
      );
      if (runDelayed) {
        try {
          await apiFetch('/api/push/test', { method: 'POST', body: JSON.stringify({ delaySeconds: 5 }) });
          showToast('Push scheduled in 5 seconds! Close Chrome now!', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    }
    return;
  }
  try {
    const result = await Notification.requestPermission();
    updateNotifPermissionUI();
    if (result === 'granted') {
      playNotificationSound();
      const ok = await subscribeUserToWebPush();
      if (ok) {
        apiFetch('/api/push/test', { method: 'POST' }).catch(() => {});
      }
      showToast('Chrome Push Notifications enabled! 🔔', 'success');
    } else if (result === 'denied') {
      showToast('Notification permission denied.', 'warning');
    }
  } catch (err) {
    showToast('Could not request notification permission.', 'error');
  }
}

async function showBrowserSystemNotification(title, body, tag = 'swarg-alert') {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const options = {
      body: body || '',
      tag,
      renotify: true,
      vibrate: [120, 60, 120],
      data: { url: '/' }
    };
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready;
      if (reg && reg.showNotification) {
        await reg.showNotification(title || 'Swarg Social', options);
        return;
      }
    }
    new Notification(title || 'Swarg Social', options);
  } catch {}
}


// ========== PWA 1-Click Install Prompt ==========
let deferredInstallPrompt = null;

function isStandaloneMode() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (!isStandaloneMode() && sessionStorage.getItem('swarg_install_dismissed') !== '1') {
    document.getElementById('install-app-banner')?.classList.remove('hidden');
  }
  document.getElementById('settings-install-app-item')?.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  document.getElementById('install-app-banner')?.classList.add('hidden');
  document.getElementById('settings-install-app-item')?.classList.add('hidden');
  showToast('Swarg Social installed on your device! 🎉', 'success');
});

function dismissInstallBanner() {
  sessionStorage.setItem('swarg_install_dismissed', '1');
  document.getElementById('install-app-banner')?.classList.add('hidden');
}

async function triggerPwaInstall() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (choice?.outcome === 'accepted') {
      document.getElementById('install-app-banner')?.classList.add('hidden');
    }
  } else {
    showPopup(
      'Install Swarg Social',
      'Open Chrome menu (⋮) at top right and tap "Add to Home screen" → "Install" to use Swarg Social as a full-screen app!'
    );
  }
}

// ========== Voice Notes (MediaRecorder) ==========
let mediaRecorder = null;
let audioChunks = [];
let voiceTimerInterval = null;
let voiceSeconds = 0;
let voiceStartTime = 0;

async function startVoiceRecording() {
  if (!activeChat || !socket) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast('Voice recording is not supported on this browser.', 'warning');
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    voiceSeconds = 0;
    voiceStartTime = Date.now();
    const mrOpts = { audioBitsPerSecond: 32000 };
    if (typeof MediaRecorder.isTypeSupported === 'function') {
      if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) mrOpts.mimeType = 'audio/webm;codecs=opus';
      else if (MediaRecorder.isTypeSupported('audio/webm')) mrOpts.mimeType = 'audio/webm';
      else if (MediaRecorder.isTypeSupported('audio/mp4')) mrOpts.mimeType = 'audio/mp4';
    }
    try { mediaRecorder = new MediaRecorder(stream, mrOpts); } catch { mediaRecorder = new MediaRecorder(stream); }
    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) audioChunks.push(e.data);
    };
    mediaRecorder.start();

    document.getElementById('voice-recording-bar')?.classList.remove('hidden');
    const timerEl = document.getElementById('voice-timer-text');
    if (timerEl) timerEl.textContent = '0:00';
    clearInterval(voiceTimerInterval);
    voiceTimerInterval = setInterval(() => {
      voiceSeconds += 1;
      const m = Math.floor(voiceSeconds / 60);
      const s = String(voiceSeconds % 60).padStart(2, '0');
      if (timerEl) timerEl.textContent = `${m}:${s}`;
      if (voiceSeconds >= 90) stopAndSendVoiceRecording();
    }, 1000);
  } catch (err) {
    showToast('Microphone permission denied.', 'error');
  }
}

function cancelVoiceRecording() {
  clearInterval(voiceTimerInterval);
  if (mediaRecorder) {
    mediaRecorder.onstop = null;
    try { mediaRecorder.stop(); } catch {}
    mediaRecorder.stream?.getTracks().forEach(t => t.stop());
    mediaRecorder = null;
  }
  audioChunks = [];
  document.getElementById('voice-recording-bar')?.classList.add('hidden');
}

function stopAndSendVoiceRecording() {
  clearInterval(voiceTimerInterval);
  if (!mediaRecorder) return;
  const recordedSecs = Math.max(1, voiceStartTime ? Math.round((Date.now() - voiceStartTime) / 1000) : (voiceSeconds || 1));
  mediaRecorder.onstop = () => {
    const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
    mediaRecorder.stream?.getTracks().forEach(t => t.stop());
    mediaRecorder = null;
    document.getElementById('voice-recording-bar')?.classList.add('hidden');
    if (blob.size < 500) return;

    const reader = new FileReader();
    reader.onloadend = async () => {
      const dataUrl = reader.result;
      const targetChat = activeChat ? { ...activeChat } : null;
      if (!dataUrl || !targetChat || !socket) return;
      appendMessageToChat({
        _pending: true,
        sender: currentUser,
        content: '',
        media: [{ url: dataUrl, type: 'audio', duration: recordedSecs }],
        createdAt: new Date().toISOString()
      });
      try {
        const uploaded = await apiFetch('/api/chat/upload', {
          method: 'POST',
          body: JSON.stringify({ dataUrl, type: 'audio' })
        });
        if (!uploaded?.media?.url) throw new Error('Voice upload failed');
        const finalMedia = { ...uploaded.media, duration: recordedSecs };
        if (targetChat.type === 'private') {
          socket.emit('private message', { to: targetChat.id, content: '', media: [finalMedia] });
        } else {
          socket.emit('group message', { groupId: targetChat.id, content: '', media: [finalMedia] });
        }
      } catch (err) {
        const pend = document.querySelector('.message.own[data-pending="true"]');
        if (pend) {
          pend.style.opacity = '0.55';
          const st = pend.querySelector('.message-status');
          if (st) { st.textContent = '⚠ Failed'; st.style.color = '#ef4444'; }
        }
        showToast('Voice note failed: ' + (err.message || 'Network error'), 'error');
      }
    };
    reader.readAsDataURL(blob);
  };
  try { mediaRecorder.stop(); } catch {}
}

// ========== WebRTC Audio & Video Calling ==========
let peerConn = null;
let localStream = null;
let activeCallPeerId = null;
let activeCallType = 'audio';
let pendingIncomingOffer = null;
let pendingIceCandidates = [];
let callTimerInterval = null;
let callSeconds = 0;
let isCallMuted = false;
let isCamOff = false;
let callFacingMode = 'user';
let ringtoneInterval = null;

const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
};

function startRingtone() {
  stopRingtone();
  playNotificationSound();
  ringtoneInterval = setInterval(playNotificationSound, 2200);
}

function stopRingtone() {
  clearInterval(ringtoneInterval);
  ringtoneInterval = null;
}

function showCallOverlay({ name, username, ssn, avatar, verified, ownerBadge, status, isIncoming, isVideo }) {
  const overlay = document.getElementById('call-overlay');
  const nameEl = document.getElementById('call-peer-name');
  if (nameEl) {
    const badgeHtml = typeof getBadgesHtml === 'function' ? getBadgesHtml({ verified, ownerBadge }) : '';
    nameEl.innerHTML = `${escapeHtml(name || 'Swarg User')} ${badgeHtml}`;
  }
  const metaEl = document.getElementById('call-peer-meta');
  if (metaEl) {
    const parts = [];
    if (username) parts.push(`@${escapeHtml(username)}`);
    if (ssn) parts.push(escapeHtml(ssn));
    if (parts.length) {
      metaEl.textContent = parts.join(' · ');
      metaEl.classList.remove('hidden');
    } else {
      metaEl.textContent = '';
      metaEl.classList.add('hidden');
    }
  }
  document.getElementById('call-status-text').textContent = status || 'Connecting...';
  document.getElementById('call-avatar-box').innerHTML = getAvatarHtml({ name, profilePic: avatar }, 118);
  document.getElementById('call-accept-wrap')?.classList.toggle('hidden', !isIncoming);
  document.getElementById('call-cam-wrap')?.classList.toggle('hidden', !isVideo);
  document.getElementById('call-flip-wrap')?.classList.toggle('hidden', !isVideo);
  document.getElementById('remote-video')?.classList.toggle('hidden', !isVideo);
  document.getElementById('local-video')?.classList.toggle('hidden', !isVideo);
  overlay.classList.remove('hidden');
}

function handleIncomingCallOffer(data) {
  if (!data?.from || !data?.offer) return;
  if (activeCallPeerId && String(activeCallPeerId) === String(data.from) && pendingIncomingOffer) {
    return; // Already ringing for this same call
  }
  if (activeCallPeerId) {
    socket?.emit('call:end', { to: data.from, reason: 'busy' });
    return;
  }
  activeCallPeerId = data.from;
  activeCallType = data.callType || 'audio';
  pendingIncomingOffer = data;
  if (Array.isArray(data.iceCandidates) && data.iceCandidates.length) {
    pendingIceCandidates.push(...data.iceCandidates);
  }
  showCallOverlay({
    name: data.callerName || 'Incoming Call',
    username: data.callerUsername || '',
    ssn: data.callerSsn || '',
    avatar: data.callerAvatar || '',
    verified: !!data.callerVerified,
    ownerBadge: !!data.callerOwner,
    status: data.callType === 'video' ? 'Incoming Video Call...' : 'Incoming Voice Call...',
    isIncoming: true,
    isVideo: data.callType === 'video'
  });
  startRingtone();
}

async function checkPendingIncomingCall() {
  if (!token || activeCallPeerId) return;
  try {
    const res = await apiFetch('/api/calls/pending');
    if (res?.pending) {
      handleIncomingCallOffer(res.pending);
    }
  } catch {}
}

function startCallDurationTimer() {
  stopRingtone();
  callSeconds = 0;
  clearInterval(callTimerInterval);
  callTimerInterval = null;
  if (outgoingCallTimeout) { clearTimeout(outgoingCallTimeout); outgoingCallTimeout = null; }
  callTimerInterval = setInterval(() => {
    callSeconds += 1;
    const m = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const s = String(callSeconds % 60).padStart(2, '0');
    const el = document.getElementById('call-status-text');
    if (el) el.textContent = `${m}:${s}`;
  }, 1000);
}

async function createPeerConnection(peerId) {
  peerConn = new RTCPeerConnection(RTC_CONFIG);
  peerConn.onicecandidate = (e) => {
    if (e.candidate && socket) {
      socket.emit('call:ice', { to: peerId, candidate: e.candidate });
    }
  };
  peerConn.ontrack = (e) => {
    const stream = e.streams[0];
    if (!stream) return;
    const remoteAudio = document.getElementById('remote-audio');
    if (remoteAudio) {
      remoteAudio.srcObject = stream;
      remoteAudio.play().catch(() => {});
    }
    if (activeCallType === 'video') {
      const remoteVid = document.getElementById('remote-video');
      if (remoteVid) {
        remoteVid.srcObject = stream;
        remoteVid.classList.remove('hidden');
        remoteVid.play().catch(() => {});
      }
    }
  };
  peerConn.onconnectionstatechange = () => {
    if (peerConn && (peerConn.connectionState === 'disconnected' || peerConn.connectionState === 'failed')) {
      cleanupCallState();
    }
  };
  return peerConn;
}

async function startOutgoingCall(callType = 'audio') {
  if (!activeChat || activeChat.type !== 'private' || !socket) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast('Calling is not supported on this browser.', 'warning');
  }
  activeCallPeerId = activeChat.id;
  activeCallType = callType;
  isCallMuted = false;
  isCamOff = false;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: callType === 'video' });
    const localVid = document.getElementById('local-video');
    if (localVid && callType === 'video') localVid.srcObject = localStream;

    showCallOverlay({
      name: activeChat.user?.name || 'User',
      avatar: activeChat.user?.profilePic || '',
      status: 'Calling...',
      isIncoming: false,
      isVideo: callType === 'video'
    });
    startRingtone();

    const pc = await createPeerConnection(activeCallPeerId);
    localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    socket.emit('call:offer', {
      to: activeCallPeerId,
      offer,
      callType,
      callerName: currentUser.name,
      callerAvatar: currentUser.profilePic || ''
    });
    if (outgoingCallTimeout) clearTimeout(outgoingCallTimeout);
    outgoingCallTimeout = setTimeout(() => {
      if (!callTimerInterval && activeCallPeerId && socket) {
        const peerToEnd = activeCallPeerId;
        socket.emit('call:end', { to: peerToEnd, reason: 'no_answer' });
        const stEl = document.getElementById('call-status-text');
        if (stEl) { stEl.textContent = 'No answer'; stEl.style.color = '#f87171'; }
        setTimeout(() => {
          cleanupCallState();
          if (stEl) stEl.style.color = '';
          showToast('No answer', 'info');
        }, 1200);
      }
    }, 35500);
  } catch (err) {
    cleanupCallState();
    showToast('Camera/Mic permission required for calls.', 'error');
  }
}

async function acceptIncomingCall() {
  if (!pendingIncomingOffer || !socket) return;
  const { from, offer, callType } = pendingIncomingOffer;
  pendingIncomingOffer = null;
  document.getElementById('call-accept-wrap')?.classList.add('hidden');
  document.getElementById('call-status-text').textContent = 'Connecting...';
  stopRingtone();
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: callType === 'video' ? { facingMode: callFacingMode } : false
    });
    const localVid = document.getElementById('local-video');
    if (localVid && callType === 'video') {
      localVid.srcObject = localStream;
      localVid.play().catch(() => {});
    }

    const pc = await createPeerConnection(from);
    localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    // Flush any ICE candidates received while ringing or from lock-screen queue
    const queued = pendingIceCandidates.splice(0);
    for (const c of queued) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit('call:answer', { to: from, answer });
    startCallDurationTimer();
  } catch (err) {
    endActiveCall();
    showToast('Failed to access microphone/camera.', 'error');
  }
}

function toggleCallMute() {
  if (!localStream) return;
  isCallMuted = !isCallMuted;
  localStream.getAudioTracks().forEach(t => (t.enabled = !isCallMuted));
  const btn = document.getElementById('call-mute-btn');
  const lbl = document.getElementById('call-mute-label');
  if (btn) {
    btn.classList.toggle('active', isCallMuted);
    btn.innerHTML = `<i class="fas fa-microphone${isCallMuted ? '-slash' : ''}"></i>`;
  }
  if (lbl) lbl.textContent = isCallMuted ? 'Unmute' : 'Mute';
}

function toggleCallCamera() {
  if (!localStream) return;
  isCamOff = !isCamOff;
  localStream.getVideoTracks().forEach(t => (t.enabled = !isCamOff));
  const btn = document.getElementById('call-cam-btn');
  const lbl = document.getElementById('call-cam-label');
  if (btn) {
    btn.classList.toggle('active', isCamOff);
    btn.innerHTML = `<i class="fas fa-video${isCamOff ? '-slash' : ''}"></i>`;
  }
  if (lbl) lbl.textContent = isCamOff ? 'Cam Off' : 'Camera';
}

async function switchCallCamera() {
  if (!localStream || activeCallType !== 'video') return;
  callFacingMode = callFacingMode === 'user' ? 'environment' : 'user';
  try {
    const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: callFacingMode }, audio: false });
    const newTrack = newStream.getVideoTracks()[0];
    const oldTrack = localStream.getVideoTracks()[0];
    if (oldTrack) {
      oldTrack.stop();
      localStream.removeTrack(oldTrack);
    }
    localStream.addTrack(newTrack);
    const localVid = document.getElementById('local-video');
    if (localVid) localVid.srcObject = localStream;
    if (peerConn) {
      const sender = peerConn.getSenders().find(s => s.track && s.track.kind === 'video');
      if (sender) await sender.replaceTrack(newTrack);
    }
  } catch {
    showToast('Unable to switch camera.', 'warning');
  }
}

let outgoingCallTimeout = null;

function endActiveCall() {
  if (activeCallPeerId && socket) {
    let reason = 'ended';
    if (pendingIncomingOffer) {
      reason = 'declined';
    } else if (!callTimerInterval) {
      reason = 'cancelled';
    }
    socket.emit('call:end', { to: activeCallPeerId, reason });
  }
  cleanupCallState();
}

function cleanupCallState() {
  stopRingtone();
  clearInterval(callTimerInterval);
  pendingIncomingOffer = null;
  pendingIceCandidates = [];
  activeCallPeerId = null;
  isCallMuted = false;
  isCamOff = false;
  const ra = document.getElementById('remote-audio');
  if (ra) ra.srcObject = null;
  if (peerConn) {
    try { peerConn.close(); } catch {}
    peerConn = null;
  }
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  const rv = document.getElementById('remote-video');
  const lv = document.getElementById('local-video');
  if (rv) rv.srcObject = null;
  if (lv) lv.srcObject = null;
  document.getElementById('call-overlay')?.classList.add('hidden');
}

// ========== Socket.io ==========
function connectSocket() {
  if (!token || typeof io === 'undefined') return;
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  socket = io({ auth: { token } });

  socket.on('user online', ({ userId }) => {
    if (userId) onlineUserIds.add(String(userId));
    refreshActiveChatStatus();
  });

  socket.on('user offline', ({ userId }) => {
    if (userId) onlineUserIds.delete(String(userId));
    refreshActiveChatStatus();
  });

  socket.on('new notification', ({ notification }) => {
    unreadNotifCount += 1;
    updateBadgeEl('notif-badge', unreadNotifCount);
    const msg = notification?.message || 'You have a new notification';
    playNotificationSound();
    if (document.hidden || currentView !== 'notifications') {
      showBrowserSystemNotification('Swarg Social', msg, 'swarg-notif');
    }
    if (currentView === 'notifications') {
      loadNotifications(false);
    } else {
      showToast(msg, 'info', () => switchView('notifications'));
    }
  });

  socket.on('system notification', ({ message, from }) => {
    unreadNotifCount += 1;
    updateBadgeEl('notif-badge', unreadNotifCount);
    playNotificationSound();
    showBrowserSystemNotification(from || 'Swarg Social', message, 'swarg-broadcast');
    showToast(`📢 ${from || 'Swarg Social'}: ${message}`, 'warning', () => switchView('notifications'));
    if (currentView === 'notifications') loadNotifications(false);
  });

  socket.on('private message', (msg) => {
    const isThisChat = activeChat && activeChat.type === 'private' && (String(activeChat.id) === String(msg.from) || (activeChat.chatId && msg.chatId && String(activeChat.chatId) === String(msg.chatId)));
    if (isThisChat) {
      appendMessageToChat({
        _id: msg._id,
        sender: { _id: msg.from, name: msg.fromName, profilePic: msg.fromAvatar, verified: msg.fromVerified, ownerBadge: msg.fromOwner },
        content: msg.content,
        media: msg.media || [],
        replyTo: msg.replyTo,
        createdAt: msg.createdAt,
        readBy: [msg.from, currentUser._id]
      });
      hideTypingIndicator();
      if (msg.chatId) {
        apiFetch(`/api/chats/${msg.chatId}/messages`).catch(() => {});
      }
    } else {
      unreadChatCount += 1;
      updateBadgeEl('chat-badge', unreadChatCount);
      if (!msg.muted) {
        playNotificationSound();
        showBrowserSystemNotification(msg.fromName || 'New Message', msg.content || 'Sent a message', `swarg-pm-${msg.from}`);
      }
      if (!msg.muted) showToast(`💬 ${msg.fromName || 'New message'}: ${msg.content || 'Sent a message'}`, 'info', () => {
        openPrivateChat({
          _id: msg.from,
          name: msg.fromName,
          profilePic: msg.fromAvatar,
          verified: msg.fromVerified,
          ownerBadge: msg.fromOwner
        }, msg.chatId);
      });
      if (currentView === 'chats' && !activeChat) loadChatsList();
    }
  });

  socket.on('group message', (msg) => {
    const isThisGroup = activeChat && activeChat.type === 'group' && String(activeChat.id) === String(msg.groupId);
    if (isThisGroup) {
      appendMessageToChat({
        _id: msg._id,
        sender: { _id: msg.from, name: msg.fromName, profilePic: msg.fromAvatar, verified: msg.fromVerified, ownerBadge: msg.fromOwner },
        content: msg.content,
        media: msg.media || [],
        replyTo: msg.replyTo,
        createdAt: msg.createdAt
      });
      hideTypingIndicator();
    } else {
      unreadChatCount += 1;
      updateBadgeEl('chat-badge', unreadChatCount);
      playNotificationSound();
      showBrowserSystemNotification(msg.fromName || 'Group Message', msg.content || 'Sent an image', `swarg-gm-${msg.groupId}`);
      showToast(`👥 ${msg.fromName || 'Group'}: ${msg.content || 'Sent an image'}`, 'info', () => switchView('chats'));
    }
  });

  socket.on('typing', (data) => {
    if (!activeChat) return;
    if (activeChat.type === 'private' && (String(data.from) === String(activeChat.id) || (data.chatId && activeChat.chatId && String(data.chatId) === String(activeChat.chatId)))) {
      showTypingIndicator(`${data.name || activeChat.user?.name || 'User'} is typing...`);
    } else if (activeChat.type === 'group' && String(data.groupId) === String(activeChat.id) && String(data.from) !== String(currentUser._id)) {
      showTypingIndicator(`${data.name || 'Someone'} is typing...`);
    }
  });

  socket.on('stop typing', (data) => {
    if (!activeChat) return;
    if (
      (activeChat.type === 'private' && (String(data.from) === String(activeChat.id) || (data.chatId && activeChat.chatId && String(data.chatId) === String(activeChat.chatId)))) ||
      (activeChat.type === 'group' && String(data.groupId) === String(activeChat.id))
    ) {
      hideTypingIndicator();
    }
  });

  socket.on('message error', (d) => {
    showToast(d?.error || 'Could not send message.', 'warning');
  });

  socket.on('message sent', (data) => {
    const pending = document.querySelector('.message.own[data-pending="true"]');
    if (pending && data?._id) {
      pending.dataset.id = data._id;
      pending.removeAttribute('data-pending');
    }
    if (activeChat && activeChat.type === 'private' && data?.chatId && !activeChat.chatId) {
      activeChat.chatId = data.chatId;
    }
  });

  socket.on('message deleted', ({ messageId }) => {
    const el = document.querySelector(`.message[data-id="${messageId}"]`);
    if (el) el.remove();
  });

  socket.on('message read', ({ messageId }) => {
    const el = document.querySelector(`.message[data-id="${messageId}"] .message-status`);
    if (el) {
      el.innerHTML = '✓✓';
      el.style.color = '#38bdf8';
    }
  });

  socket.on('message reaction', ({ messageId, reactions }) => {
    updateMessageReactionsDom(messageId, reactions);
  });

  socket.on('connect', () => {
    checkPendingIncomingCall();
  });

  socket.on('call:offer', (data) => {
    handleIncomingCallOffer(data);
  });

  socket.on('call:answer', async (data) => {
    if (!peerConn || !data?.answer) return;
    try {
      await peerConn.setRemoteDescription(new RTCSessionDescription(data.answer));
      const queued = pendingIceCandidates.splice(0);
      for (const c of queued) {
        try { await peerConn.addIceCandidate(new RTCIceCandidate(c)); } catch {}
      }
      if (outgoingCallTimeout) { clearTimeout(outgoingCallTimeout); outgoingCallTimeout = null; }
      startCallDurationTimer();
    } catch {}
  });

  socket.on('call:ice', async (data) => {
    if (!data?.candidate) return;
    if (!peerConn || !peerConn.remoteDescription) {
      pendingIceCandidates.push(data.candidate);
      return;
    }
    try {
      await peerConn.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch {}
  });

  socket.on('call:end', (data) => {
    const r = data?.reason || 'ended';
    const stEl = document.getElementById('call-status-text');
    if (r === 'declined') {
      if (stEl) { stEl.textContent = 'Call declined'; stEl.style.color = '#f87171'; }
      setTimeout(() => {
        cleanupCallState();
        if (stEl) stEl.style.color = '';
      }, 1200);
      showToast('Call declined', 'warning');
    } else if (r === 'no_answer') {
      if (stEl) { stEl.textContent = 'No answer'; stEl.style.color = '#f87171'; }
      setTimeout(() => {
        cleanupCallState();
        if (stEl) stEl.style.color = '';
      }, 1200);
      showToast('No answer', 'info');
    } else if (r === 'missed') {
      cleanupCallState();
      showToast('Missed call', 'info');
    } else if (r === 'privacy_blocked') {
      cleanupCallState();
      showToast('This user only allows calls from selected contacts.', 'warning');
    } else if (r === 'busy') {
      cleanupCallState();
      showToast('User is busy on another call.', 'info');
    } else {
      cleanupCallState();
      showToast('Call ended', 'info');
    }
    if (typeof refreshCallsBadge === 'function') refreshCallsBadge();
    if (document.getElementById('calls-tab-btn')?.classList.contains('active') && typeof loadCallsList === 'function') {
      loadCallsList();
    }
  });
}

// ========== App Boot & Auth ==========
async function initApp() {
  applyTheme(localStorage.getItem('swarg_theme') || 'dark');
  bindStaticListeners();

  // Check for secret AI QA sandbox query (?ai_test=...)
  const params = new URLSearchParams(window.location.search);
  const aiTestKey = params.get('ai_test');
  const joinGroupId = params.get('joinGroup');

  if (aiTestKey) {
    window.history.replaceState({}, document.title, window.location.pathname);
    try {
      showLoading();
      const res = await fetch('/api/auth/ai-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: aiTestKey })
      });
      const data = await res.json();
      hideLoading();
      if (res.ok && data.token && data.user) {
        token = data.token;
        localStorage.setItem('token', token);
        localStorage.setItem('swarg_user', JSON.stringify(data.user));
        currentUser = data.user;
        enterMainApp();
        showToast('AI QA Sandbox active (@ai_tester)', 'success');
        return;
      } else {
        showToast(data.error || 'AI Test access denied', 'error');
      }
    } catch {
      hideLoading();
    }
  }

  if (token) {
    // Instantly hydrate cached user so refresh never flashes Login or spinner
    try {
      const cached = JSON.parse(localStorage.getItem('swarg_user') || 'null');
      if (cached && cached._id) {
        currentUser = cached;
        enterMainApp();
      } else {
        showLoading();
      }
    } catch {
      showLoading();
    }

    try {
      const freshUser = await apiFetch('/api/auth/me');
      const hadCached = Boolean(currentUser && currentUser._id);
      currentUser = freshUser;
      localStorage.setItem('swarg_user', JSON.stringify(freshUser));
      hideLoading();
      if (!hadCached) {
        enterMainApp();
      } else {
        // Refresh owner button visibility in case role changed
        document.getElementById('header-owner-btn')?.classList.toggle('hidden', !isOwner());
        document.getElementById('settings-owner-panel-item')?.classList.toggle('hidden', !isOwner());
      }
      if (joinGroupId) {
        window.history.replaceState({}, document.title, window.location.pathname);
        showToast('Open Chats → Groups to view your group invite.', 'info');
      }
    } catch (err) {
      hideLoading();
      // Only kick to login if token was actually rejected (apiFetch handles 401 -> logout)
      if (!token) showAuthScreen();
    }
  } else {
    showAuthScreen();
  }
}

function showAuthScreen() {
  document.body.classList.remove('chat-fullscreen');
  document.getElementById('auth-container').classList.remove('hidden');
  document.getElementById('main-container').classList.add('hidden');
}

async function enterMainApp() {
  document.body.dataset.view = 'feed';
  document.getElementById('auth-container').classList.add('hidden');
  document.getElementById('main-container').classList.remove('hidden');

  const ownerBtn = document.getElementById('header-owner-btn');
  const ownerSetting = document.getElementById('settings-owner-panel-item');
  if (isOwner()) {
    ownerBtn?.classList.remove('hidden');
    ownerSetting?.classList.remove('hidden');
  } else {
    ownerBtn?.classList.add('hidden');
    ownerSetting?.classList.add('hidden');
  }

  connectSocket();

  try {
    const [onlineRes, bmRes] = await Promise.all([
      apiFetch('/api/users/online').catch(() => ({ onlineIds: [] })),
      apiFetch('/api/posts/bookmarks').catch(() => [])
    ]);
    onlineUserIds = new Set((onlineRes.onlineIds || []).map(String));
    bookmarkedPostIds = new Set((bmRes || []).map(p => String(p._id)));
  } catch {
    // ignore
  }

  updateNotifPermissionUI();
  refreshUnreadBadges();
  switchView('feed');
}

function logout(silent = false) {
  token = null;
  currentUser = null;
  activeChat = null;
  localStorage.removeItem('token');
  localStorage.removeItem('swarg_user');
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  document.querySelectorAll('.modal.active').forEach(m => m.classList.remove('active'));
  showAuthScreen();
  if (!silent) showToast('Logged out successfully', 'info');
}

// ========== Static Event Listeners ==========
function bindStaticListeners() {
  // Auth tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.auth-form').forEach(f => f.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`${btn.dataset.tab}-form`)?.classList.add('active');
    });
  });

  // Password visibility toggles
  document.querySelectorAll('.toggle-password').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const isPass = input.type === 'password';
      input.type = isPass ? 'text' : 'password';
      btn.innerHTML = `<i class="fas fa-eye${isPass ? '-slash' : ''}"></i>`;
    });
  });

  // Login form
  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = document.getElementById('login-identifier').value.trim();
    const password = document.getElementById('login-password').value;
    const msgEl = document.getElementById('login-message');
    const submitBtn = document.getElementById('login-submit-btn');
    msgEl.textContent = '';
    submitBtn.disabled = true;
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Login failed');
      token = data.token;
      localStorage.setItem('token', token);
      localStorage.setItem('swarg_user', JSON.stringify(data.user));
      currentUser = data.user;
      enterMainApp();
    } catch (err) {
      msgEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Register DP upload + Cropper
  document.getElementById('reg-dp')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageFile(file, 700, 0.85);
      croppedDpData = dataUrl;
      const preview = document.getElementById('dp-preview');
      preview.src = dataUrl;
      document.getElementById('dp-preview-container').classList.remove('hidden');
      if (cropper) cropper.destroy();
      if (typeof Cropper !== 'undefined') {
        cropper = new Cropper(preview, { aspectRatio: 1, viewMode: 1 });
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('crop-btn')?.addEventListener('click', () => {
    if (cropper) {
      const canvas = cropper.getCroppedCanvas({ width: 400, height: 400 });
      croppedDpData = canvas.toDataURL('image/jpeg', 0.85);
      document.getElementById('dp-preview').src = croppedDpData;
      cropper.destroy();
      cropper = null;
      showToast('Photo cropped!', 'success');
    }
  });

  // Register form
  document.getElementById('register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('reg-name').value.trim();
    const username = document.getElementById('reg-username').value.trim();
    const password = document.getElementById('reg-password').value;
    const msgEl = document.getElementById('register-message');
    const submitBtn = document.getElementById('register-submit-btn');
    msgEl.textContent = '';
    submitBtn.disabled = true;
    try {
      if (cropper) {
        const canvas = cropper.getCroppedCanvas({ width: 400, height: 400 });
        croppedDpData = canvas.toDataURL('image/jpeg', 0.85);
        cropper.destroy();
        cropper = null;
      }
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, username, password, profilePic: croppedDpData || '' })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Registration failed');
      token = data.token;
      localStorage.setItem('token', token);
      localStorage.setItem('swarg_user', JSON.stringify(data.user));
      currentUser = data.user;
      document.getElementById('ssn-value').textContent = data.user.ssn;
      document.getElementById('ssn-display').classList.remove('hidden');
      showToast('Account created! Welcome to Swarg Social.', 'success');
      setTimeout(() => enterMainApp(), 1600);
    } catch (err) {
      msgEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('copy-ssn')?.addEventListener('click', () => {
    const val = document.getElementById('ssn-value').textContent;
    if (val) {
      navigator.clipboard?.writeText(val);
      showToast('Swarg SSN copied!', 'success');
    }
  });

  // Bottom navigation
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // FAB create post
  document.getElementById('fab-create')?.addEventListener('click', () => {
    pendingPostMedia = [];
    document.getElementById('post-content').value = '';
    document.getElementById('post-media-preview').innerHTML = '';
    const visSel = document.getElementById('post-visibility');
    if (visSel) visSel.value = 'public';
    document.getElementById('poll-builder').classList.add('hidden');
    document.querySelectorAll('.poll-opt-input').forEach(inp => (inp.value = ''));
    document.getElementById('create-post-modal').classList.add('active');
  });

  // Create Post: Attach media & Toggle Poll
  document.getElementById('attach-media')?.addEventListener('click', () => {
    document.getElementById('post-media')?.click();
  });

  document.getElementById('toggle-poll-builder')?.addEventListener('click', () => {
    document.getElementById('poll-builder')?.classList.toggle('hidden');
  });

  document.getElementById('post-media')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const isVideo = (file.type && file.type.startsWith('video/')) || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name);
      if (isVideo) {
        if (file.size > 95 * 1024 * 1024) {
          showToast('Video 95 MB se chhota hona chahiye.', 'error');
          e.target.value = '';
          return;
        }
        const previewUrl = URL.createObjectURL(file);
        pendingPostMedia = [{ _file: file, _previewUrl: previewUrl, type: 'video', name: file.name }];
        document.getElementById('post-media-preview').innerHTML = `
          <div style="position:relative; display:inline-block; width:100%;">
            <video src="${previewUrl}" controls playsinline style="max-width:100%; max-height:240px; border-radius:14px; background:#000;"></video>
            <button type="button" onclick="if(pendingPostMedia[0]?._previewUrl) URL.revokeObjectURL(pendingPostMedia[0]._previewUrl); pendingPostMedia=[]; document.getElementById('post-media-preview').innerHTML='';" style="position:absolute;top:8px;right:8px;background:rgba(0,0,0,0.7);color:#fff;border:none;width:28px;height:28px;border-radius:50%;cursor:pointer;">×</button>
          </div>
        `;
      } else {
        const blob = await compressImageToBlob(file, 2048, 0.88);
        const previewUrl = URL.createObjectURL(blob);
        pendingPostMedia = [{ _blob: blob, _previewUrl: previewUrl, type: 'image', name: file.name }];
        document.getElementById('post-media-preview').innerHTML = `
          <div style="position:relative; display:inline-block;">
            <img src="${previewUrl}" style="max-width:100%; max-height:220px; border-radius:14px;">
            <button type="button" onclick="if(pendingPostMedia[0]?._previewUrl) URL.revokeObjectURL(pendingPostMedia[0]._previewUrl); pendingPostMedia=[]; document.getElementById('post-media-preview').innerHTML='';" style="position:absolute;top:8px;right:8px;background:rgba(0,0,0,0.7);color:#fff;border:none;width:28px;height:28px;border-radius:50%;cursor:pointer;">×</button>
          </div>
        `;
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    e.target.value = '';
  });

  document.getElementById('submit-post')?.addEventListener('click', submitNewPost);
  document.getElementById('save-edit-post')?.addEventListener('click', saveEditedPost);
  document.getElementById('submit-comment')?.addEventListener('click', submitComment);
  document.getElementById('comment-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitComment();
    }
  });

  // Edit Profile controls
  document.getElementById('change-pic-btn')?.addEventListener('click', () => {
    document.getElementById('edit-dp')?.click();
  });
  document.getElementById('edit-dp')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pendingEditDp = await compressImageFile(file, 500, 0.85);
      document.getElementById('edit-profile-pic').src = pendingEditDp;
    } catch (err) {
      showToast(err.message, 'error');
    }
    e.target.value = '';
  });

  document.getElementById('change-cover-btn')?.addEventListener('click', () => {
    document.getElementById('edit-cover')?.click();
  });
  document.getElementById('edit-cover')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pendingEditCover = await compressImageFile(file, 1200, 0.82);
      document.getElementById('edit-cover-preview').innerHTML = `<img src="${pendingEditCover}" style="width:100%;height:70px;object-fit:cover;border-radius:12px;">`;
    } catch (err) {
      showToast(err.message, 'error');
    }
    e.target.value = '';
  });

  document.getElementById('save-profile')?.addEventListener('click', saveProfileChanges);

  // Reliable Delete My Account handler (event delegation + direct)
  document.addEventListener('click', (e) => {
    if (e.target.closest('#delete-account-btn')) {
      handleDeleteMyAccount();
    }
  });

  // Add Contact
  document.getElementById('save-contact')?.addEventListener('click', saveNewContact);

  // Create Group
  document.getElementById('group-dp-create')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pendingGroupCreateDp = await compressImageFile(file, 500, 0.85);
      document.getElementById('group-dp-create-preview').innerHTML = `<img src="${pendingGroupCreateDp}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;margin-top:6px;">`;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('member-search')?.addEventListener('input', (e) => {
    clearTimeout(memberSearchDebounce);
    const q = e.target.value.trim();
    memberSearchDebounce = setTimeout(() => searchMembersForGroup(q), 260);
  });

  document.getElementById('create-group-btn')?.addEventListener('click', createNewGroup);

  // Group Settings
  document.getElementById('group-dp')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pendingGroupEditDp = await compressImageFile(file, 500, 0.85);
      document.getElementById('group-dp-preview').innerHTML = `<img src="${pendingGroupEditDp}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;margin-top:6px;">`;
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  document.getElementById('update-group')?.addEventListener('click', updateGroupSettings);
  document.getElementById('generate-invite')?.addEventListener('click', generateGroupInvite);
  document.getElementById('copy-invite')?.addEventListener('click', () => {
    const link = document.getElementById('invite-link')?.value;
    if (link) {
      navigator.clipboard?.writeText(link);
      showToast('Invite link copied!', 'success');
    }
  });

  // Story actions
  document.getElementById('like-story')?.addEventListener('click', likeCurrentStory);
  document.getElementById('delete-story')?.addEventListener('click', deleteCurrentStory);

  // Modal close buttons & backdrop click
  document.querySelectorAll('.close-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.closest('.modal')?.classList.remove('active');
    });
  });
  document.querySelectorAll('.modal').forEach(modal => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal && modal.id !== 'popup-modal') {
        modal.classList.remove('active');
      }
    });
  });
}

// ========== View Switcher ==========
window._swargViewCache = window._swargViewCache || {};
function saveCurrentViewCache() {
  try {
    const area = document.getElementById('content-area');
    if (area && currentView && !activeChat && area.innerHTML && !area.querySelector('.skeleton-card')) {
      const key = currentView === 'profile' ? `profile:${window._lastViewedProfileId || currentUser?._id}` : currentView;
      window._swargViewCache[key] = area.innerHTML;
      try { if (area.innerHTML.length < 180000) localStorage.setItem('swarg_vcache_' + key, area.innerHTML); } catch {}
    }
  } catch {}
}

function switchView(view) {
  saveCurrentViewCache();
  if (activeChat) closeActiveChat(true);
  currentView = view;
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  const fab = document.getElementById('fab-create');
  if (fab) {
    fab.classList.toggle('hidden', view === 'chats' || view === 'notifications');
  }
  const area = document.getElementById('content-area');
  const cacheKey = view === 'profile' ? `profile:${currentUser?._id}` : view;
  const cachedHtml = window._swargViewCache[cacheKey] || localStorage.getItem('swarg_vcache_' + cacheKey);
  if (area && cachedHtml) {
    area.innerHTML = cachedHtml;
  }

  const hasCache = Boolean(cachedHtml);
  if (view === 'feed') loadFeed(true, hasCache);
  else if (view === 'search') loadSearchView(hasCache);
  else if (view === 'notifications') loadNotifications(!hasCache);
  else if (view === 'chats') loadChatsView('chats', hasCache);
  else if (view === 'profile') loadProfile(currentUser._id, hasCache);
}

function renderSkeletons(count = 3) {
  let html = '';
  for (let i = 0; i < count; i++) {
    html += `
      <div class="skeleton-card">
        <div class="skeleton-row">
          <div class="skeleton-circle"></div>
          <div style="flex:1;">
            <div class="skeleton-line" style="width:45%;"></div>
            <div class="skeleton-line" style="width:28%;"></div>
          </div>
        </div>
        <div class="skeleton-line" style="width:92%;"></div>
        <div class="skeleton-line" style="width:74%;"></div>
      </div>
    `;
  }
  return html;
}

// ========== FEED, STORIES, POLLS & MULTI-REACTIONS ==========
function filterByTag(tag) {
  activeTagFilter = tag;
  switchView('feed');
}

function clearTagFilter() {
  activeTagFilter = '';
  loadFeed(true);
}

async function loadFeed(reset = true, silent = false) {
  const area = document.getElementById('content-area');
  if (reset) {
    feedPage = 1;
    feedHasMore = true;
    if (!silent || !document.getElementById('posts-container')) {
      area.innerHTML = `<div id="stories-container"></div><div id="tag-filter-container"></div><div id="posts-container">${renderSkeletons(3)}</div><div id="load-more-container"></div>`;
    }
  }

  try {
    const query = `/api/posts/feed?page=${feedPage}&limit=10${activeTagFilter ? `&tag=${encodeURIComponent(activeTagFilter)}` : ''}`;
    const [stories, posts] = await Promise.all([
      reset ? apiFetch('/api/stories/feed').catch(() => []) : Promise.resolve(null),
      apiFetch(query)
    ]);

    if (reset) {
      renderStoriesRow(stories || []);
      const tagBox = document.getElementById('tag-filter-container');
      if (tagBox) {
        tagBox.innerHTML = activeTagFilter
          ? `<div class="active-tag-banner"><span>Showing posts tagged <strong>#${escapeHtml(activeTagFilter)}</strong></span><button class="btn-secondary" style="padding:4px 12px;font-size:0.78rem;" onclick="clearTagFilter()">Clear</button></div>`
          : '';
      }
      document.getElementById('posts-container').innerHTML = '';
    }

    const postsContainer = document.getElementById('posts-container');
    if (reset && (!posts || !posts.length)) {
      postsContainer.innerHTML = `<div class="empty-state"><i class="fas fa-feather-alt" style="font-size:2rem;margin-bottom:10px;display:block;opacity:0.6;"></i>${activeTagFilter ? `No posts found for #${escapeHtml(activeTagFilter)}` : 'No posts yet. Tap + to share the first post!'}</div>`;
    } else if (posts && posts.length) {
      posts.forEach(post => {
        postsContainer.insertAdjacentHTML('beforeend', renderPostCard(post));
      });
    }

    feedHasMore = posts && posts.length >= 10;
    const moreWrap = document.getElementById('load-more-container');
    if (moreWrap) {
      moreWrap.innerHTML = feedHasMore
        ? `<div class="load-more-wrap"><button class="btn-secondary" onclick="loadMoreFeed()">Load More Posts</button></div>`
        : '';
    }
  } catch (err) {
    if (reset) {
      document.getElementById('posts-container').innerHTML = `<div class="empty-state">Failed to load feed: ${escapeHtml(err.message)}</div>`;
    }
  }
}

async function loadMoreFeed() {
  feedPage += 1;
  await loadFeed(false);
}

function renderStoriesRow(stories) {
  const container = document.getElementById('stories-container');
  if (!container) return;
  let html = `
    <div class="story-row">
      <div class="story-item add-story" onclick="triggerStoryUpload()">
        <div class="story-avatar"><i class="fas fa-plus"></i></div>
        <span class="story-name">Your Story</span>
      </div>
      <input type="file" id="story-file-input" accept="image/*" hidden onchange="handleStoryFileSelected(event)">
  `;
  stories.forEach(s => {
    const safeUser = escapeHtml(s.user?.name || 'User');
    const storyJson = encodeURIComponent(JSON.stringify(s));
    html += `
      <div class="story-item" onclick="openStoryViewer('${storyJson}')">
        <div class="story-avatar">${getAvatarHtml(s.user, 52)}</div>
        <span class="story-name">${safeUser}</span>
      </div>
    `;
  });
  html += `</div>`;
  container.innerHTML = html;
}

function triggerStoryUpload() {
  document.getElementById('story-file-input')?.click();
}

async function handleStoryFileSelected(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    showLoading();
    const media = await compressImageFile(file, 1080, 0.82);
    await apiFetch('/api/stories', { method: 'POST', body: JSON.stringify({ media }) });
    hideLoading();
    showToast('Story posted!', 'success');
    loadFeed(true);
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  }
}

function openStoryViewer(encodedStory) {
  try {
    currentStory = JSON.parse(decodeURIComponent(encodedStory));
  } catch {
    return;
  }
  document.getElementById('story-username').innerHTML = `${escapeHtml(currentStory.user?.name || 'User')} ${renderBadges(currentStory.user)}`;
  document.getElementById('story-image-container').innerHTML = `<img src="${escapeHtml(currentStory.media?.url || '')}" alt="Story">`;
  document.getElementById('story-likes').textContent = (currentStory.viewers || []).length;
  const isOwnStory = String(currentStory.user?._id) === String(currentUser._id);
  const canDelete = isOwnStory || isOwner();
  document.getElementById('delete-story').classList.toggle('hidden', !canDelete);
  document.getElementById('story-reply-bar')?.classList.toggle('hidden', isOwnStory);
  document.getElementById('story-reply-input').value = '';
  document.getElementById('story-viewer-modal').classList.add('active');
}

async function sendStoryReply() {
  if (!currentStory) return;
  const input = document.getElementById('story-reply-input');
  const text = input?.value.trim();
  if (!text) return;
  try {
    await apiFetch(`/api/stories/${currentStory._id}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    input.value = '';
    document.getElementById('story-viewer-modal').classList.remove('active');
    showToast('Story reply sent to DM!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function likeCurrentStory() {
  if (!currentStory) return;
  try {
    const res = await apiFetch(`/api/stories/${currentStory._id}/like`, { method: 'POST' });
    currentStory.viewers = res.viewers || [];
    document.getElementById('story-likes').textContent = currentStory.viewers.length;
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteCurrentStory() {
  if (!currentStory) return;
  const ok = await showPopup('Delete Story', 'Remove this story permanently?', true);
  if (!ok) return;
  try {
    await apiFetch(`/api/stories/${currentStory._id}`, { method: 'DELETE' });
    document.getElementById('story-viewer-modal').classList.remove('active');
    showToast('Story deleted', 'success');
    loadFeed(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderPollHtml(postId, poll) {
  if (!poll || !Array.isArray(poll.options) || poll.options.length < 2) return '';
  const myId = String(currentUser._id);
  const totalVotes = poll.options.reduce((sum, o) => sum + (o.votes?.length || 0), 0);
  const hasVoted = poll.options.some(o => (o.votes || []).some(v => String(v) === myId));

  let html = `<div class="poll-card" id="poll-${postId}">`;
  poll.options.forEach((opt, idx) => {
    const count = opt.votes?.length || 0;
    const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    const isMyVote = (opt.votes || []).some(v => String(v) === myId);
    html += `
      <button type="button" class="poll-option-btn ${isMyVote ? 'voted' : ''}" onclick="votePoll('${postId}', ${idx})">
        <div class="poll-bar-fill" style="width:${hasVoted ? pct : 0}%;"></div>
        <span>${isMyVote ? '✓ ' : ''}${escapeHtml(opt.text)}</span>
        <span>${hasVoted ? `${pct}%` : ''}</span>
      </button>
    `;
  });
  html += `<div class="poll-meta">${totalVotes} ${totalVotes === 1 ? 'vote' : 'votes'}</div></div>`;
  return html;
}

function renderReactionsBarHtml(postId, reactions = []) {
  const myId = String(currentUser._id);
  const myReact = reactions.find(r => String(r.user) === myId)?.emoji || '';
  const counts = {};
  reactions.forEach(r => {
    if (r.emoji) counts[r.emoji] = (counts[r.emoji] || 0) + 1;
  });

  let html = `<div class="post-reactions-bar" id="reactions-${postId}">`;
  POST_REACTIONS.forEach(emoji => {
    const count = counts[emoji] || 0;
    const active = myReact === emoji ? 'active' : '';
    html += `<button type="button" class="react-chip ${active}" onclick="reactToPost('${postId}', '${emoji}')">${emoji}${count > 0 ? ` <span>${count}</span>` : ''}</button>`;
  });
  html += `</div>`;
  return html;
}

function renderPostCard(post) {
  const isOwn = String(post.user?._id) === String(currentUser._id);
  const canDelete = isOwn || isOwner();
  const isLiked = (post.likes || []).some(id => String(id) === String(currentUser._id));
  const isBookmarked = bookmarkedPostIds.has(String(post._id));
  const isEdited = post.updatedAt && new Date(post.updatedAt).getTime() - new Date(post.createdAt).getTime() > 5000;
  const mediaHtml = (post.media || []).map(m => `<img src="${escapeHtml(m.url)}" class="post-media" loading="lazy" alt="Post media" onclick="handlePostMediaTap(event, '${post._id}')">`).join('');

  return `
    <div class="post-card" id="post-${post._id}" data-post-id="${post._id}">
      <div class="post-header" onclick="loadProfile('${post.user._id}')">
        ${getAvatarHtml(post.user, 40, 'post-avatar')}
        <div class="post-header-meta">
          <div class="post-user">
            <span>${escapeHtml(post.user.name)}</span>
            ${renderBadges(post.user)}
            ${!isOwn ? `<button type="button" class="follow-btn-small ${post.user.isFollowing ? 'following' : ''}" onclick="event.stopPropagation(); toggleFollowFromPost('${post.user._id}', this)">${post.user.isFollowing ? 'Following' : 'Follow'}</button>` : ''}
          </div>
          <div class="post-time">
            @${escapeHtml(post.user.username)} · ${timeAgo(post.createdAt)}
            ${isEdited ? '<span class="post-edited-tag">(edited)</span>' : ''}
          </div>
        </div>
        <div class="post-header-actions" onclick="event.stopPropagation()">
          ${isOwn ? `<button type="button" class="visibility-pill-btn ${post.visibility === 'private' ? 'is-private' : ''}" id="vis-btn-${post._id}" title="Tap to switch Public / Private" onclick="togglePostVisibility('${post._id}', '${post.visibility === 'private' ? 'public' : 'private'}')">${post.visibility === 'private' ? '<i class="fas fa-lock"></i> Private' : '<i class="fas fa-globe-asia"></i> Public'}</button>` : ''}
          ${isOwn ? `<button type="button" class="edit-post-btn" title="Edit Post" onclick="openEditPostModal('${post._id}')"><i class="fas fa-pen"></i></button>` : ''}
          ${canDelete ? `<button type="button" class="delete-post-btn" title="Delete Post" onclick="deletePost('${post._id}')"><i class="fas fa-trash"></i></button>` : ''}
        </div>
      </div>

      ${post.content ? `<div class="post-content" id="post-content-${post._id}" onclick="handlePostMediaTap(event, '${post._id}')">${formatPostText(post.content)}</div>` : ''}
      ${mediaHtml}
      ${renderPollHtml(post._id, post.poll)}
      ${renderReactionsBarHtml(post._id, post.reactions || [])}

      <div class="post-actions">
        <button type="button" class="like-btn ${isLiked ? 'liked' : ''}" id="like-btn-${post._id}" onclick="toggleLike('${post._id}')">
          <i class="${isLiked ? 'fas' : 'far'} fa-heart"></i>
          <span class="like-count">${(post.likes || []).length}</span>
        </button>
        <button type="button" onclick="openComments('${post._id}')">
          <i class="far fa-comment"></i>
          <span class="comment-count" id="comment-count-${post._id}">${(post.comments || []).length}</span>
        </button>
        <span class="post-views-pill" title="Post Views">
          <i class="far fa-eye"></i>
          <span class="view-count" id="view-count-${post._id}">${Math.max(post.views || 0, (post.viewedBy || []).length)}</span>
        </span>
        <button type="button" class="bookmark-btn ${isBookmarked ? 'bookmarked' : ''}" onclick="toggleBookmark('${post._id}', this)">
          <i class="${isBookmarked ? 'fas' : 'far'} fa-bookmark"></i>
        </button>
        <button type="button" class="share-btn" onclick="sharePost('${post._id}', '${escapeHtml(post.user.name)}')">
          <i class="fas fa-share-alt"></i>
        </button>
      </div>
    </div>
  `;
}

function handlePostMediaTap(e, postId) {
  const now = Date.now();
  if (lastTapPostId === postId && now - lastTapTime < 340) {
    const card = document.getElementById(`post-${postId}`);
    if (card) {
      const heart = document.createElement('i');
      heart.className = 'fas fa-heart heart-pop';
      card.appendChild(heart);
      setTimeout(() => heart.remove(), 780);
    }
    const likeBtn = document.getElementById(`like-btn-${postId}`);
    if (likeBtn && !likeBtn.classList.contains('liked')) {
      toggleLike(postId);
    }
    lastTapTime = 0;
  } else {
    lastTapPostId = postId;
    lastTapTime = now;
  }
}

async function votePoll(postId, optionIndex) {
  try {
    const res = await apiFetch(`/api/posts/${postId}/vote`, {
      method: 'POST',
      body: JSON.stringify({ optionIndex })
    });
    const el = document.getElementById(`poll-${postId}`);
    if (el && res.poll) {
      el.outerHTML = renderPollHtml(postId, res.poll);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function reactToPost(postId, emoji) {
  try {
    const res = await apiFetch(`/api/posts/${postId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji })
    });
    const el = document.getElementById(`reactions-${postId}`);
    if (el && res.reactions) {
      el.outerHTML = renderReactionsBarHtml(postId, res.reactions);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function toggleLike(postId) {
  const btn = document.getElementById(`like-btn-${postId}`);
  if (!btn) return;
  const countEl = btn.querySelector('.like-count');
  const icon = btn.querySelector('i');
  const wasLiked = btn.classList.contains('liked');
  const prevCount = parseInt(countEl.textContent, 10) || 0;

  btn.classList.toggle('liked', !wasLiked);
  icon.className = !wasLiked ? 'fas fa-heart' : 'far fa-heart';
  countEl.textContent = Math.max(0, prevCount + (wasLiked ? -1 : 1));

  try {
    const res = await apiFetch(`/api/posts/${postId}/like`, { method: 'PUT' });
    countEl.textContent = (res.likes || []).length;
    btn.classList.toggle('liked', !!res.liked);
    icon.className = res.liked ? 'fas fa-heart' : 'far fa-heart';
  } catch (err) {
    btn.classList.toggle('liked', wasLiked);
    icon.className = wasLiked ? 'fas fa-heart' : 'far fa-heart';
    countEl.textContent = prevCount;
    showToast(err.message, 'error');
  }
}

async function toggleBookmark(postId, btn) {
  try {
    const res = await apiFetch(`/api/posts/${postId}/bookmark`, { method: 'POST' });
    if (res.bookmarked) {
      bookmarkedPostIds.add(String(postId));
      btn.classList.add('bookmarked');
      btn.innerHTML = '<i class="fas fa-bookmark"></i>';
      showToast('Post saved!', 'success');
    } else {
      bookmarkedPostIds.delete(String(postId));
      btn.classList.remove('bookmarked');
      btn.innerHTML = '<i class="far fa-bookmark"></i>';
      showToast('Removed from saved posts', 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadBookmarks() {
  const modal = document.getElementById('bookmarks-modal');
  const list = document.getElementById('bookmarks-list');
  list.innerHTML = renderSkeletons(2);
  modal.classList.add('active');
  try {
    const posts = await apiFetch('/api/posts/bookmarks');
    bookmarkedPostIds = new Set(posts.map(p => String(p._id)));
    if (!posts.length) {
      list.innerHTML = '<div class="empty-state">No saved posts yet. Tap the bookmark icon on any post to save it here.</div>';
      return;
    }
    list.innerHTML = posts.map(renderPostCard).join('');
  } catch (err) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function sharePost(postId, authorName) {
  const url = `${window.location.origin}/?post=${postId}`;
  if (navigator.share) {
    navigator.share({ title: `Post by ${authorName} on Swarg Social`, url }).catch(() => {});
  } else {
    navigator.clipboard?.writeText(url);
    showToast('Post link copied!', 'success');
  }
}

async function submitNewPost() {
  const content = document.getElementById('post-content').value.trim();
  const pollVisible = !document.getElementById('poll-builder').classList.contains('hidden');
  const pollOptions = pollVisible
    ? Array.from(document.querySelectorAll('.poll-opt-input')).map(i => i.value.trim()).filter(Boolean)
    : [];

  if (!content && !pendingPostMedia.length && pollOptions.length < 2) {
    showToast('Write something, attach an image, or add at least 2 poll options.', 'warning');
    return;
  }

  const btn = document.getElementById('submit-post');
  const origBtnText = btn.textContent;
  btn.disabled = true;
  try {
    showLoading();
    const readyMedia = [];
    for (const item of pendingPostMedia) {
      if (item._file || item._blob) {
        const isVid = item.type === 'video';
        const uploadTarget = item._file || item._blob;
        try {
          const uploaded = await uploadFileDirectToCloudinary(uploadTarget, {
            folder: 'swarg_social/posts',
            resourceType: isVid ? 'video' : 'image',
            filename: item.name || (isVid ? 'post.mp4' : 'post.webp'),
            onProgress: (pct) => { btn.textContent = `Uploading ${pct}%...`; }
          });
          readyMedia.push({ url: uploaded.url, publicId: uploaded.publicId, type: isVid ? 'video' : 'image' });
        } catch (directErr) {
          if (isVid) throw directErr;
          const fallbackDataUrl = await blobToDataUrl(uploadTarget);
          readyMedia.push({ url: fallbackDataUrl, type: 'image' });
        }
        if (item._previewUrl) { try { URL.revokeObjectURL(item._previewUrl); } catch {} }
      } else {
        readyMedia.push(item);
      }
    }
    btn.textContent = origBtnText;
    const visibility = document.getElementById('post-visibility')?.value || 'public';
    const payload = { content, media: readyMedia, visibility };
    if (pollOptions.length >= 2) payload.poll = { options: pollOptions };
    await apiFetch('/api/posts', { method: 'POST', body: JSON.stringify(payload) });
    hideLoading();
    document.getElementById('create-post-modal').classList.remove('active');
    showToast('Post published!', 'success');
    if (currentView === 'feed') loadFeed(true);
    else if (currentView === 'profile') loadProfile(currentUser._id);
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  } finally {
    btn.textContent = origBtnText;
    btn.disabled = false;
  }
}

async function openEditPostModal(postId) {
  currentEditPostId = postId;
  try {
    const post = await apiFetch(`/api/posts/${postId}`);
    document.getElementById('edit-post-content').value = post.content || '';
    const visSel = document.getElementById('edit-post-visibility');
    if (visSel) visSel.value = post.visibility === 'private' ? 'private' : 'public';
    document.getElementById('edit-post-modal').classList.add('active');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function saveEditedPost() {
  if (!currentEditPostId) return;
  const content = document.getElementById('edit-post-content').value.trim();
  const visibility = document.getElementById('edit-post-visibility')?.value || 'public';
  try {
    await apiFetch(`/api/posts/${currentEditPostId}`, {
      method: 'PUT',
      body: JSON.stringify({ content, visibility })
    });
    const el = document.getElementById(`post-content-${currentEditPostId}`);
    if (el) el.innerHTML = formatPostText(content);
    updateVisibilityButtonUi(currentEditPostId, visibility);
    document.getElementById('edit-post-modal').classList.remove('active');
    showToast('Post updated!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function updateVisibilityButtonUi(postId, visibility) {
  const btn = document.getElementById(`vis-btn-${postId}`);
  if (!btn) return;
  const isPriv = visibility === 'private';
  btn.classList.toggle('is-private', isPriv);
  btn.innerHTML = isPriv ? '<i class="fas fa-lock"></i> Private' : '<i class="fas fa-globe-asia"></i> Public';
  btn.setAttribute('onclick', `togglePostVisibility('${postId}', '${isPriv ? 'public' : 'private'}')`);
}

async function togglePostVisibility(postId, nextVisibility) {
  try {
    const res = await apiFetch(`/api/posts/${postId}/visibility`, {
      method: 'POST',
      body: JSON.stringify({ visibility: nextVisibility })
    });
    updateVisibilityButtonUi(postId, res.visibility);
    showToast(
      res.visibility === 'private'
        ? '🔒 Post is now Private (Only you can see it)'
        : '🌍 Post is now Public (Visible to everyone)',
      'success'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deletePost(postId) {
  const ok = await showPopup('Delete Post', 'Are you sure you want to delete this post?', true);
  if (!ok) return;
  try {
    await apiFetch(`/api/posts/${postId}`, { method: 'DELETE' });
    document.getElementById(`post-${postId}`)?.remove();
    showToast('Post deleted', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openComments(postId) {
  currentCommentPostId = postId;
  const modal = document.getElementById('comments-modal');
  const list = document.getElementById('comments-list');
  list.innerHTML = renderSkeletons(2);
  modal.classList.add('active');
  try {
    const post = await apiFetch(`/api/posts/${postId}`);
    renderCommentsList(post);
  } catch (err) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderCommentsList(post) {
  const list = document.getElementById('comments-list');
  const comments = post.comments || [];
  const countEl = document.getElementById(`comment-count-${post._id}`);
  if (countEl) countEl.textContent = comments.length;

  if (!comments.length) {
    list.innerHTML = '<div class="empty-state">No comments yet. Be the first to comment!</div>';
    return;
  }
  list.innerHTML = comments.map(c => {
    const canDel =
      String(c.user?._id) === String(currentUser._id) ||
      String(post.user?._id) === String(currentUser._id) ||
      isOwner();
    return `
      <div class="comment-item" id="comment-${c._id}">
        ${getAvatarHtml(c.user, 34)}
        <div class="comment-body">
          <div style="display:flex;align-items:center;gap:4px;font-weight:600;cursor:pointer;" onclick="document.getElementById('comments-modal').classList.remove('active'); loadProfile('${c.user?._id}')">
            ${escapeHtml(c.user?.name || 'User')} ${renderBadges(c.user)}
          </div>
          <div style="margin-top:2px;">${formatPostText(c.text)}</div>
          <div class="comment-time">${timeAgo(c.createdAt)}</div>
        </div>
        ${canDel ? `<button type="button" class="delete-comment" onclick="deleteComment('${post._id}', '${c._id}')"><i class="fas fa-trash"></i></button>` : ''}
      </div>
    `;
  }).join('');
}

async function submitComment() {
  const input = document.getElementById('comment-input');
  const text = input.value.trim();
  if (!text || !currentCommentPostId) return;
  input.value = '';
  try {
    await apiFetch(`/api/posts/${currentCommentPostId}/comment`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    const post = await apiFetch(`/api/posts/${currentCommentPostId}`);
    renderCommentsList(post);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteComment(postId, commentId) {
  try {
    await apiFetch(`/api/posts/${postId}/comment/${commentId}`, { method: 'DELETE' });
    document.getElementById(`comment-${commentId}`)?.remove();
    const countEl = document.getElementById(`comment-count-${postId}`);
    if (countEl) countEl.textContent = Math.max(0, (parseInt(countEl.textContent, 10) || 1) - 1);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function toggleFollowFromPost(userId, btn) {
  const isFollowing = btn.classList.contains('following');
  try {
    await apiFetch(`/api/follow/${userId}`, { method: isFollowing ? 'DELETE' : 'POST' });
    btn.classList.toggle('following', !isFollowing);
    btn.textContent = !isFollowing ? 'Following' : 'Follow';
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ========== NOTIFICATIONS (FULL OVERHAUL) ==========
async function loadNotifications(showSkeleton = true) {
  const area = document.getElementById('content-area');
  if (showSkeleton) {
    area.innerHTML = `
      <div class="notifications-header">
        <h3>Notifications</h3>
        <div class="notifications-actions">
          <button type="button" class="btn-secondary" style="padding:6px 12px;font-size:0.78rem;" onclick="markAllNotificationsRead()">Mark all read</button>
          <button type="button" class="btn-secondary" style="padding:6px 12px;font-size:0.78rem;color:var(--accent);" onclick="clearAllNotifications()">Clear all</button>
        </div>
      </div>
      <div id="notif-view-list">${renderSkeletons(3)}</div>
    `;
  }

  try {
    const notifs = await apiFetch('/api/notifications');
    const unread = notifs.filter(n => !n.read).length;
    unreadNotifCount = unread;
    updateBadgeEl('notif-badge', unreadNotifCount);

    const list = document.getElementById('notif-view-list');
    if (!list) return;
    if (!notifs.length) {
      list.innerHTML = `<div class="empty-state"><i class="far fa-bell-slash" style="font-size:2rem;display:block;margin-bottom:10px;opacity:0.6;"></i>You're all caught up! No notifications right now.</div>`;
      return;
    }

    list.innerHTML = notifs.map(n => {
      const avatar = n.from
        ? getAvatarHtml(n.from, 42)
        : `<div class="default-avatar" style="width:42px;height:42px;font-size:18px;">📢</div>`;
      const targetPostId = n.post?._id || '';
      const targetFromId = n.from?._id || '';
      return `
        <div class="notification-item ${n.read ? '' : 'unread'}" id="notif-${n._id}" onclick="handleNotificationClick('${n._id}', '${escapeHtml(n.type)}', '${targetPostId}', '${targetFromId}')">
          ${avatar}
          <div class="notification-content">
            <div class="notification-text">${escapeHtml(n.message || 'New notification')}</div>
            <div class="notification-time">${timeAgo(n.createdAt)}</div>
          </div>
          <button type="button" class="delete-notif-btn" title="Remove notification" onclick="event.stopPropagation(); deleteNotification('${n._id}')">
            <i class="fas fa-times"></i>
          </button>
        </div>
      `;
    }).join('');
  } catch (err) {
    const list = document.getElementById('notif-view-list');
    if (list) list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function handleNotificationClick(notifId, type, postId, fromId) {
  const el = document.getElementById(`notif-${notifId}`);
  if (el && el.classList.contains('unread')) {
    el.classList.remove('unread');
    unreadNotifCount = Math.max(0, unreadNotifCount - 1);
    updateBadgeEl('notif-badge', unreadNotifCount);
    apiFetch(`/api/notifications/${notifId}/read`, { method: 'POST' }).catch(() => {});
  }

  if ((type === 'like' || type === 'comment' || type === 'post') && postId) {
    openComments(postId);
  } else if (type === 'follow' && fromId) {
    loadProfile(fromId);
  } else if (type === 'message' && fromId) {
    try {
      const user = await apiFetch(`/api/users/${fromId}`);
      openPrivateChat(user);
    } catch {
      switchView('chats');
    }
  } else if (type === 'group_message' || type === 'group_add' || type === 'group_admin') {
    switchView('chats');
  }
}

async function markAllNotificationsRead() {
  try {
    await apiFetch('/api/notifications/read-all', { method: 'POST' });
    unreadNotifCount = 0;
    updateBadgeEl('notif-badge', 0);
    document.querySelectorAll('.notification-item.unread').forEach(el => el.classList.remove('unread'));
    showToast('All notifications marked as read', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function clearAllNotifications() {
  const ok = await showPopup('Clear Notifications', 'Delete all your notifications?', true);
  if (!ok) return;
  try {
    await apiFetch('/api/notifications/clear', { method: 'POST' });
    unreadNotifCount = 0;
    updateBadgeEl('notif-badge', 0);
    loadNotifications(false);
    showToast('Notifications cleared', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteNotification(notifId) {
  try {
    const el = document.getElementById(`notif-${notifId}`);
    if (el?.classList.contains('unread')) {
      unreadNotifCount = Math.max(0, unreadNotifCount - 1);
      updateBadgeEl('notif-badge', unreadNotifCount);
    }
    el?.remove();
    await apiFetch(`/api/notifications/${notifId}`, { method: 'DELETE' });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ========== SEARCH VIEW ==========
async function loadSearchView(silent = false) {
  const area = document.getElementById('content-area');
  if (!silent || !document.getElementById('global-search-input')) area.innerHTML = `
    <div class="search-box glass-card">
      <i class="fas fa-search"></i>
      <input type="text" id="global-search-input" placeholder="Search people by name, @username, or SSN...">
    </div>
    <div id="trending-container"></div>
    <div id="suggestions-container"></div>
    <div id="search-results">${renderSkeletons(3)}</div>
  `;

  document.getElementById('global-search-input')?.addEventListener('input', (e) => {
    clearTimeout(searchDebounce);
    const q = e.target.value.trim();
    searchDebounce = setTimeout(() => runUserSearch(q), 260);
  });

  try {
    const [trending, suggestions, allUsers] = await Promise.all([
      apiFetch('/api/posts/trending').catch(() => ({ hashtags: [], topPosts: [] })),
      apiFetch('/api/users/suggestions').catch(() => []),
      apiFetch('/api/users/all?page=1').catch(() => [])
    ]);

    const trendBox = document.getElementById('trending-container');
    if (trendBox && (trending.hashtags?.length || trending.topPosts?.length)) {
      const tagsHtml = (trending.hashtags || []).map(h =>
        `<span class="trending-chip" onclick="filterByTag('${escapeHtml(h.tag)}')">#${escapeHtml(h.tag)} (${h.count})</span>`
      ).join('');
      trendBox.innerHTML = `
        <div class="trending-box">
          <h4 style="font-size:0.9rem;"><i class="fas fa-fire" style="color:#f59e0b;margin-right:6px;"></i>Trending on Swarg</h4>
          ${tagsHtml ? `<div class="trending-chips">${tagsHtml}</div>` : '<p style="font-size:0.78rem;color:var(--text-secondary);margin-top:6px;">Use #hashtags in your posts to trend here!</p>'}
        </div>
      `;
    }

    const sugBox = document.getElementById('suggestions-container');
    if (sugBox && suggestions.length) {
      sugBox.innerHTML = `
        <p style="font-size:0.84rem;color:var(--text-secondary);margin-bottom:6px;padding-left:4px;">Suggested for you</p>
        <div class="suggestions-row">
          ${suggestions.map(u => `
            <div class="suggestion-item" onclick="loadProfile('${u._id}')">
              ${getAvatarHtml(u, 56)}
              <span>${escapeHtml(u.name)}</span>
            </div>
          `).join('')}
        </div>
      `;
    }
    renderUserSearchResults(allUsers || []);
  } catch (err) {
    document.getElementById('search-results').innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function runUserSearch(q) {
  const container = document.getElementById('search-results');
  if (!container) return;
  try {
    const users = q
      ? await apiFetch(`/api/users/search?q=${encodeURIComponent(q)}`)
      : await apiFetch('/api/users/all?page=1');
    renderUserSearchResults(users || []);
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderUserSearchResults(users) {
  const container = document.getElementById('search-results');
  if (!container) return;
  if (!users.length) {
    container.innerHTML = '<div class="empty-state">No users found.</div>';
    return;
  }
  container.innerHTML = users.map(u => `
    <div class="user-item" onclick="loadProfile('${u._id}')">
      ${getAvatarHtml(u, 48)}
      <div class="user-info">
        <h4>${escapeHtml(u.name)} ${renderBadges(u)}</h4>
        <p>@${escapeHtml(u.username)} · ${escapeHtml(u.ssn || '')}</p>
      </div>
      <div class="user-item-actions" onclick="event.stopPropagation()">
        <button type="button" class="btn-secondary" style="padding:7px 12px;font-size:0.78rem;" onclick="toggleFollowUserItem('${u._id}', this)">
          ${u.isFollowing ? 'Following' : 'Follow'}
        </button>
        <button type="button" class="btn-primary chat-btn" onclick="openPrivateChat(${escapeHtml(JSON.stringify({ _id: u._id, name: u.name, username: u.username, profilePic: u.profilePic, verified: u.verified, ownerBadge: u.ownerBadge }))})">
          <i class="fas fa-comment"></i>
        </button>
      </div>
    </div>
  `).join('');
}

async function toggleFollowUserItem(userId, btn) {
  const isFollowing = btn.textContent.trim() === 'Following';
  try {
    await apiFetch(`/api/follow/${userId}`, { method: isFollowing ? 'DELETE' : 'POST' });
    btn.textContent = isFollowing ? 'Follow' : 'Following';
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ========== PROFILE VIEW (COVER BANNER, PRIVATE LOCK, OWNER POWERS) ==========
async function openProfileByUsername(username) {
  if (!username) return;
  await loadProfile(username);
}

async function loadProfile(identifier, silent = false) {
  window._lastViewedProfileId = identifier;
  const area = document.getElementById('content-area');
  if (!silent) area.innerHTML = renderSkeletons(2);
  try {
    const isDirectOwn = currentUser && String(identifier) === String(currentUser._id);
    let user, posts;
    if (isDirectOwn) {
      const [uRes, pRes] = await Promise.all([
        apiFetch(`/api/users/${encodeURIComponent(identifier)}`),
        apiFetch(`/api/posts/user/${encodeURIComponent(identifier)}`).catch(() => [])
      ]);
      user = uRes;
      posts = pRes;
    } else {
      user = await apiFetch(`/api/users/${encodeURIComponent(identifier)}`);
    }
    const isOwn = String(user._id) === String(currentUser._id);
    if (isOwn) currentUser = { ...currentUser, ...user };
    else apiFetch(`/api/users/${user._id}/view`, { method: 'POST' }).catch(() => {});

    const isLockedForMe = Boolean(user.isPrivate && !isOwn && !user.isFollowing && !isOwner());
    if (!isDirectOwn) {
      posts = isLockedForMe ? [] : await apiFetch(`/api/posts/user/${user._id}`).catch(() => []);
    }

    const coverStyle = user.coverBanner
      ? `style="background-image:url('${escapeHtml(user.coverBanner)}')"`
      : '';

    const aboutData = user.aboutAccount || {
      visible: !isLockedForMe,
      joinedAt: user.createdAt || null,
      location: user.accountCountry || '',
      vpnWarning: false,
      googleVerified: Boolean(user.googleUid)
    };
    window._lastProfileAbout = {
      name: user.name || user.username,
      username: user.username,
      id: user._id,
      ...aboutData
    };
    const aboutButtonRow = aboutData.visible ? `
      <div class="detail-item" style="cursor:pointer;justify-content:space-between;padding:8px 12px;border-radius:10px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);margin-top:4px;" onclick="openAboutAccountModal()">
        <span style="display:flex;align-items:center;gap:8px;font-size:0.86rem;color:var(--text-secondary);">
          <i class="fas fa-info-circle" style="color:var(--accent-primary);"></i>
          <span>About this account</span>
          ${aboutData.googleVerified ? '<span style="display:inline-flex;align-items:center;gap:4px;font-size:0.74rem;padding:2px 7px;border-radius:999px;background:rgba(34,197,94,0.16);color:#4ade80;font-weight:600;"><i class="fas fa-check-circle"></i> Google</span>' : ''}
        </span>
        <i class="fas fa-chevron-right" style="font-size:0.75rem;color:var(--text-secondary);"></i>
      </div>` : '';

    const detailRows = [
      user.bio ? `<div class="detail-item"><i class="fas fa-quote-left"></i><span>${escapeHtml(user.bio)}</span></div>` : '',
      user.work ? `<div class="detail-item"><i class="fas fa-briefcase"></i><span>${escapeHtml(user.work)}</span></div>` : '',
      user.education ? `<div class="detail-item"><i class="fas fa-graduation-cap"></i><span>${escapeHtml(user.education)}</span></div>` : '',
      user.location ? `<div class="detail-item"><i class="fas fa-map-marker-alt"></i><span>${escapeHtml(user.location)}</span></div>` : '',
      user.relationship ? `<div class="detail-item"><i class="fas fa-heart"></i><span>${escapeHtml(user.relationship)}</span></div>` : '',
      aboutButtonRow
    ].filter(Boolean).join('');

    const ownerQuickBar = isOwner() && !isOwn ? `
      <div class="owner-quick-bar">
        <button type="button" class="btn-secondary" style="padding:7px 14px;font-size:0.8rem;" onclick="ownerToggleVerify('${user._id}', ${!user.verified}, true)">
          <i class="fas fa-check-circle" style="color:#0095F6;"></i> ${user.verified ? 'Remove Blue Tick' : 'Give Blue Tick'}
        </button>
        <button type="button" class="btn-secondary" style="padding:7px 14px;font-size:0.8rem;" onclick="ownerToggleCustomLocation('${user._id}', ${!user.canCustomLocation})">
          <i class="fas fa-globe" style="color:#4ade80;"></i> ${user.canCustomLocation ? 'Revoke Custom Country' : 'Allow Custom Country'}
        </button>
        <button type="button" class="btn-danger" style="width:auto;padding:7px 14px;font-size:0.8rem;" onclick="ownerDeleteUser('${user._id}', '${escapeHtml(user.username)}', true)">
          <i class="fas fa-user-slash"></i> Delete Account
        </button>
      </div>
    ` : '';

    window._lastProfilePosts = Array.isArray(posts) ? posts : [];
    window._lastProfileIsOwn = isOwn;
    const broadcastCard = isOwn && isOwner() ? `
      <div class="user-item" style="margin-bottom:14px;" onclick="openOwnerPanel()">
        <div class="default-avatar" style="width:48px;height:48px;font-size:20px;background:linear-gradient(135deg,#0095F6,#6366f1);">S</div>
        <div class="user-info">
          <h4>Swarg Social ${getVerifiedBadgeSvg()}</h4>
          <p>Owner Pro Panel · Broadcast, Blue Tick &amp; AI Testing</p>
        </div>
        <i class="fas fa-crown" style="color:#facc15;font-size:1.2rem;"></i>
      </div>
    ` : '';

    area.innerHTML = `
      <div class="profile-card-wrap">
        <div class="profile-cover" ${coverStyle}></div>
        ${isOwn ? `<div class="settings-icon" onclick="document.getElementById('settings-modal').classList.add('active')" title="Settings"><i class="fas fa-cog"></i></div>` : ''}
        <div class="profile-header">
          ${getAvatarHtml(user, 88, 'profile-avatar')}
          <h2 style="margin-top:10px;display:flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap;">
            ${escapeHtml(user.name)} ${renderBadges(user)}
          </h2>
          <p style="color:var(--text-secondary);font-size:0.9rem;margin-top:2px;">
            @${escapeHtml(user.username)} ${user.isPrivate ? '<i class="fas fa-lock" title="Private Account" style="font-size:0.78rem;margin-left:4px;"></i>' : ''}
          </p>
          <p style="color:var(--text-secondary);font-size:0.82rem;margin-top:4px;">Swarg SSN: ${escapeHtml(user.ssn || '')}</p>

          <div class="profile-stats">
            <div class="stat" onclick="openFollowersModal('${user._id}')">
              <div class="stat-number" id="profile-followers-count">${user.followersCount || 0}</div>
              <div class="stat-label">Followers</div>
            </div>
            <div class="stat" onclick="openFollowingModal('${user._id}')">
              <div class="stat-number">${user.followingCount || 0}</div>
              <div class="stat-label">Following</div>
            </div>
            <div class="stat">
              <div class="stat-number">${user.postsCount || posts.length}</div>
              <div class="stat-label">Posts</div>
            </div>
          </div>

          <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;justify-content:center;">
            ${isOwn
              ? `<button type="button" class="btn-secondary" onclick="openEditProfileModal()"><i class="fas fa-pen"></i> Edit Profile</button>`
              : `
                <button type="button" class="${user.isFollowing ? 'btn-secondary' : 'btn-primary'}" id="profile-follow-btn" onclick="toggleProfileFollow('${user._id}')">
                  ${user.isFollowing ? 'Following' : 'Follow'}
                </button>
                <button type="button" class="btn-secondary" onclick="openPrivateChat(${escapeHtml(JSON.stringify({ _id: user._id, name: user.name, username: user.username, profilePic: user.profilePic, verified: user.verified, ownerBadge: user.ownerBadge }))})">
                  <i class="fas fa-comment"></i> Message
                </button>
              `
            }
          </div>
          ${ownerQuickBar}
        </div>
      </div>

      ${detailRows ? `<div class="profile-details">${detailRows}</div>` : ''}
      ${broadcastCard}

      ${!isLockedForMe ? `
        <div class="profile-tabs-bar">
          <button type="button" class="profile-tab-btn active" onclick="switchProfileSubTab('posts', this)"><i class="fas fa-th-large"></i> Posts</button>
          <button type="button" class="profile-tab-btn" onclick="switchProfileSubTab('media', this)"><i class="fas fa-photo-video"></i> Media</button>
          <button type="button" class="profile-tab-btn" onclick="switchProfileSubTab('saved', this)"><i class="fas fa-bookmark"></i> ${isOwn ? 'Saved' : 'Liked'}</button>
        </div>` : ''}
      <div id="profile-posts">
        ${isLockedForMe
          ? `<div class="private-lock-card"><i class="fas fa-lock"></i><h3>This Account is Private</h3><p style="color:var(--text-secondary);font-size:0.88rem;margin-top:6px;">Follow @${escapeHtml(user.username)} to see their posts and updates.</p></div>`
          : (posts.length ? posts.map(renderPostCard).join('') : '<div class="empty-state">No posts yet.</div>')
        }
      </div>
    `;
  } catch (err) {
    area.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function toggleProfileFollow(userId) {
  const btn = document.getElementById('profile-follow-btn');
  if (!btn) return;
  const isFollowing = btn.textContent.trim() === 'Following';
  try {
    await apiFetch(`/api/follow/${userId}`, { method: isFollowing ? 'DELETE' : 'POST' });
    loadProfile(userId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openFollowersModal(userId) {
  const modal = document.getElementById('followers-modal');
  const list = document.getElementById('followers-list');
  list.innerHTML = renderSkeletons(2);
  modal.classList.add('active');
  try {
    const users = await apiFetch(`/api/users/${userId}/followers`);
    list.innerHTML = users.length
      ? users.map(u => `
          <div class="user-item" onclick="document.getElementById('followers-modal').classList.remove('active'); loadProfile('${u._id}')">
            ${getAvatarHtml(u, 42)}
            <div class="user-info"><h4>${escapeHtml(u.name)} ${renderBadges(u)}</h4><p>@${escapeHtml(u.username)}</p></div>
          </div>
        `).join('')
      : '<div class="empty-state">No followers yet.</div>';
  } catch (err) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function openFollowingModal(userId) {
  const modal = document.getElementById('following-modal');
  const list = document.getElementById('following-list');
  list.innerHTML = renderSkeletons(2);
  modal.classList.add('active');
  try {
    const users = await apiFetch(`/api/users/${userId}/following`);
    list.innerHTML = users.length
      ? users.map(u => `
          <div class="user-item" onclick="document.getElementById('following-modal').classList.remove('active'); loadProfile('${u._id}')">
            ${getAvatarHtml(u, 42)}
            <div class="user-info"><h4>${escapeHtml(u.name)} ${renderBadges(u)}</h4><p>@${escapeHtml(u.username)}</p></div>
          </div>
        `).join('')
      : '<div class="empty-state">Not following anyone yet.</div>';
  } catch (err) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function showProfileViews() {
  const modal = document.getElementById('profile-views-modal');
  const list = document.getElementById('profile-views-list');
  list.innerHTML = renderSkeletons(2);
  modal.classList.add('active');
  try {
    const views = await apiFetch('/api/users/me/profile-views');
    list.innerHTML = views.length
      ? views.map(v => `
          <div class="user-item" onclick="document.getElementById('profile-views-modal').classList.remove('active'); loadProfile('${v.viewer._id}')">
            ${getAvatarHtml(v.viewer, 42)}
            <div class="user-info">
              <h4>${escapeHtml(v.viewer.name)} ${renderBadges(v.viewer)}</h4>
              <p>Viewed ${timeAgo(v.viewedAt)}</p>
            </div>
          </div>
        `).join('')
      : '<div class="empty-state">No recent profile views yet.</div>';
  } catch (err) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function openEditProfileModal() {
  pendingEditDp = null;
  pendingEditCover = null;
  document.getElementById('edit-profile-pic').src = currentUser.profilePic || 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect width="90" height="90" fill="%236366f1"/></svg>';
  document.getElementById('edit-cover-preview').innerHTML = currentUser.coverBanner
    ? `<img src="${escapeHtml(currentUser.coverBanner)}" style="width:100%;height:70px;object-fit:cover;border-radius:12px;">`
    : '';
  document.getElementById('edit-is-private').checked = !!currentUser.isPrivate;
  document.getElementById('edit-name').value = currentUser.name || '';
  document.getElementById('edit-username').value = currentUser.username || '';
  document.getElementById('edit-bio').value = currentUser.bio || '';
  document.getElementById('edit-work').value = currentUser.work || '';
  document.getElementById('edit-education').value = currentUser.education || '';
  document.getElementById('edit-location').value = currentUser.location || '';
  document.getElementById('edit-relationship').value = currentUser.relationship || '';
  document.getElementById('edit-password').value = '';
  document.getElementById('delete-password').value = '';
  document.getElementById('edit-profile-modal').classList.add('active');
}

async function saveProfileChanges() {
  const payload = {
    name: document.getElementById('edit-name').value.trim(),
    username: document.getElementById('edit-username').value.trim(),
    bio: document.getElementById('edit-bio').value.trim(),
    work: document.getElementById('edit-work').value.trim(),
    education: document.getElementById('edit-education').value.trim(),
    location: document.getElementById('edit-location').value.trim(),
    relationship: document.getElementById('edit-relationship').value,
    isPrivate: document.getElementById('edit-is-private').checked
  };
  const newPass = document.getElementById('edit-password').value;
  if (newPass) payload.password = newPass;
  if (pendingEditDp) payload.profilePic = pendingEditDp;
  if (pendingEditCover) payload.coverBanner = pendingEditCover;

  try {
    showLoading();
    const updated = await apiFetch('/api/users/me', { method: 'PUT', body: JSON.stringify(payload) });
    currentUser = { ...currentUser, ...updated };
    hideLoading();
    document.getElementById('edit-profile-modal').classList.remove('active');
    showToast('Profile updated!', 'success');
    loadProfile(currentUser._id);
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  }
}

async function handleDeleteMyAccount() {
  const password = document.getElementById('delete-password')?.value || '';
  if (!password) {
    showToast('Please enter your password to confirm account deletion.', 'warning');
    return;
  }
  const ok = await showPopup('Delete Account Permanently', 'This will erase your profile, posts, and messages forever. Continue?', true);
  if (!ok) return;
  try {
    showLoading();
    await apiFetch('/api/users/me/delete', {
      method: 'POST',
      body: JSON.stringify({ password })
    });
    hideLoading();
    showToast('Your account has been permanently deleted.', 'success');
    logout(true);
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  }
}

// ========== OWNER PRO CONTROL PANEL (STRICTLY @amar) ==========
async function openOwnerPanel() {
  if (!isOwner()) {
    showToast('Owner privileges required', 'error');
    return;
  }
  const modal = document.getElementById('owner-panel-modal');
  const body = document.getElementById('owner-panel-body');
  body.innerHTML = renderSkeletons(2);
  modal.classList.add('active');

  try {
    const data = await apiFetch('/api/admin/overview');
    ownerUsersCache = data.users || [];
    body.innerHTML = `
      <div class="owner-stats-grid" style="grid-template-columns:repeat(2,1fr);">
        <div class="owner-stat-box"><strong>${data.stats?.totalUsers || 0}</strong><span>Total Users</span></div>
        <div class="owner-stat-box"><strong>${data.stats?.totalPosts || 0}</strong><span>Total Posts</span></div>
        <div class="owner-stat-box"><strong>${data.stats?.totalMessages || 0}</strong><span>Total Messages</span></div>
        <div class="owner-stat-box"><strong>${data.stats?.onlineCount || 0}</strong><span>Online Now</span></div>
      </div>

      ${data.topPosts?.length ? `
        <div class="owner-section">
          <h4><i class="fas fa-chart-line" style="color:#38bdf8;"></i> Top Engaging Posts</h4>
          ${data.topPosts.map(tp => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:0.8rem;">
              <div style="min-width:0;padding-right:8px;">
                <strong>@${escapeHtml(tp.username)}</strong>: <span style="color:var(--text-secondary);">${escapeHtml(tp.preview)}</span>
              </div>
              <span style="color:var(--primary-light);font-weight:700;flex-shrink:0;">🔥 ${tp.engagement}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="owner-section">
        <h4><i class="fas fa-robot" style="color:var(--primary-light);"></i> Secret AI QA Testing Access</h4>
        <div class="toggle-row" style="margin-bottom:10px;">
          <div>
            <strong>AI Testing Mode</strong>
            <p style="font-size:0.76rem;color:var(--text-secondary);">Allows your AI assistant to test via secret link only</p>
          </div>
          <label class="switch">
            <input type="checkbox" id="owner-ai-toggle" ${data.aiTestEnabled ? 'checked' : ''} onchange="ownerToggleAiTest(this.checked)">
            <span class="slider"></span>
          </label>
        </div>
        <div style="display:flex;gap:8px;">
          <input type="text" id="owner-ai-url" class="modal-input" style="margin-bottom:0;font-size:0.8rem;" value="${escapeHtml(data.aiTestUrl || '')}" readonly>
          <button type="button" class="btn-secondary" onclick="copyOwnerAiUrl()"><i class="fas fa-copy"></i></button>
        </div>
      </div>

      <div class="owner-section">
        <h4><i class="fas fa-bullhorn" style="color:#facc15;"></i> Official Swarg Broadcast</h4>
        <textarea id="owner-broadcast-text" class="modal-textarea" style="min-height:80px;margin-bottom:8px;" placeholder="Send an official announcement to every Swarg Social user..."></textarea>
        <button type="button" class="btn-primary" style="width:100%;" onclick="sendOwnerBroadcast()">Send Broadcast to All</button>
      </div>

      <div class="owner-section">
        <h4><i class="fas fa-users-cog" style="color:var(--secondary);"></i> Manage Accounts (${ownerUsersCache.length})</h4>
        <input type="text" id="owner-user-filter" class="modal-input" placeholder="Filter users by name or @username..." oninput="renderOwnerUsersList(this.value)">
        <div id="owner-users-list"></div>
      </div>
    `;
    renderOwnerUsersList('');
  } catch (err) {
    body.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderOwnerUsersList(filterText = '') {
  const list = document.getElementById('owner-users-list');
  if (!list) return;
  const q = filterText.trim().toLowerCase();
  const filtered = ownerUsersCache.filter(u =>
    !q || (u.name || '').toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q)
  );
  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state" style="padding:16px;">No matching users.</div>';
    return;
  }
  list.innerHTML = filtered.map(u => {
    const isSelf = String(u._id) === String(currentUser._id);
    return `
      <div class="user-item" style="margin-bottom:8px;padding:10px;" onclick="document.getElementById('owner-panel-modal').classList.remove('active'); loadProfile('${u._id}')">
        ${getAvatarHtml(u, 38)}
        <div class="user-info">
          <h4 style="font-size:0.88rem;">${escapeHtml(u.name)} ${renderBadges(u)}</h4>
          <p style="font-size:0.74rem;">@${escapeHtml(u.username)}</p>
        </div>
        <div class="user-item-actions" onclick="event.stopPropagation()">
          <button type="button" class="btn-secondary" style="padding:5px 9px;font-size:0.74rem;" title="Toggle Verified Blue Tick" onclick="ownerToggleVerify('${u._id}', ${!u.verified}, false)">
            <i class="fas fa-check-circle" style="color:${u.verified ? '#0095F6' : 'var(--text-secondary)'};"></i>
          </button>
          ${!isSelf ? `<button type="button" class="btn-secondary" style="padding:5px 9px;font-size:0.74rem;" title="${u.suspended ? 'Unsuspend User' : 'Suspend User'}" onclick="ownerToggleSuspend('${u._id}', ${!u.suspended})"><i class="fas fa-ban" style="color:${u.suspended ? '#ef4444' : 'var(--text-secondary)'};"></i></button>` : ''}
          ${!isSelf ? `<button type="button" class="delete-post-btn" title="Delete User Account" onclick="ownerDeleteUser('${u._id}', '${escapeHtml(u.username)}', false)"><i class="fas fa-trash"></i></button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

async function ownerToggleAiTest(enabled) {
  try {
    const res = await apiFetch('/api/admin/ai-test-toggle', {
      method: 'POST',
      body: JSON.stringify({ enabled })
    });
    showToast(`AI Testing Mode turned ${res.aiTestEnabled ? 'ON' : 'OFF'}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function copyOwnerAiUrl() {
  const val = document.getElementById('owner-ai-url')?.value;
  if (val) {
    navigator.clipboard?.writeText(val);
    showToast('Secret AI Test Link copied!', 'success');
  }
}

async function sendOwnerBroadcast() {
  const input = document.getElementById('owner-broadcast-text');
  const message = input?.value.trim();
  if (!message) {
    showToast('Write a broadcast message first.', 'warning');
    return;
  }
  try {
    await apiFetch('/api/broadcast', { method: 'POST', body: JSON.stringify({ message }) });
    input.value = '';
    showToast('Official broadcast sent to all users!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function ownerToggleVerify(userId, verified, fromProfile = false) {
  try {
    await apiFetch(`/api/admin/users/${userId}/verify`, {
      method: 'POST',
      body: JSON.stringify({ verified })
    });
    showToast(verified ? 'Blue Tick granted!' : 'Blue Tick removed', 'success');
    if (fromProfile) {
      loadProfile(userId);
    } else {
      const target = ownerUsersCache.find(u => String(u._id) === String(userId));
      if (target) target.verified = verified;
      renderOwnerUsersList(document.getElementById('owner-user-filter')?.value || '');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function ownerToggleSuspend(userId, suspended) {
  try {
    await apiFetch(`/api/admin/users/${userId}/suspend`, {
      method: 'POST',
      body: JSON.stringify({ suspended })
    });
    const target = ownerUsersCache.find(u => String(u._id) === String(userId));
    if (target) target.suspended = suspended;
    renderOwnerUsersList(document.getElementById('owner-user-filter')?.value || '');
    showToast(suspended ? 'Account suspended!' : 'Account unsuspended!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function ownerDeleteUser(userId, username, fromProfile = false) {
  const ok = await showPopup('Owner Delete Account', `Permanently delete @${username} and all their posts & messages?`, true);
  if (!ok) return;
  try {
    showLoading();
    await apiFetch(`/api/admin/users/${userId}/delete`, { method: 'POST' });
    hideLoading();
    showToast(`@${username} permanently deleted by Owner`, 'success');
    if (fromProfile) {
      switchView('search');
    } else {
      ownerUsersCache = ownerUsersCache.filter(u => String(u._id) !== String(userId));
      renderOwnerUsersList(document.getElementById('owner-user-filter')?.value || '');
    }
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  }
}

// ========== CHATS, GROUPS, CONTACTS (MOBILE 100DVH + TYPING) ==========
function loadChatsView(activeTab = 'chats', silent = false) {
  const area = document.getElementById('content-area');
  if (!silent || !document.getElementById('chats-view')) area.innerHTML = `
    <div id="chats-view">
      <div class="chats-header">
        <h3>Messages</h3>
        <button type="button" onclick="document.getElementById('new-chat-modal').classList.add('active')" title="New Chat or Group"><i class="fas fa-plus"></i></button>
      </div>
      <div class="chats-tabs">
        <button type="button" class="chat-tab ${activeTab === 'chats' ? 'active' : ''}" onclick="switchChatTab('chats', this)">Chats</button>
        <button type="button" id="calls-tab-btn" class="chat-tab ${activeTab === 'calls' ? 'active' : ''}" onclick="switchChatTab('calls', this)">Calls <span id="calls-tab-badge" class="calls-tab-badge hidden"></span></button>
        <button type="button" class="chat-tab ${activeTab === 'groups' ? 'active' : ''}" onclick="switchChatTab('groups', this)">Groups</button>
        <button type="button" class="chat-tab ${activeTab === 'contacts' ? 'active' : ''}" onclick="switchChatTab('contacts', this)">Contacts</button>
      </div>
      <div id="chats-list-container" class="chats-list">${renderSkeletons(2)}</div>
    </div>
  `;
  if (activeTab === 'chats') loadChatsList();
  else if (activeTab === 'calls') loadCallsList();
  else if (activeTab === 'groups') loadGroupsList();
  else loadContactsList();
  refreshCallsBadge();
}

function switchChatTab(tab, btn) {
  document.querySelectorAll('.chat-tab').forEach(b => b.classList.remove('active'));
  btn?.classList.add('active');
  if (tab === 'chats') loadChatsList();
  else if (tab === 'calls') loadCallsList();
  else if (tab === 'groups') loadGroupsList();
  else loadContactsList();
}

async function loadChatsList() {
  const container = document.getElementById('chats-list-container');
  if (!container) return;
  try {
    const chats = await apiFetch('/api/chats');
    unreadChatCount = chats.reduce((s, c) => s + (c.unreadCount || 0), 0);
    updateBadgeEl('chat-badge', unreadChatCount);

    if (!chats.length) {
      container.innerHTML = '<div class="empty-state">No conversations yet. Search for someone or tap + to start chatting!</div>';
      return;
    }
    container.innerHTML = chats.filter(c => c.otherUser).map(c => {
      const u = c.otherUser;
      const isOnline = onlineUserIds.has(String(u._id));
      const lastText = c.lastMessage?.content || (c.lastMessage?.media?.length ? '📷 Photo' : 'Start chatting');
      return `
        <div class="chat-item" data-chat-id="${c._id}" data-chat-name="${escapeHtml(u.name || 'Chat')}" onclick='if(window._swargLPTriggered){window._swargLPTriggered=false;return;} openPrivateChat(${escapeHtml(JSON.stringify(u))}, "${c._id}")'>
          <div style="position:relative;">
            ${u.isDeletedAccount ? '<div class="deleted-avatar-circle" style="width:48px;height:48px;font-size:1.1rem;"><i class="fas fa-user-slash"></i></div>' : getAvatarHtml(u, 48)}
            ${(!u.isDeletedAccount && isOnline) ? '<span style="position:absolute;bottom:2px;right:2px;width:11px;height:11px;border-radius:50%;background:#10b981;border:2px solid var(--bg);"></span>' : ''}
          </div>
          <div class="chat-info">
            <div class="chat-name">${escapeHtml(u.name)} ${renderBadges(u)}</div>
            <div class="chat-last">${escapeHtml(lastText)}</div>
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
            <div class="chat-time">${timeAgo(c.updatedAt)}</div>
            ${c.unreadCount > 0 ? `<div class="unread-badge">${c.unreadCount}</div>` : ''}
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadGroupsList() {
  const container = document.getElementById('chats-list-container');
  if (!container) return;
  try {
    const groups = await apiFetch('/api/groups');
    if (!groups.length) {
      container.innerHTML = '<div class="empty-state">No groups yet. Tap + to create a group!</div>';
      return;
    }
    container.innerHTML = groups.map(g => `
      <div class="chat-item" onclick='openGroupChat(${escapeHtml(JSON.stringify({ _id: g._id, name: g.name, dp: g.dp, memberCount: (g.members || []).length }))})'>
        ${g.dp ? `<img src="${escapeHtml(g.dp)}" alt="${escapeHtml(g.name)}">` : `<div class="default-avatar" style="width:48px;height:48px;font-size:18px;">${escapeHtml((g.name || 'G').charAt(0))}</div>`}
        <div class="chat-info">
          <div class="chat-name">${escapeHtml(g.name)}</div>
          <div class="chat-last">${g.lastMessage?.content ? escapeHtml(g.lastMessage.content) : `${(g.members || []).length} members`}</div>
        </div>
        <div class="chat-time">${timeAgo(g.updatedAt)}</div>
      </div>
    `).join('');
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadContactsList() {
  const container = document.getElementById('chats-list-container');
  if (!container) return;
  try {
    const contacts = await apiFetch('/api/contacts');
    if (!contacts.length) {
      container.innerHTML = '<div class="empty-state">No saved contacts. Tap + to add a contact by username or Swarg SSN.</div>';
      return;
    }
    container.innerHTML = contacts.map(c => `
      <div class="chat-item" onclick='openPrivateChat(${escapeHtml(JSON.stringify(c.contact))})'>
        ${getAvatarHtml(c.contact, 46)}
        <div class="chat-info">
          <div class="chat-name">${escapeHtml(c.nickname || c.contact.name)} ${renderBadges(c.contact)}</div>
          <div class="chat-last">@${escapeHtml(c.contact.username)} · ${escapeHtml(c.contact.ssn || '')}</div>
        </div>
        <button type="button" class="delete-notif-btn" onclick="event.stopPropagation(); deleteContact('${c._id}')"><i class="fas fa-trash"></i></button>
      </div>
    `).join('');
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function openAddContact() {
  document.getElementById('new-chat-modal').classList.remove('active');
  document.getElementById('contact-identifier').value = '';
  document.getElementById('contact-nickname').value = '';
  document.getElementById('add-contact-modal').classList.add('active');
}

async function saveNewContact() {
  const identifier = document.getElementById('contact-identifier').value.trim();
  const nickname = document.getElementById('contact-nickname').value.trim();
  if (!identifier) return showToast('Enter a username or Swarg SSN', 'warning');
  try {
    await apiFetch('/api/contacts', { method: 'POST', body: JSON.stringify({ identifier, nickname }) });
    document.getElementById('add-contact-modal').classList.remove('active');
    showToast('Contact saved!', 'success');
    loadChatsView('contacts');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteContact(contactId) {
  try {
    await apiFetch(`/api/contacts/${contactId}`, { method: 'DELETE' });
    loadContactsList();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openCreateGroup() {
  document.getElementById('new-chat-modal').classList.remove('active');
  selectedGroupMembers = [];
  pendingGroupCreateDp = null;
  document.getElementById('group-name').value = '';
  document.getElementById('member-search').value = '';
  document.getElementById('member-search-results').innerHTML = '';
  document.getElementById('selected-members').innerHTML = '';
  document.getElementById('group-dp-create-preview').innerHTML = '';
  document.getElementById('create-group-modal').classList.add('active');
}

async function searchMembersForGroup(q) {
  const box = document.getElementById('member-search-results');
  if (!q) {
    box.innerHTML = '';
    return;
  }
  try {
    const users = await apiFetch(`/api/users/search?q=${encodeURIComponent(q)}`);
    box.innerHTML = users.map(u => `
      <div class="user-item" style="padding:8px;" onclick='addGroupMemberChip(${escapeHtml(JSON.stringify({ _id: u._id, name: u.name }))})'>
        ${getAvatarHtml(u, 32)}
        <div class="user-info"><h4 style="font-size:0.86rem;">${escapeHtml(u.name)}</h4></div>
      </div>
    `).join('');
  } catch {
    box.innerHTML = '';
  }
}

function addGroupMemberChip(user) {
  if (selectedGroupMembers.some(m => m._id === user._id)) return;
  selectedGroupMembers.push(user);
  renderSelectedGroupMembers();
}

function removeGroupMemberChip(userId) {
  selectedGroupMembers = selectedGroupMembers.filter(m => m._id !== userId);
  renderSelectedGroupMembers();
}

function renderSelectedGroupMembers() {
  const box = document.getElementById('selected-members');
  box.innerHTML = selectedGroupMembers.map(m => `
    <span class="selected-member-tag">${escapeHtml(m.name)} <i class="fas fa-times" onclick="removeGroupMemberChip('${m._id}')"></i></span>
  `).join('');
}

async function createNewGroup() {
  const name = document.getElementById('group-name').value.trim();
  if (!name) return showToast('Enter a group name', 'warning');
  try {
    showLoading();
    await apiFetch('/api/groups', {
      method: 'POST',
      body: JSON.stringify({
        name,
        dp: pendingGroupCreateDp || '',
        members: selectedGroupMembers.map(m => m._id)
      })
    });
    hideLoading();
    document.getElementById('create-group-modal').classList.remove('active');
    showToast('Group created!', 'success');
    loadChatsView('groups');
  } catch (err) {
    hideLoading();
    showToast(err.message, 'error');
  }
}

// ========== Mobile-First Fullscreen Chat Window ==========
async function openPrivateChat(user, chatId = null) {
  if (!user || !user._id) return;
  currentView = 'chats';
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === 'chats'));
  activeChat = { type: 'private', id: user._id, chatId, user };
  document.body.classList.add('chat-fullscreen');

  const isDeletedAcc = !!user.isDeletedAccount || String(user._id) === 'deleted';
  const isOnline = !isDeletedAcc && onlineUserIds.has(String(user._id));
  renderChatWindowShell({
    avatarHtml: isDeletedAcc ? '<div class="deleted-avatar-circle"><i class="fas fa-user-slash"></i></div>' : getAvatarHtml(user, 38),
    titleHtml: isDeletedAcc ? 'Deleted Account' : `${escapeHtml(user.name)} ${renderBadges(user)}`,
    subtitleText: isDeletedAcc ? 'Account deleted' : (isOnline ? 'Online' : 'Offline'),
    subtitleColor: isOnline ? '#10b981' : 'var(--text-secondary)',
    rightBtnHtml: isDeletedAcc ? `
      <div style="margin-left:auto;display:flex;align-items:center;gap:2px;">
        <button type="button" class="btn-icon delete-chat-hdr-btn" onclick="openChatActionSheet(activeChat?.chatId, activeChat?.user?.name || 'Chat')" title="More Options"><i class="fas fa-ellipsis-v"></i></button>
      </div>
    ` : `
      <div style="margin-left:auto;display:flex;align-items:center;gap:2px;">
        <button type="button" class="btn-icon" onclick="startOutgoingCall('audio')" title="Voice Call"><i class="fas fa-phone"></i></button>
        <button type="button" class="btn-icon" onclick="startOutgoingCall('video')" title="Video Call"><i class="fas fa-video"></i></button>
        <button type="button" class="btn-icon" id="chat-mute-btn" onclick="toggleChatMute()" title="Mute Notifications"><i class="fas fa-bell"></i></button>
        <button type="button" class="btn-icon" id="chat-disappear-btn" onclick="toggleChatDisappearing()" title="24h Disappearing Messages"><i class="fas fa-clock"></i></button>
        <button type="button" class="btn-icon" onclick="cycleChatWallpaper()" title="Chat Wallpaper"><i class="fas fa-image"></i></button>
        <button type="button" class="btn-icon delete-chat-hdr-btn" onclick="openChatActionSheet(activeChat?.chatId, activeChat?.user?.name || 'Chat')" title="More Options"><i class="fas fa-ellipsis-v"></i></button>
      </div>
    `
  });
  if (isDeletedAcc) {
    const inpArea = document.querySelector('.chat-input-area');
    if (inpArea) inpArea.innerHTML = '<div class="deleted-chat-banner"><i class="fas fa-ban"></i> You cannot send messages to a Deleted Account</div>';
  }

  try {
    let cid = chatId;
    let foundChat = null;
    if (!cid) {
      const chats = await apiFetch('/api/chats');
      foundChat = chats.find(c => c.otherUser && String(c.otherUser._id) === String(user._id));
      if (foundChat) cid = foundChat._id;
    } else {
      try {
        const chats = await apiFetch('/api/chats');
        foundChat = chats.find(c => String(c._id) === String(cid));
      } catch {}
    }
    if (foundChat?.isMuted) {
      activeChat.isMuted = true;
      const mBtn = document.getElementById('chat-mute-btn');
      if (mBtn) {
        mBtn.innerHTML = '<i class="fas fa-bell-slash"></i>';
        mBtn.style.color = '#ef4444';
        mBtn.title = 'Unmute Notifications';
      }
    }
    if (cid) {
      activeChat.chatId = cid;
      const messages = await apiFetch(`/api/chats/${cid}/messages`);
      renderChatMessages(messages || []);
      refreshUnreadBadges();
    } else {
      document.getElementById('chat-messages-box').innerHTML = '<div class="empty-state">Say hello to start the conversation!</div>';
    }
  } catch (err) {
    document.getElementById('chat-messages-box').innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function openGroupChat(group) {
  if (!group || !group._id) return;
  currentView = 'chats';
  activeChat = { type: 'group', id: group._id, group };
  document.body.classList.add('chat-fullscreen');
  socket?.emit('join group', group._id);

  renderChatWindowShell({
    avatarHtml: group.dp
      ? `<img src="${escapeHtml(group.dp)}" style="width:38px;height:38px;border-radius:50%;object-fit:cover;">`
      : `<div class="default-avatar" style="width:38px;height:38px;font-size:16px;">${escapeHtml((group.name || 'G').charAt(0))}</div>`,
    titleHtml: escapeHtml(group.name),
    subtitleText: `${group.memberCount || ''} members`,
    subtitleColor: 'var(--text-secondary)',
    rightBtnHtml: `<button type="button" class="btn-icon" style="margin-left:auto;" onclick="openGroupInfo('${group._id}')" title="Group Info"><i class="fas fa-info-circle"></i></button>`
  });

  try {
    const messages = await apiFetch(`/api/groups/${group._id}/messages`);
    renderChatMessages(messages || []);
  } catch (err) {
    document.getElementById('chat-messages-box').innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderChatWindowShell({ avatarHtml, titleHtml, subtitleText, subtitleColor, rightBtnHtml }) {
  const area = document.getElementById('content-area');
  area.innerHTML = `
    <div id="chats-view">
      <div class="chat-window">
        <div class="chat-header">
          <button type="button" class="btn-icon" onclick="closeActiveChat()" aria-label="Back"><i class="fas fa-arrow-left"></i></button>
          <div id="chat-header-info">
            ${avatarHtml}
            <div style="min-width:0;">
              <div style="font-weight:600;display:flex;align-items:center;gap:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${titleHtml}</div>
              <div id="chat-status-subtitle" style="font-size:0.75rem;color:${subtitleColor};">${escapeHtml(subtitleText)}</div>
            </div>
          </div>
          ${rightBtnHtml || ''}
        </div>

        <div class="chat-messages" id="chat-messages-box">${renderSkeletons(2)}</div>
        <div class="typing-indicator hidden" id="chat-typing-indicator"></div>
        <div class="voice-recording-bar hidden" id="voice-recording-bar">
          <span><span class="voice-dot"></span>Recording <strong id="voice-timer-text">0:00</strong></span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn-secondary" style="padding:4px 10px;font-size:0.75rem;" onclick="cancelVoiceRecording()">Cancel</button>
            <button type="button" class="btn-primary" style="padding:4px 12px;font-size:0.75rem;" onclick="stopAndSendVoiceRecording()">Send Voice</button>
          </div>
        </div>

        <div id="chat-reply-bar" class="chat-reply-bar hidden">
          <div class="chat-reply-bar-body">
            <div id="chat-reply-sender" class="chat-reply-sender"></div>
            <div id="chat-reply-text" class="chat-reply-text"></div>
          </div>
          <button type="button" class="btn-icon" onclick="clearChatReply()" aria-label="Cancel reply"><i class="fas fa-times"></i></button>
        </div>
        <div class="chat-input-area">
          <input type="file" id="chat-media-input" accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.zip" hidden onchange="sendChatImage(event)">
          <input type="text" id="chat-text-input" placeholder="Type a message..." autocomplete="off">
          <button type="button" class="btn-icon" onclick="startVoiceRecording()" title="Voice Message"><i class="fas fa-microphone"></i></button>
          <button type="button" class="btn-icon" onclick="document.getElementById('chat-media-input').click()" title="Send Photo, Song, PDF or File"><i class="fas fa-paperclip"></i></button>
          <button type="button" id="send-chat" onclick="sendChatMessage()" aria-label="Send"><i class="fas fa-paper-plane"></i></button>
        </div>
      </div>
    </div>
  `;

  const input = document.getElementById('chat-text-input');
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendChatMessage();
    }
  });
  input?.addEventListener('input', emitTypingSignal);
  applySavedChatWallpaper();
}

const CHAT_WALLPAPERS = ['', 'wp-stars', 'wp-ocean', 'wp-sunset'];
function applySavedChatWallpaper() {
  const box = document.getElementById('chat-messages-box');
  if (!box || !activeChat) return;
  const wp = localStorage.getItem(`swarg_wp_${activeChat.id}`) || '';
  box.classList.remove('wp-stars', 'wp-ocean', 'wp-sunset');
  if (wp) box.classList.add(wp);
}

function cycleChatWallpaper() {
  if (!activeChat) return;
  const cur = localStorage.getItem(`swarg_wp_${activeChat.id}`) || '';
  const next = CHAT_WALLPAPERS[(CHAT_WALLPAPERS.indexOf(cur) + 1) % CHAT_WALLPAPERS.length];
  localStorage.setItem(`swarg_wp_${activeChat.id}`, next);
  applySavedChatWallpaper();
  showToast(next ? `Wallpaper changed!` : 'Default wallpaper', 'success');
}

async function toggleChatDisappearing() {
  if (!activeChat || activeChat.type !== 'private') return;
  if (!activeChat.chatId) {
    return showToast('Send a first message before enabling 24h disappearing mode.', 'info');
  }
  const next = !activeChat.disappearing24h;
  try {
    const res = await apiFetch(`/api/chats/${activeChat.chatId}/disappearing`, {
      method: 'POST',
      body: JSON.stringify({ enabled: next })
    });
    activeChat.disappearing24h = !!res.disappearing24h;
    const btn = document.getElementById('chat-disappear-btn');
    if (btn) btn.style.color = activeChat.disappearing24h ? '#10b981' : '';
    showToast(activeChat.disappearing24h ? '⏱️ 24h Disappearing Messages ON' : 'Disappearing Messages OFF', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function emitTypingSignal() {
  if (!socket || !activeChat) return;
  if (!isCurrentlyTyping) {
    isCurrentlyTyping = true;
    if (activeChat.type === 'private') {
      socket.emit('typing', { to: activeChat.id, name: currentUser.name });
    } else {
      socket.emit('typing', { groupId: activeChat.id, name: currentUser.name });
    }
  }
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    stopTypingSignal();
  }, 1800);
}

function stopTypingSignal() {
  if (!socket || !activeChat || !isCurrentlyTyping) return;
  isCurrentlyTyping = false;
  if (activeChat.type === 'private') {
    socket.emit('stop typing', { to: activeChat.id });
  } else {
    socket.emit('stop typing', { groupId: activeChat.id });
  }
}

function showTypingIndicator(text) {
  const el = document.getElementById('chat-typing-indicator');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
}

function hideTypingIndicator() {
  const el = document.getElementById('chat-typing-indicator');
  if (!el) return;
  el.textContent = '';
  el.classList.add('hidden');
}

function refreshActiveChatStatus() {
  if (!activeChat || activeChat.type !== 'private') return;
  const sub = document.getElementById('chat-status-subtitle');
  if (!sub) return;
  const isOnline = onlineUserIds.has(String(activeChat.id));
  sub.textContent = isOnline ? 'Online' : 'Offline';
  sub.style.color = isOnline ? '#10b981' : 'var(--text-secondary)';
}

function closeActiveChat(skipReload = false) {
  stopTypingSignal();
  if (activeChat?.type === 'group') {
    socket?.emit('leave group', activeChat.id);
  }
  activeChat = null;
  document.body.classList.remove('chat-fullscreen');
  if (!skipReload) loadChatsView('chats');
}

function renderChatMessages(messages) {
  const box = document.getElementById('chat-messages-box');
  if (!box) return;
  if (!messages.length) {
    box.innerHTML = '<div class="empty-state">No messages yet. Say hi!</div>';
    return;
  }
  box.innerHTML = '';
  let lastDate = '';
  messages.forEach(m => {
    const dayStr = new Date(m.createdAt).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
    if (dayStr !== lastDate) {
      lastDate = dayStr;
      box.insertAdjacentHTML('beforeend', `<div style="text-align:center;font-size:0.74rem;color:var(--text-secondary);margin:8px 0;">${escapeHtml(dayStr)}</div>`);
    }
    appendMessageToChat(m, false);
  });
  box.scrollTop = box.scrollHeight;
}

function appendMessageToChat(m, scroll = true) {
  const box = document.getElementById('chat-messages-box');
  if (!box) return;
  const empty = box.querySelector('.empty-state');
  if (empty) empty.remove();

  const isOwn = String(m.sender?._id || m.sender) === String(currentUser._id);
  const canDelete = isOwn || isOwner();
  const isRead = Array.isArray(m.readBy) && m.readBy.length > 1;
  const mediaHtml = (m.media || []).map(item => {
    if (item.type === 'audio') {
      const knownDur = (typeof item.duration === 'number' && item.duration > 0) ? Math.round(item.duration) : 0;
      const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
      const totalTxt = knownDur ? fmtDur(knownDur) : '0:00';
      const titleHtml = item.name
        ? `<div style="font-size:0.74rem;opacity:0.9;margin-bottom:4px;word-break:break-word;font-weight:600;">🎵 ${escapeHtml(item.name)}</div>`
        : '';
      return `<div class="swarg-audio-card" data-known-dur="${knownDur}" style="margin-top:4px;min-width:220px;max-width:270px;">
        ${titleHtml}
        <div style="display:flex;align-items:center;gap:10px;background:rgba(0,0,0,0.22);border:1px solid rgba(255,255,255,0.14);border-radius:14px;padding:8px 10px;">
          <button type="button" class="swarg-audio-play" onclick="toggleSwargAudio(this)" style="width:36px;height:36px;border-radius:50%;border:none;background:#ffffff;color:#4f46e5;font-size:0.95rem;font-weight:700;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;padding-left:2px;">▶</button>
          <div style="flex:1;min-width:0;">
            <div class="swarg-audio-track" onclick="seekSwargAudio(event, this)" style="height:6px;background:rgba(255,255,255,0.25);border-radius:99px;overflow:hidden;cursor:pointer;position:relative;margin-bottom:5px;">
              <div class="swarg-audio-fill" style="height:100%;width:0%;background:#ffffff;border-radius:99px;transition:width 0.1s linear;"></div>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;font-size:0.72rem;opacity:0.9;font-variant-numeric:tabular-nums;">
              <span class="swarg-audio-time">0:00 / ${totalTxt}</span>
              <button type="button" class="swarg-audio-speed" onclick="cycleSwargAudioSpeed(this)" style="background:rgba(255,255,255,0.16);border:none;color:#fff;font-size:0.68rem;font-weight:700;padding:1px 6px;border-radius:8px;cursor:pointer;">1x</button>
            </div>
          </div>
          <audio preload="metadata" src="${escapeHtml(item.url)}" style="display:none;"></audio>
        </div>
      </div>`;
    }
    if (item.type === 'video') {
      return `<video src="${escapeHtml(item.url)}" controls playsinline preload="metadata" style="max-width:100%;max-height:280px;border-radius:12px;margin-top:4px;display:block;background:#000;"></video>`;
    }
    if (item.type === 'file') {
      const sz = item.size ? (item.size > 1048576 ? (item.size/1048576).toFixed(1)+' MB' : Math.max(1, Math.round(item.size/1024))+' KB') : '';
      return `<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener" download="${escapeHtml(item.name || 'document')}" style="display:flex;align-items:center;gap:10px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.18);padding:9px 12px;border-radius:10px;margin-top:4px;text-decoration:none;color:inherit;">
        <span style="font-size:1.4rem;">📄</span>
        <span style="min-width:0;flex:1;">
          <div style="font-size:0.84rem;font-weight:600;word-break:break-word;">${escapeHtml(item.name || 'Document')}</div>
          ${sz ? `<div style="font-size:0.7rem;opacity:0.7;">${sz} · Tap to open</div>` : `<div style="font-size:0.7rem;opacity:0.7;">Tap to open / download</div>`}
        </span>
      </a>`;
    }
    return `<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener"><img src="${escapeHtml(item.url)}" loading="lazy" style="max-width:100%;max-height:240px;border-radius:12px;margin-top:4px;display:block;"></a>`;
  }).join('');

  const div = document.createElement('div');
  div.className = `message ${isOwn ? 'own' : ''}`;
  if (m._id) {
    div.dataset.id = m._id;
    div.dataset.canDeleteAll = (canDelete && !m.deletedForEveryone) ? '1' : '0';
    div.dataset.deletedAll = m.deletedForEveryone ? '1' : '0';
  }
  div.dataset.senderName = isOwn ? (currentUser?.name || 'You') : (m.sender?.name || activeChat?.name || 'User');
  if (m._pending) div.dataset.pending = 'true';

  div.innerHTML = `
    ${activeChat?.type === 'group' && !isOwn ? `<div style="font-size:0.72rem;font-weight:600;color:var(--primary-light);margin-bottom:2px;">${escapeHtml(m.sender?.name || 'Member')}</div>` : ''}
    ${(!m.deletedForEveryone && m.replyTo && (m.replyTo.text || m.replyTo.senderName)) ? `<div class="msg-reply-quote" onclick="jumpToQuotedMessage('${escapeHtml(m.replyTo.messageId || '')}')"><div class="msg-reply-quote-name">${escapeHtml(m.replyTo.senderName || 'Message')}</div><div class="msg-reply-quote-text">${escapeHtml(m.replyTo.text || 'Media')}</div></div>` : ''}
    ${m.deletedForEveryone
      ? '<div class="msg-deleted-placeholder"><i class="fas fa-ban"></i> This message was deleted</div>'
      : `${m.content ? `<div class="msg-text">${escapeHtml(m.content)}</div>` : ''}${mediaHtml}`
    }
    <div style="display:flex;align-items:center;justify-content:flex-end;gap:5px;margin-top:4px;">
      <span class="message-time">${formatClock(m.createdAt || Date.now())}</span>
      ${isOwn && !m.deletedForEveryone ? `<span class="message-status" style="${isRead ? 'color:#38bdf8;' : ''}">${isRead ? '✓✓' : '✓'}</span>` : ''}
    </div>
    <div class="msg-reactions" id="msg-react-${m._id || ''}">${renderMessageReactionsHtml(m.reactions || [])}</div>
  `;
  div.querySelectorAll('.swarg-audio-card').forEach(card => {
    const audio = card.querySelector('audio');
    const btn = card.querySelector('.swarg-audio-play');
    if (audio && btn) bindSwargAudioEvents(card, audio, btn);
  });
  box.appendChild(div);
  if (scroll) box.scrollTop = box.scrollHeight;
}

function renderMessageReactionsHtml(reactions = []) {
  const counts = {};
  reactions.forEach(r => {
    if (r.emoji) counts[r.emoji] = (counts[r.emoji] || 0) + 1;
  });
  return Object.entries(counts).map(([emoji, count]) => `<span class="reaction-pill">${emoji}${count > 1 ? ` ${count}` : ''}</span>`).join('');
}

function updateMessageReactionsDom(messageId, reactions) {
  const el = document.getElementById(`msg-react-${messageId}`);
  if (el) el.innerHTML = renderMessageReactionsHtml(reactions);
}

async function reactMessagePrompt(messageId) {
  try {
    const res = await apiFetch(`/api/messages/${messageId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji: '❤️' })
    });
    updateMessageReactionsDom(messageId, res.reactions || []);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteChatMessage(messageId) {
  try {
    await apiFetch(`/api/messages/${messageId}`, { method: 'DELETE' });
    document.querySelector(`.message[data-id="${messageId}"]`)?.remove();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function sendChatMessage() {
  const input = document.getElementById('chat-text-input');
  const content = input?.value.trim();
  if (!content || !activeChat || !socket) return;
  input.value = '';
  stopTypingSignal();

  const replyPayload = window._swargReplyTo ? { ...window._swargReplyTo } : undefined;
  if (typeof clearChatReply === 'function') clearChatReply();

  appendMessageToChat({
    _pending: true,
    sender: currentUser,
    content,
    media: [],
    replyTo: replyPayload,
    createdAt: new Date().toISOString()
  });

  if (activeChat.type === 'private') {
    socket.emit('private message', { to: activeChat.id, content, media: [], replyTo: replyPayload });
  } else {
    socket.emit('group message', { groupId: activeChat.id, content, media: [], replyTo: replyPayload });
  }
}

async function sendChatImage(e) {
  const file = e.target.files?.[0];
  const targetChat = activeChat ? { ...activeChat } : null;
  e.target.value = '';
  if (!file || !targetChat || !socket) return;

  const isImage = !!(file.type && file.type.startsWith('image/'));
  const isVideo = !!(file.type && file.type.startsWith('video/')) || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name);
  const isAudio = !!(file.type && file.type.startsWith('audio/')) || /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(file.name);

  if (isVideo && file.size > 95 * 1024 * 1024) { showToast('Video 95 MB se chhota hona chahiye.', 'error'); return; }
  if (isAudio && file.size > 95 * 1024 * 1024) { showToast('Audio 95 MB se chhota hona chahiye.', 'error'); return; }
  if (!isImage && !isVideo && !isAudio && file.size > 10 * 1024 * 1024) { showToast('Document file 10 MB se chhoti honi chahiye.', 'error'); return; }

  let previewUrl = '';
  try {
    let uploadBlob = file, mediaType = 'file', cldResourceType = 'raw';
    if (isImage) { mediaType = 'image'; cldResourceType = 'image'; uploadBlob = await compressImageToBlob(file, 1920, 0.86); }
    else if (isVideo) { mediaType = 'video'; cldResourceType = 'video'; }
    else if (isAudio) { mediaType = 'audio'; cldResourceType = 'video'; }

    previewUrl = URL.createObjectURL(uploadBlob);
    appendMessageToChat({
      _pending: true,
      sender: currentUser,
      content: '',
      media: [{ url: previewUrl, type: mediaType, name: file.name, size: uploadBlob.size || file.size, mime: uploadBlob.type || file.type }],
      createdAt: new Date().toISOString()
    });

    const updatePendingStatus = (txt) => {
      const pends = document.querySelectorAll('.message.own[data-pending="true"]');
      const st = pends[pends.length - 1]?.querySelector('.message-status');
      if (st) st.textContent = txt;
    };

    let mediaObj = null;
    try {
      const uploaded = await uploadFileDirectToCloudinary(uploadBlob, {
        folder: 'swarg_social/messages',
        resourceType: cldResourceType,
        filename: file.name,
        onProgress: (pct) => updatePendingStatus(`${pct}%`)
      });
      mediaObj = { url: uploaded.url, publicId: uploaded.publicId || '', type: mediaType, name: file.name, size: uploaded.bytes || uploadBlob.size || file.size, mime: uploadBlob.type || file.type };
    } catch (directErr) {
      if ((uploadBlob.size || file.size) > 4 * 1024 * 1024) throw directErr;
      const dataUrl = await blobToDataUrl(uploadBlob);
      const uploaded = await apiFetch('/api/chat/upload', { method: 'POST', body: JSON.stringify({ dataUrl, type: mediaType, filename: file.name }) });
      if (!uploaded?.media?.url) throw new Error('Server upload failed');
      mediaObj = uploaded.media;
    }

    if (targetChat.type === 'private') socket.emit('private message', { to: targetChat.id, content: '', media: [mediaObj] });
    else socket.emit('group message', { groupId: targetChat.id, content: '', media: [mediaObj] });
  } catch (err) {
    const pends = document.querySelectorAll('.message.own[data-pending="true"]');
    const pend = pends[pends.length - 1];
    if (pend) {
      pend.style.opacity = '0.55';
      const st = pend.querySelector('.message-status');
      if (st) { st.textContent = '⚠ Failed'; st.style.color = '#ef4444'; }
    }
    showToast('Send failed: ' + (err.message || 'Network error'), 'error');
  } finally {
    if (previewUrl) setTimeout(() => { try { URL.revokeObjectURL(previewUrl); } catch {} }, 60000);
  }
}

// ========== Group Info & Settings ==========
async function openGroupInfo(groupId) {
  currentGroupSettingsId = groupId;
  try {
    const group = await apiFetch(`/api/groups/${groupId}`);
    document.getElementById('group-info-dp').src = group.dp || 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="%236366f1"/></svg>';
    document.getElementById('group-info-name').textContent = group.name;
    document.getElementById('group-info-owner').textContent = group.owner?.name || 'Owner';
    document.getElementById('group-info-member-count').textContent = (group.members || []).length;
    document.getElementById('group-info-members').innerHTML = (group.members || []).map(m => `
      <div class="user-item" style="padding:8px;">
        ${getAvatarHtml(m, 34)}
        <div class="user-info"><h4 style="font-size:0.88rem;">${escapeHtml(m.name)} ${renderBadges(m)}</h4><p>@${escapeHtml(m.username)}</p></div>
      </div>
    `).join('');

    const isAdmin = (group.admins || []).some(a => String(a._id || a) === String(currentUser._id));
    const adminBox = document.getElementById('group-admin-actions');
    adminBox.classList.toggle('hidden', !isAdmin);
    document.getElementById('group-edit-btn').onclick = () => openGroupSettings(group);
    document.getElementById('group-delete-btn').onclick = () => deleteGroup(group._id);
    document.getElementById('group-info-modal').classList.add('active');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openGroupSettings(group) {
  document.getElementById('group-info-modal').classList.remove('active');
  pendingGroupEditDp = null;
  document.getElementById('group-name-edit').value = group.name || '';
  document.getElementById('group-dp-preview').innerHTML = '';
  document.getElementById('invite-link-container').classList.add('hidden');
  document.getElementById('group-settings-modal').classList.add('active');
}

async function updateGroupSettings() {
  if (!currentGroupSettingsId) return;
  const name = document.getElementById('group-name-edit').value.trim();
  try {
    await apiFetch(`/api/groups/${currentGroupSettingsId}`, {
      method: 'PUT',
      body: JSON.stringify({ name, dp: pendingGroupEditDp || '' })
    });
    document.getElementById('group-settings-modal').classList.remove('active');
    showToast('Group updated!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function generateGroupInvite() {
  if (!currentGroupSettingsId) return;
  try {
    const res = await apiFetch(`/api/groups/${currentGroupSettingsId}/invite`, { method: 'POST' });
    document.getElementById('invite-link').value = res.inviteLink || '';
    document.getElementById('invite-link-container').classList.remove('hidden');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteGroup(groupId) {
  const ok = await showPopup('Delete Group', 'Delete this group permanently?', true);
  if (!ok) return;
  try {
    await apiFetch(`/api/groups/${groupId}`, { method: 'DELETE' });
    document.getElementById('group-info-modal').classList.remove('active');
    closeActiveChat();
    showToast('Group deleted', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ========== Service Worker & Start ==========
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    reg.update().catch(() => {});
  }).catch(() => {});
}

document.addEventListener('DOMContentLoaded', initApp);

// ========== v6.1 PRO: Chat Mute, Privacy Controls & Lock-Screen Call Resume ==========
async function toggleChatMute() {
  if (!activeChat || activeChat.type !== 'private') return;
  if (!activeChat.chatId) {
    return showToast('Send a message first to mute this chat.', 'info');
  }
  try {
    const res = await apiFetch(`/api/chats/${activeChat.chatId}/mute`, { method: 'POST', body: JSON.stringify({}) });
    activeChat.isMuted = !!res.muted;
    const btn = document.getElementById('chat-mute-btn');
    if (btn) {
      btn.innerHTML = `<i class="fas fa-bell${activeChat.isMuted ? '-slash' : ''}"></i>`;
      btn.style.color = activeChat.isMuted ? '#ef4444' : '';
      btn.title = activeChat.isMuted ? 'Unmute Notifications' : 'Mute Notifications';
    }
    showToast(activeChat.isMuted ? 'Chat notifications muted 🔕' : 'Chat notifications unmuted 🔔', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openPrivacySettingsModal() {
  const modal = document.getElementById('privacy-settings-modal');
  if (!modal) return;
  modal.classList.add('active');
  try {
    const p = await apiFetch('/api/users/privacy');
    const cEl = document.getElementById('privacy-calls');
    const dEl = document.getElementById('privacy-dp');
    const sEl = document.getElementById('privacy-stories');
    const mEl = document.getElementById('privacy-messages');
    if (cEl) cEl.value = p.calls || 'everyone';
    if (dEl) dEl.value = p.dp || 'everyone';
    if (sEl) sEl.value = p.stories || 'everyone';
    if (mEl) mEl.value = p.messages || 'everyone';
  } catch {}
}

async function savePrivacySettings() {
  const calls = document.getElementById('privacy-calls')?.value || 'everyone';
  const dp = document.getElementById('privacy-dp')?.value || 'everyone';
  const stories = document.getElementById('privacy-stories')?.value || 'everyone';
  const messages = document.getElementById('privacy-messages')?.value || 'everyone';
  try {
    await apiFetch('/api/users/privacy', {
      method: 'PUT',
      body: JSON.stringify({ calls, dp, stories, messages })
    });
    if (currentUser) currentUser.privacySettings = { calls, dp, stories, messages };
    document.getElementById('privacy-settings-modal')?.classList.remove('active');
    showToast('Privacy settings saved!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SWARG_OPEN_CALL') {
      checkPendingIncomingCall();
    }
  });
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && token) {
    checkPendingIncomingCall();
  }
});


// ========== Custom Chat Audio Player (No Chrome WebM Fake Duration Bug) ==========
let activeSwargAudio = null;

function formatAudioClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function getEffectiveAudioDuration(card, audio) {
  const known = Number(card?.dataset?.knownDur || 0);
  if (known > 0) return known;
  const d = audio?.duration;
  if (Number.isFinite(d) && d > 0 && d < 36000) return d;
  return 0;
}

function bindSwargAudioEvents(card, audio, btn) {
  if (audio.dataset.bound === '1') return;
  audio.dataset.bound = '1';
  const fill = card.querySelector('.swarg-audio-fill');
  const timeEl = card.querySelector('.swarg-audio-time');

  const updateUI = () => {
    const dur = getEffectiveAudioDuration(card, audio);
    const cur = Math.min(audio.currentTime || 0, dur || (audio.currentTime || 0));
    if (fill) {
      const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
      fill.style.width = `${pct}%`;
    }
    if (timeEl) {
      timeEl.textContent = `${formatAudioClock(cur)} / ${formatAudioClock(dur)}`;
    }
  };

  audio.addEventListener('loadedmetadata', updateUI);
  audio.addEventListener('timeupdate', updateUI);
  audio.addEventListener('ended', () => {
    btn.textContent = '▶';
    btn.style.paddingLeft = '2px';
    if (fill) fill.style.width = '0%';
    const dur = getEffectiveAudioDuration(card, audio);
    if (timeEl) timeEl.textContent = `0:00 / ${formatAudioClock(dur)}`;
    if (activeSwargAudio === audio) activeSwargAudio = null;
  });
  audio.addEventListener('pause', () => {
    btn.textContent = '▶';
    btn.style.paddingLeft = '2px';
  });
  audio.addEventListener('play', () => {
    btn.textContent = '⏸';
    btn.style.paddingLeft = '0px';
  });
}

function toggleSwargAudio(btn) {
  const card = btn.closest('.swarg-audio-card');
  const audio = card?.querySelector('audio');
  if (!audio) return;
  bindSwargAudioEvents(card, audio, btn);

  if (activeSwargAudio && activeSwargAudio !== audio) {
    try { activeSwargAudio.pause(); } catch {}
  }

  if (audio.paused) {
    activeSwargAudio = audio;
    audio.play().catch(() => {});
  } else {
    audio.pause();
  }
}

function seekSwargAudio(e, trackEl) {
  const card = trackEl.closest('.swarg-audio-card');
  const audio = card?.querySelector('audio');
  const btn = card?.querySelector('.swarg-audio-play');
  if (!audio) return;
  bindSwargAudioEvents(card, audio, btn);
  const dur = getEffectiveAudioDuration(card, audio);
  if (!dur) return;
  const rect = trackEl.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  try { audio.currentTime = ratio * dur; } catch {}
}

function cycleSwargAudioSpeed(speedBtn) {
  const card = speedBtn.closest('.swarg-audio-card');
  const audio = card?.querySelector('audio');
  if (!audio) return;
  const speeds = [1, 1.5, 2];
  const cur = speeds.indexOf(audio.playbackRate);
  const next = speeds[(cur + 1) % speeds.length];
  audio.playbackRate = next;
  speedBtn.textContent = `${next}x`;
}


// ========== v7.0: Firebase Google Sign-In, Native APK Bridge & Smart Live Refresh ==========
const SWARG_FIREBASE_CONFIG = {
  apiKey: "AIzaSyDHcvDPwTByJd7qp4-nJU2oJXxGpAyzJmg",
  authDomain: "swarg-social-97fb3.firebaseapp.com",
  projectId: "swarg-social-97fb3",
  storageBucket: "swarg-social-97fb3.firebasestorage.app",
  messagingSenderId: "435874105859",
  appId: "1:435874105859:web:bdb41599aaafcc0b855c36"
};

let swargFirebaseAuth = null;
function getSwargFirebaseAuth() {
  if (swargFirebaseAuth) return swargFirebaseAuth;
  try {
    if (window.firebase && window.firebase.apps) {
      if (!window.firebase.apps.length) {
        window.firebase.initializeApp(SWARG_FIREBASE_CONFIG);
      }
      swargFirebaseAuth = window.firebase.auth();
      return swargFirebaseAuth;
    }
  } catch (e) {
    console.warn('Firebase Web init warning:', e.message);
  }
  return null;
}

const SWARG_GOOGLE_WEB_CLIENT_ID = '435874105859-jv5hk1phl0s0d6qgoi78v4aviq1u58e6.apps.googleusercontent.com';
let swargLatestApkUrl = 'https://github.com/amarkumarswarg-design/SwargSocial-Android/releases/latest';

function isRunningInsideSwargApk() {
  return Boolean(window.SwargNative) || /SwargSocialAndroid/i.test(navigator.userAgent || '');
}

let pendingGoogleAuthPayload = null;

function openGoogleUsernameModal(info) {
  let existing = document.getElementById('google-username-modal');
  if (existing) existing.remove();
  const wrap = document.createElement('div');
  wrap.id = 'google-username-modal';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(5,8,20,0.82);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:18px;';
  wrap.innerHTML = `
    <div style="width:100%;max-width:380px;background:var(--bg-card,#111827);border:1px solid rgba(255,255,255,0.14);border-radius:18px;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,0.5);">
      <h3 style="margin:0 0 6px;font-size:1.15rem;color:#fff;">Choose your @username</h3>
      <p style="margin:0 0 14px;font-size:0.84rem;color:var(--text-secondary,#9ca3af);">Pick a unique Swarg Social handle for ${escapeHtml(info.email || 'your Google account')}.</p>
      <label style="display:block;font-size:0.78rem;color:var(--text-secondary,#9ca3af);margin-bottom:4px;">Display Name</label>
      <input id="g-pick-name" type="text" value="${escapeHtml(info.name || '')}" maxlength="40" style="width:100%;padding:11px 13px;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.06);color:#fff;margin-bottom:12px;font-size:0.94rem;box-sizing:border-box;">
      <label style="display:block;font-size:0.78rem;color:var(--text-secondary,#9ca3af);margin-bottom:4px;">Username (letters, numbers, _)</label>
      <div style="display:flex;align-items:center;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.06);padding:0 12px;margin-bottom:8px;">
        <span style="color:#a78bfa;font-weight:700;margin-right:4px;">@</span>
        <input id="g-pick-username" type="text" value="${escapeHtml(info.suggestedUsername || '')}" maxlength="20" autocapitalize="none" autocomplete="off" style="flex:1;padding:11px 0;border:none;background:transparent;color:#fff;font-size:0.94rem;outline:none;">
      </div>
      <div id="g-pick-err" style="min-height:18px;font-size:0.8rem;color:#f87171;margin-bottom:10px;"></div>
      <div style="display:flex;gap:10px;">
        <button type="button" id="g-pick-cancel" style="flex:1;padding:11px;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:transparent;color:#d1d5db;font-weight:600;cursor:pointer;">Cancel</button>
        <button type="button" id="g-pick-submit" style="flex:2;padding:11px;border-radius:11px;border:none;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-weight:600;cursor:pointer;">Continue</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
  const nameIn = wrap.querySelector('#g-pick-name');
  const userIn = wrap.querySelector('#g-pick-username');
  const errEl = wrap.querySelector('#g-pick-err');
  const submitBtn = wrap.querySelector('#g-pick-submit');
  wrap.querySelector('#g-pick-cancel').onclick = () => {
    pendingGoogleAuthPayload = null;
    wrap.remove();
    const gBtn = document.getElementById('google-auth-btn');
    if (gBtn) { gBtn.disabled = false; gBtn.style.opacity = '1'; }
  };
  submitBtn.onclick = async () => {
    const uname = String(userIn.value || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    const dname = String(nameIn.value || '').trim();
    userIn.value = uname;
    if (!/^[a-z0-9_]{3,20}$/.test(uname)) {
      errEl.textContent = 'Username must be 3-20 chars (a-z, 0-9, _).';
      return;
    }
    errEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating...';
    const ok = await finishGoogleTokenLogin({ ...pendingGoogleAuthPayload, username: uname, name: dname }, errEl);
    if (ok) {
      wrap.remove();
    } else {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Continue';
    }
  };
}

async function finishGoogleTokenLogin(payload, modalErrEl = null) {
  const btn = document.getElementById('google-auth-btn');
  try {
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Google login failed');

    if (data.needsUsername) {
      pendingGoogleAuthPayload = payload;
      openGoogleUsernameModal(data);
      return false;
    }

    token = data.token;
    localStorage.setItem('token', token);
    localStorage.setItem('swarg_user', JSON.stringify(data.user));
    currentUser = data.user;
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
    if (typeof enterMainApp === 'function') {
      enterMainApp();
    } else {
      window.location.reload();
    }
    showToast(`Welcome, ${data.user.name || data.user.username}!`, 'success');
    return true;
  } catch (err) {
    const msg = err?.message || 'Google Sign-In failed.';
    if (modalErrEl) modalErrEl.textContent = msg;
    else showToast(msg, 'error');
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
    return false;
  }
}

async function completeGoogleBackendLogin(fbUser) {
  if (!fbUser) return;
  const idToken = await fbUser.getIdToken();
  await finishGoogleTokenLogin({ idToken });
}

// Native Android APK callback when user picks a Gmail account from the in-app bottom sheet
window.onNativeGoogleToken = async function(googleIdToken) {
  if (!googleIdToken) {
    window.onNativeGoogleError('No token received');
    return;
  }
  if (window._swargGoogleLinkMode) { await completeGoogleLinkRequest({ googleIdToken }); } else { await finishGoogleTokenLogin({ googleIdToken }); }
};

window.onNativeGoogleError = function(msg) {
  const btn = document.getElementById('google-auth-btn');
  if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
  if (msg && msg !== 'cancelled') {
    showToast(msg, 'error');
  }
};

let swargGisInitialized = false;
function ensureWebGoogleOneTap() {
  if (swargGisInitialized || !window.google?.accounts?.id) return swargGisInitialized;
  window.google.accounts.id.initialize({
    client_id: SWARG_GOOGLE_WEB_CLIENT_ID,
    callback: async (response) => {
      if (response && response.credential) {
        if (window._swargGoogleLinkMode) { await completeGoogleLinkRequest({ googleIdToken: response.credential }); } else { await finishGoogleTokenLogin({ googleIdToken: response.credential }); }
      }
    },
    use_fedcm_for_prompt: true
  });
  swargGisInitialized = true;
  return true;
}

async function signInWithGoogleSwarg() {
  const btn = document.getElementById('google-auth-btn');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.7'; }

  // 1. Inside Official Android APK: open Native Android in-app Google Account Picker (ZERO browser redirect!)
  if (window.SwargNative && typeof window.SwargNative.signInWithGoogle === 'function') {
    try {
      window.SwargNative.signInWithGoogle();
      return;
    } catch (e) {
      // fall through if older APK
    }
  }

  // 2. On Chrome/Web Browser: try Google Identity Services One-Tap account picker first
  if (ensureWebGoogleOneTap()) {
    try {
      let handled = false;
      window.google.accounts.id.prompt((notification) => {
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
          if (!handled) {
            handled = true;
            fallbackFirebasePopupLogin();
          }
        } else if (notification.isDismissedMoment()) {
          if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
        }
      });
      return;
    } catch {}
  }

  // 3. Clean Popup fallback (never broken cross-origin redirect)
  await fallbackFirebasePopupLogin();
}

async function fallbackFirebasePopupLogin() {
  const btn = document.getElementById('google-auth-btn');
  const auth = getSwargFirebaseAuth();
  if (!auth) {
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
    return showToast('Google Sign-In is still loading, please try again.', 'warning');
  }
  const provider = new window.firebase.auth.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const result = await auth.signInWithPopup(provider);
    await completeGoogleBackendLogin(result.user);
  } catch (err) {
    if (err?.code !== 'auth/popup-closed-by-user' && err?.code !== 'auth/cancelled-popup-request') {
      showToast(err?.message || 'Google Sign-In failed. Try in Official Android App.', 'error');
    }
    if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
  }
}

function downloadOfficialSwargApk() {
  window.open(swargLatestApkUrl, '_blank', 'noopener');
}

// Hide "Download Android App" buttons inside the official Android APK; show APK banner & update link on Web
(function setupWebDownloadButtons() {
  const isNativeApk = isRunningInsideSwargApk();
  const btns = document.querySelectorAll('.web-only-apk-btn');
  if (isNativeApk) {
    btns.forEach(el => { el.style.display = 'none'; });
    return;
  }
  // Show Official Android APK banner to web visitors (unless dismissed this session)
  if (sessionStorage.getItem('swarg_install_dismissed') !== '1') {
    document.getElementById('install-app-banner')?.classList.remove('hidden');
  }
  fetch('/api/app/download-info').then(r => r.ok ? r.json() : null).then(info => {
    if (info && info.url) {
      swargLatestApkUrl = info.url;
      btns.forEach(el => {
        if (el.tagName === 'A') el.setAttribute('href', info.url);
      });
    }
  }).catch(() => {});
})();

// Register Native Android FCM Token with Server
let lastRegisteredFcmToken = '';
window.onSwargFcmToken = async function(fcmToken) {
  const t = String(fcmToken || '').trim();
  const authTok = localStorage.getItem('token');
  if (!t || !authTok || t === lastRegisteredFcmToken) return;
  try {
    const res = await fetch('/api/push/fcm-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${authTok}` },
      body: JSON.stringify({ token: t })
    });
    if (res.ok) lastRegisteredFcmToken = t;
  } catch {}
};

// Auto-sync FCM token after login/startup if running in Native APK
setInterval(() => {
  try {
    if (window.SwargNative && typeof window.SwargNative.getFcmToken === 'function' && localStorage.getItem('token')) {
      const t = window.SwargNative.getFcmToken();
      if (t) window.onSwargFcmToken(t);
    }
  } catch {}
}, 4000);

// Native Lock-Screen Answer Call Hook
window.onNativeCallAnswer = function() {
  try {
    if (typeof acceptIncomingCall === 'function') {
      setTimeout(() => { try { acceptIncomingCall(); } catch {} }, 400);
    }
  } catch {}
};

// Smart Live Refresh (Never kicks user from inside a Chat back to Home!)
window.swargCanPullRefresh = function() {
  if (document.querySelector('.modal.active')) return false;
  if (document.getElementById('google-username-modal') || document.getElementById('about-account-modal') || document.getElementById('custom-loc-picker-modal')) return false;
  return window.scrollY <= 2;
};

window.swargSoftRefresh = async function() {
  try {
    if (document.querySelector('.modal.active')) return true;
    if (typeof activeChat !== 'undefined' && activeChat) {
      if (activeChat.type === 'private' && activeChat.user && typeof openPrivateChat === 'function') {
        await openPrivateChat(activeChat.user, activeChat.chatId || null);
        return true;
      }
      if (activeChat.type === 'group' && activeChat.group && typeof openGroupChat === 'function') {
        await openGroupChat(activeChat.group);
        return true;
      }
    }
    if (currentView === 'chats' && typeof loadChatsView === 'function') {
      await loadChatsView();
    } else if (currentView === 'profile' && typeof loadProfile === 'function') {
      await loadProfile(window._lastViewedProfileId || currentUser?._id);
    } else if (currentView === 'notifications' && typeof loadNotifications === 'function') {
      await loadNotifications(true);
    } else if (currentView === 'search' && typeof loadSearchView === 'function') {
      await loadSearchView();
    } else if (typeof loadFeed === 'function') {
      await loadFeed(true);
    }
  } catch {}
  return true;
};


// ---- About This Account Modal + Settings Google Link + Location Privacy + Owner Override ----
function openAboutAccountModal() {
  const info = window._lastProfileAbout;
  if (!info) return;
  let existing = document.getElementById('about-account-modal');
  if (existing) existing.remove();

  const dObj = info.joinedAt
    ? new Date(info.joinedAt)
    : (info.id && String(info.id).length >= 8 ? new Date(parseInt(String(info.id).slice(0, 8), 16) * 1000) : null);
  const joinedStr = (dObj && !isNaN(dObj.getTime()))
    ? dObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
    : 'Recently';

  const locHtml = info.location
    ? `<div style="display:flex;align-items:flex-start;gap:12px;padding:12px 0;border-bottom:1px solid rgba(255,255,255,0.08);">
         <i class="fas fa-globe-asia" style="color:#60a5fa;font-size:1.1rem;margin-top:3px;"></i>
         <div>
           <div style="font-size:0.78rem;color:var(--text-secondary,#9ca3af);">Account based in</div>
           <div style="font-size:0.96rem;font-weight:600;color:#fff;">${escapeHtml(info.location)}</div>
           ${info.vpnWarning ? '<div style="font-size:0.76rem;color:#fbbf24;margin-top:3px;"><i class="fas fa-exclamation-triangle"></i> May be connected via a VPN or proxy</div>' : ''}
         </div>
       </div>`
    : '';

  const gHtml = `
    <div style="display:flex;align-items:center;gap:12px;padding:12px 0;">
      <i class="fas fa-shield-alt" style="color:${info.googleVerified ? '#4ade80' : '#6b7280'};font-size:1.1rem;"></i>
      <div>
        <div style="font-size:0.78rem;color:var(--text-secondary,#9ca3af);">Google Account</div>
        <div style="font-size:0.94rem;font-weight:600;color:${info.googleVerified ? '#4ade80' : '#9ca3af'};">
          ${info.googleVerified ? '<i class="fas fa-check-circle"></i> Verified with Google' : 'Not linked'}
        </div>
      </div>
    </div>`;

  const wrap = document.createElement('div');
  wrap.id = 'about-account-modal';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(5,8,20,0.8);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:18px;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div style="width:100%;max-width:370px;background:var(--bg-card,#111827);border:1px solid rgba(255,255,255,0.14);border-radius:18px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,0.5);">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <h3 style="margin:0;font-size:1.08rem;color:#fff;">About this account</h3>
        <button type="button" onclick="document.getElementById('about-account-modal').remove()" style="background:none;border:none;color:#9ca3af;font-size:1.2rem;cursor:pointer;">&times;</button>
      </div>
      <div style="font-size:0.84rem;color:var(--text-secondary,#9ca3af);margin-bottom:10px;">@${escapeHtml(info.username || '')}</div>
      <div style="display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid rgba(255,255,255,0.08);">
        <i class="fas fa-calendar-alt" style="color:var(--accent-primary,#818cf8);font-size:1.1rem;"></i>
        <div>
          <div style="font-size:0.78rem;color:var(--text-secondary,#9ca3af);">Date joined</div>
          <div style="font-size:0.96rem;font-weight:600;color:#fff;">${escapeHtml(joinedStr)}</div>
        </div>
      </div>
      ${locHtml}
      ${gHtml}
    </div>
  `;
  document.body.appendChild(wrap);
}

function refreshSettingsExtraUI() {
  if (!currentUser) return;
  const gTitle = document.getElementById('settings-google-title');
  const gSub = document.getElementById('settings-google-sub');
  const gPill = document.getElementById('settings-google-pill');
  if (gTitle && gSub && gPill) {
    if (currentUser.googleUid) {
      gTitle.textContent = 'Google Verified';
      gSub.textContent = currentUser.email || 'Connected';
      gPill.textContent = 'Verified ✓';
      gPill.classList.add('active-green');
    } else {
      gTitle.textContent = 'Link Google Account';
      gSub.textContent = '1-tap login & verified badge';
      gPill.textContent = 'Link';
      gPill.classList.remove('active-green');
    }
  }
  const mode = (currentUser.locationDisplayMode === 'region') ? 'region' : 'country';
  document.getElementById('loc-btn-country')?.classList.toggle('active', mode === 'country');
  document.getElementById('loc-btn-region')?.classList.toggle('active', mode === 'region');

  // Notify Native APK whether pull-to-refresh should be allowed (blocked when modals are open!)
  if (window.SwargNative && typeof window.SwargNative.setPullRefreshEnabled === 'function') {
    window.SwargNative.setPullRefreshEnabled(!Boolean(document.querySelector('.modal.active')));
  }
}

setInterval(refreshSettingsExtraUI, 600);

window._swargGoogleLinkMode = false;

async function completeGoogleLinkRequest(payload) {
  window._swargGoogleLinkMode = false;
  try {
    const data = await apiFetch('/api/auth/google/link', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (data && data.user) {
      currentUser = { ...currentUser, ...data.user };
      localStorage.setItem('swarg_user', JSON.stringify(currentUser));
      refreshSettingsExtraUI();
      showToast('Google Account linked & verified! ✓', 'success');
    }
  } catch (err) {
    showToast(err?.message || 'Could not link Google account', 'error');
  }
}

async function linkGoogleAccountFromSettings() {
  if (currentUser?.googleUid) {
    return showToast(`Already verified with ${currentUser.email || 'Google'} ✓`, 'info');
  }
  window._swargGoogleLinkMode = true;
  if (window.SwargNative && typeof window.SwargNative.signInWithGoogle === 'function') {
    window.SwargNative.signInWithGoogle();
    return;
  }
  if (ensureWebGoogleOneTap()) {
    window.google.accounts.id.prompt((n) => {
      if (n.isNotDisplayed() || n.isSkippedMoment()) {
        fallbackPopupLinkGoogle();
      }
    });
    return;
  }
  await fallbackPopupLinkGoogle();
}

async function fallbackPopupLinkGoogle() {
  const auth = getSwargFirebaseAuth();
  if (!auth) { window._swargGoogleLinkMode = false; return showToast('Google Sign-In is still loading.', 'warning'); }
  try {
    const provider = new window.firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const res = await auth.signInWithPopup(provider);
    const idToken = await res.user.getIdToken();
    await completeGoogleLinkRequest({ idToken });
  } catch (err) {
    window._swargGoogleLinkMode = false;
    if (err?.code !== 'auth/popup-closed-by-user') showToast(err?.message || 'Google link cancelled', 'error');
  }
}

function hasCustomLocationPrivilege() {
  return isOwner() || Boolean(currentUser?.canCustomLocation);
}

async function selectLocationMode(mode) {
  if (!currentUser) return;
  if (hasCustomLocationPrivilege()) {
    openCustomLocationPicker(mode);
    return;
  }
  try {
    const data = await apiFetch('/api/users/me/location-pref', {
      method: 'PUT',
      body: JSON.stringify({ locationDisplayMode: mode })
    });
    if (data?.user) {
      currentUser = { ...currentUser, ...data.user };
      localStorage.setItem('swarg_user', JSON.stringify(currentUser));
      refreshSettingsExtraUI();
      showToast(mode === 'region' ? 'Profile now shows Region only' : 'Profile now shows Exact Country', 'success');
    }
  } catch (err) {
    showToast(err?.message || 'Update failed', 'error');
  }
}

function openCustomLocationPicker(mode) {
  let existing = document.getElementById('custom-loc-picker-modal');
  if (existing) existing.remove();
  const isRegion = mode === 'region';
  const presets = isRegion
    ? ['South Asia', 'North America', 'Europe', 'East Asia', 'Southeast Asia', 'Middle East', 'South America', 'Africa', 'Oceania', 'Global']
    : ['India', 'United States', 'United Kingdom', 'Japan', 'Switzerland', 'United Arab Emirates', 'Singapore', 'Canada', 'Germany', 'France', 'Australia', 'South Korea'];
  const cur = isRegion ? (currentUser?.customRegionOverride || '') : (currentUser?.customLocationOverride || '');
  const opts = ['<option value="">Auto (Use Real Detected)</option>'].concat(
    presets.map(p => `<option value="${escapeHtml(p)}" ${cur === p ? 'selected' : ''}>${escapeHtml(p)}</option>`)
  ).join('');

  const wrap = document.createElement('div');
  wrap.id = 'custom-loc-picker-modal';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(5,8,20,0.82);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:18px;';
  wrap.innerHTML = `
    <div style="width:100%;max-width:370px;background:var(--bg-card,#111827);border:1px solid rgba(255,255,255,0.14);border-radius:18px;padding:20px;">
      <h3 style="margin:0 0 6px;font-size:1.08rem;color:#fff;">${isRegion ? 'Choose Region' : 'Choose Country'}</h3>
      <p style="margin:0 0 14px;font-size:0.82rem;color:#9ca3af;">Select what appears on your profile (no VPN warning).</p>
      <select id="cloc-select" style="width:100%;padding:11px;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:#1f2937;color:#fff;margin-bottom:10px;font-size:0.92rem;">${opts}</select>
      <input id="cloc-input" type="text" placeholder="Or type any ${isRegion ? 'region' : 'country'}..." value="${escapeHtml(cur)}" maxlength="60" style="width:100%;padding:11px;border-radius:11px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.06);color:#fff;margin-bottom:14px;font-size:0.92rem;box-sizing:border-box;">
      <div style="display:flex;gap:10px;">
        <button type="button" onclick="document.getElementById('custom-loc-picker-modal').remove()" style="flex:1;padding:10px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);background:transparent;color:#d1d5db;cursor:pointer;">Cancel</button>
        <button type="button" id="cloc-save" style="flex:2;padding:10px;border-radius:10px;border:none;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-weight:600;cursor:pointer;">Save</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
  const sel = wrap.querySelector('#cloc-select');
  const inp = wrap.querySelector('#cloc-input');
  sel.onchange = () => { inp.value = sel.value; };
  wrap.querySelector('#cloc-save').onclick = async () => {
    try {
      const val = String(inp.value || '').trim();
      const body = { locationDisplayMode: mode };
      if (isRegion) body.customRegionOverride = val;
      else body.customLocationOverride = val;
      const data = await apiFetch('/api/users/me/location-pref', {
        method: 'PUT',
        body: JSON.stringify(body)
      });
      if (data?.user) {
        currentUser = { ...currentUser, ...data.user };
        localStorage.setItem('swarg_user', JSON.stringify(currentUser));
        refreshSettingsExtraUI();
        showToast(val ? `Now showing ${val}` : `Showing real ${isRegion ? 'Region' : 'Country'}`, 'success');
      }
      wrap.remove();
    } catch (err) {
      showToast(err?.message || 'Save failed', 'error');
    }
  };
}

async function ownerToggleCustomLocation(userId, enable) {
  try {
    const res = await apiFetch(`/api/owner/users/${userId}/custom-location`, {
      method: 'PUT',
      body: JSON.stringify({ enabled: enable })
    });
    showToast(res.canCustomLocation ? 'Custom Country/Region granted!' : 'Custom Country/Region revoked', 'success');
    loadProfile(userId);
  } catch (err) {
    showToast(err?.message || 'Failed', 'error');
  }
}


// ---- v7.6 Post View Auto-Tracker + Profile Sub-Tabs + Share-to-Chat + Smart Back Handler ----
const _swargViewedPosts = new Set();
const _swargPostObserver = ('IntersectionObserver' in window) ? new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (!entry.isIntersecting) return;
    const pid = entry.target.getAttribute('data-post-id');
    if (!pid || _swargViewedPosts.has(pid) || !localStorage.getItem('token')) return;
    _swargViewedPosts.add(pid);
    apiFetch(`/api/posts/${pid}/view`, { method: 'POST' }).then(res => {
      const el = document.getElementById(`view-count-${pid}`);
      if (el && res && typeof res.views === 'number') el.textContent = res.views;
    }).catch(() => {});
  });
}, { threshold: 0.45 }) : null;

setInterval(() => {
  if (!_swargPostObserver) return;
  document.querySelectorAll('.post-card[data-post-id]').forEach(card => {
    if (!card.dataset.viewObs) {
      card.dataset.viewObs = '1';
      _swargPostObserver.observe(card);
    }
  });
}, 1200);

function switchProfileSubTab(tab, btnEl) {
  document.querySelectorAll('.profile-tab-btn').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  const box = document.getElementById('profile-posts');
  if (!box) return;
  const all = window._lastProfilePosts || [];
  if (tab === 'posts') {
    box.innerHTML = all.length ? all.map(renderPostCard).join('') : '<div class="empty-state">No posts yet.</div>';
  } else if (tab === 'media') {
    const mediaPosts = all.filter(p => Array.isArray(p.media) && p.media.length > 0);
    box.innerHTML = mediaPosts.length ? mediaPosts.map(renderPostCard).join('') : '<div class="empty-state">No photo or video posts yet.</div>';
  } else if (tab === 'saved') {
    if (window._lastProfileIsOwn) {
      box.innerHTML = renderSkeletons(2);
      apiFetch('/api/bookmarks').then(list => {
        const arr = Array.isArray(list) ? list : (list?.posts || []);
        box.innerHTML = arr.length ? arr.map(renderPostCard).join('') : '<div class="empty-state">No saved posts yet.</div>';
      }).catch(() => { box.innerHTML = '<div class="empty-state">No saved posts yet.</div>'; });
    } else {
      const liked = all.filter(p => (p.likes || []).length > 0);
      box.innerHTML = liked.length ? liked.map(renderPostCard).join('') : '<div class="empty-state">No liked posts yet.</div>';
    }
  }
}

// Upgraded Share Post -> Send directly to Swarg Chat or Copy/Share Link
const _origSharePost = typeof sharePost === 'function' ? sharePost : null;
window.sharePost = async function(postId, authorName) {
  let existing = document.getElementById('share-chat-sheet');
  if (existing) existing.remove();
  const postText = (document.getElementById(`post-content-${postId}`)?.textContent || '').trim().slice(0, 140);
  const shareUrl = `${window.location.origin}/?post=${postId}`;

  const wrap = document.createElement('div');
  wrap.id = 'share-chat-sheet';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.72);backdrop-filter:blur(8px);display:flex;align-items:flex-end;justify-content:center;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div style="width:100%;max-width:500px;background:var(--surface,#141419);color:var(--text,#fff);border-radius:24px 24px 0 0;padding:18px 16px 26px;border-top:1px solid var(--border,rgba(255,255,255,0.1));">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
        <h3 style="margin:0;font-size:1.05rem;">Share Post</h3>
        <button type="button" onclick="document.getElementById('share-chat-sheet').remove()" style="background:none;border:none;color:var(--text-secondary);font-size:1.25rem;cursor:pointer;">&times;</button>
      </div>
      <div id="share-chat-list" style="max-height:220px;overflow-y:auto;margin-bottom:12px;"><div style="font-size:0.84rem;color:var(--text-secondary);padding:8px 0;">Loading chats...</div></div>
      <button type="button" id="share-copy-btn" class="btn-secondary" style="width:100%;padding:11px;border-radius:12px;font-weight:600;"><i class="fas fa-link"></i> Copy Post Link</button>
    </div>
  `;
  document.body.appendChild(wrap);
  wrap.querySelector('#share-copy-btn').onclick = () => {
    if (navigator.clipboard) navigator.clipboard.writeText(shareUrl).catch(() => {});
    showToast('Post link copied!', 'success');
    wrap.remove();
  };

  try {
    const chats = await apiFetch('/api/chats');
    const listEl = wrap.querySelector('#share-chat-list');
    if (!Array.isArray(chats) || !chats.length) {
      listEl.innerHTML = '<div style="font-size:0.84rem;color:var(--text-secondary);padding:8px 0;">No recent chats yet.</div>';
      return;
    }
    listEl.innerHTML = chats.slice(0, 12).map(c => {
      const other = (c.participants || []).find(p => String(p._id) !== String(currentUser._id)) || {};
      if (!other._id) return '';
      return `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:9px 8px;border-radius:12px;margin-bottom:4px;background:var(--glass);">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            ${getAvatarHtml(other, 36)}
            <div style="min-width:0;">
              <div style="font-size:0.9rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(other.name || other.username)}</div>
              <div style="font-size:0.76rem;color:var(--text-secondary);">@${escapeHtml(other.username || '')}</div>
            </div>
          </div>
          <button type="button" class="btn-primary" style="padding:6px 14px;font-size:0.8rem;" onclick="sendPostToChat('${other._id}', '${escapeHtml(authorName)}', '${postId}', this)">Send</button>
        </div>`;
    }).join('');
  } catch {}
};

window.sendPostToChat = function(toUserId, authorName, postId, btnEl) {
  const txt = (document.getElementById(`post-content-${postId}`)?.textContent || '').trim().slice(0, 160);
  const msgText = `📌 Shared post by ${authorName}:${txt ? ' "' + txt + '"' : ''} ${window.location.origin}/?post=${postId}`;
  if (socket && socket.connected) {
    socket.emit('private message', { to: toUserId, content: msgText, media: [] });
    if (btnEl) { btnEl.textContent = 'Sent ✓'; btnEl.disabled = true; }
    showToast('Post sent to chat!', 'success');
  } else {
    showToast('Connecting to chat...', 'warning');
  }
};

// Instagram-style Smart Back Button handler (called by Android APK before exiting!)
window.swargHandleBack = function() {
  // 1. Close any dynamic overlay modal first
  const dynIds = ['share-chat-sheet', 'custom-loc-picker-modal', 'about-account-modal', 'google-username-modal', 'owner-loc-modal'];
  for (const id of dynIds) {
    const el = document.getElementById(id);
    if (el) { el.remove(); return 'handled'; }
  }
  // 2. Close any open .modal.active (Settings, Privacy, Comments, Followers, Create Post, etc.)
  const openModals = Array.from(document.querySelectorAll('.modal.active'));
  if (openModals.length) {
    openModals[openModals.length - 1].classList.remove('active');
    return 'handled';
  }
  // 3. Close open private/group chat back to Chats list
  if (typeof activeChat !== 'undefined' && activeChat && typeof closeActiveChat === 'function') {
    closeActiveChat();
    return 'handled';
  }
  // 4. If on any non-Home tab (Profile, Chats, Search, Notifications), go back to Home Feed
  if (typeof currentView !== 'undefined' && currentView && currentView !== 'feed' && typeof switchView === 'function') {
    switchView('feed');
    return 'handled';
  }
  // 5. Already on Home Feed -> tell Android to require Double-Back to exit!
  return 'home';
};


// ========== WHATSAPP-STYLE CALLS HISTORY (v7.7.0) ==========
function formatCallTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `Today, ${timeStr}`;
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return `Yesterday, ${timeStr}`;
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${d.getDate()} ${months[d.getMonth()]}, ${timeStr}`;
}

function formatCallDurationShort(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

async function refreshCallsBadge() {
  try {
    const data = await apiFetch('/api/calls/history');
    const count = data?.unseenMissedCount || 0;
    const el = document.getElementById('calls-tab-badge');
    if (el) {
      if (count > 0) {
        el.textContent = count > 99 ? '99+' : String(count);
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    }
  } catch {}
}

async function startDirectCallFromLog(peer, callType = 'audio') {
  if (!peer || !peer._id) return;
  activeChat = { type: 'private', id: String(peer._id), user: peer };
  await startOutgoingCall(callType === 'video' ? 'video' : 'audio');
}

async function clearAllCallLogs() {
  const ok = await showConfirm('Clear Call History', 'Delete all call logs from your Calls tab?');
  if (!ok) return;
  try {
    await apiFetch('/api/calls/history', { method: 'DELETE' });
    showToast('Call history cleared', 'success');
    loadCallsList();
  } catch (err) {
    showToast(err.message || 'Failed to clear', 'error');
  }
}

async function loadCallsList() {
  const container = document.getElementById('chats-list-container');
  if (!container) return;
  container.innerHTML = renderSkeletons(2);
  try {
    const data = await apiFetch('/api/calls/history');
    const calls = data?.calls || [];
    if (data?.unseenMissedCount > 0) {
      apiFetch('/api/calls/history/mark-seen', { method: 'POST' }).catch(() => {});
      const el = document.getElementById('calls-tab-badge');
      if (el) el.classList.add('hidden');
    }

    if (!calls.length) {
      container.innerHTML = '<div class="empty-state"><i class="fas fa-phone-alt" style="font-size:1.8rem;opacity:0.4;margin-bottom:10px;display:block;"></i>No recent calls yet. Start a voice or video call from any chat!</div>';
      return;
    }

    const headerHtml = `
      <div class="calls-section-bar">
        <span class="calls-section-title">Recent</span>
        <button type="button" class="calls-clear-btn" onclick="clearAllCallLogs()">Clear</button>
      </div>
    `;

    const rowsHtml = calls.map(c => {
      const peer = c.peer || {};
      const isIncoming = c.direction === 'incoming';
      const isMissed = isIncoming && (c.status === 'missed' || c.status === 'no_answer');
      const isFailedOut = !isIncoming && (c.status === 'no_answer' || c.status === 'declined' || c.status === 'busy');
      const isRedArrow = isMissed || isFailedOut || c.status === 'declined';

      const arrowChar = isIncoming ? '↙' : '↗';
      const arrowClass = isRedArrow ? 'call-arrow-red' : 'call-arrow-green';

      let statusLabel = '';
      if (c.status === 'answered') {
        const dur = formatCallDurationShort(c.durationSec);
        statusLabel = dur ? ` · ${dur}` : '';
      } else if (isMissed) {
        statusLabel = 'Missed · ';
      } else if (c.status === 'no_answer') {
        statusLabel = 'No answer · ';
      } else if (c.status === 'declined') {
        statusLabel = 'Declined · ';
      } else if (c.status === 'cancelled') {
        statusLabel = 'Cancelled · ';
      } else if (c.status === 'busy') {
        statusLabel = 'Busy · ';
      }

      const ts = formatCallTimestamp(c.startedAt);
      const subText = (c.status === 'answered')
        ? `${ts}${statusLabel}`
        : `${statusLabel}${ts}`;

      const iconClass = c.callType === 'video' ? 'fa-video' : 'fa-phone-alt';
      const peerJson = escapeHtml(JSON.stringify({
        _id: peer._id,
        name: peer.name,
        username: peer.username,
        profilePic: peer.profilePic || ''
      }));

      return `
        <div class="call-log-item">
          <div class="call-log-left" onclick="viewProfile('${peer.username || peer._id}')">
            ${getAvatarHtml(peer, 46)}
            <div class="call-log-info">
              <div class="call-log-name ${isMissed ? 'call-name-missed' : ''}">${escapeHtml(peer.name || 'Swarg User')} ${renderBadges(peer)}</div>
              <div class="call-log-meta">
                <span class="call-log-arrow ${arrowClass}">${arrowChar}</span>
                <span>${escapeHtml(subText)}</span>
              </div>
            </div>
          </div>
          <button type="button" class="call-log-back-btn" title="Call back" onclick='startDirectCallFromLog(${peerJson}, "${c.callType || 'audio'}")'>
            <i class="fas ${iconClass}"></i>
          </button>
        </div>
      `;
    }).join('');

    container.innerHTML = headerHtml + rowsHtml;
  } catch (err) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(err.message || 'Failed to load calls')}</div>`;
  }
}


// ========== SWARG v8.0: UPGRADED SHARE SHEET (SEARCH + AVAILABLE PEOPLE) & PUBLIC POST PREVIEW ==========
window.sharePost = async function(postId, authorName) {
  const existing = document.getElementById('share-chat-sheet');
  if (existing) existing.remove();
  const shareUrl = `${window.location.origin}/p/${postId}`;

  const wrap = document.createElement('div');
  wrap.id = 'share-chat-sheet';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.72);backdrop-filter:blur(8px);display:flex;align-items:flex-end;justify-content:center;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div class="share-sheet-box">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <h3 style="margin:0;font-size:1.05rem;">Share Post</h3>
        <button type="button" onclick="document.getElementById('share-chat-sheet').remove()" style="background:none;border:none;color:var(--text-secondary);font-size:1.35rem;cursor:pointer;">&times;</button>
      </div>
      <div class="share-search-wrap">
        <i class="fas fa-search"></i>
        <input id="share-user-search" type="text" placeholder="Search people by name or @username..." autocomplete="off">
      </div>
      <div id="share-chat-list" style="max-height:240px;overflow-y:auto;margin-bottom:12px;">
        <div style="font-size:0.84rem;color:var(--text-secondary);padding:10px 0;">Loading people...</div>
      </div>
      <div style="display:flex;gap:8px;">
        <button type="button" id="share-copy-btn" class="btn-secondary" style="flex:1;padding:11px;border-radius:12px;font-weight:600;"><i class="fas fa-link"></i> Copy Link</button>
        <button type="button" id="share-native-btn" class="btn-primary" style="flex:1;padding:11px;border-radius:12px;font-weight:600;"><i class="fas fa-share-alt"></i> Share App</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);

  wrap.querySelector('#share-copy-btn').onclick = () => {
    if (navigator.clipboard) navigator.clipboard.writeText(shareUrl).catch(() => {});
    showToast('Public post link copied!', 'success');
    wrap.remove();
  };
  wrap.querySelector('#share-native-btn').onclick = () => {
    if (navigator.share) {
      navigator.share({ title: `Post by ${authorName || 'Swarg User'} on Swarg Social`, url: shareUrl }).catch(() => {});
    } else {
      if (navigator.clipboard) navigator.clipboard.writeText(shareUrl).catch(() => {});
      showToast('Public post link copied!', 'success');
    }
    wrap.remove();
  };

  const listEl = wrap.querySelector('#share-chat-list');
  const searchInput = wrap.querySelector('#share-user-search');
  let basePeople = [];

  function renderSharePeople(people) {
    if (!people.length) {
      listEl.innerHTML = '<div style="font-size:0.84rem;color:var(--text-secondary);padding:12px 4px;text-align:center;">No matching users found.</div>';
      return;
    }
    listEl.innerHTML = people.slice(0, 20).map(u => `
      <div class="share-person-row">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          ${getAvatarHtml(u, 38)}
          <div style="min-width:0;">
            <div style="font-size:0.9rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(u.name || u.username)} ${renderBadges(u)}</div>
            <div style="font-size:0.76rem;color:var(--text-secondary);">@${escapeHtml(u.username || '')}</div>
          </div>
        </div>
        <button type="button" class="btn-primary" style="padding:6px 14px;font-size:0.8rem;flex-shrink:0;" onclick="sendPostToChatV8('${u._id}', '${escapeHtml(u.name || u.username)}', '${escapeHtml(authorName || '')}', '${postId}', this)">Send</button>
      </div>
    `).join('');
  }

  try {
    const [chats, suggestions] = await Promise.all([
      apiFetch('/api/chats').catch(() => []),
      apiFetch('/api/users/suggestions').catch(() => [])
    ]);
    const seen = new Set([String(currentUser?._id || '')]);
    const merged = [];
    (Array.isArray(chats) ? chats : []).forEach(c => {
      const u = c.otherUser;
      if (u && u._id && !u.isDeletedAccount && !seen.has(String(u._id))) {
        seen.add(String(u._id));
        merged.push(u);
      }
    });
    (Array.isArray(suggestions) ? suggestions : []).forEach(u => {
      if (u && u._id && !seen.has(String(u._id))) {
        seen.add(String(u._id));
        merged.push(u);
      }
    });
    basePeople = merged;
    renderSharePeople(basePeople);
  } catch {
    listEl.innerHTML = '<div style="font-size:0.84rem;color:var(--text-secondary);padding:10px 0;">Type a name above to search people.</div>';
  }

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim();
    clearTimeout(searchTimer);
    if (!q) { renderSharePeople(basePeople); return; }
    const localHits = basePeople.filter(u =>
      (u.name || '').toLowerCase().includes(q.toLowerCase()) ||
      (u.username || '').toLowerCase().includes(q.toLowerCase())
    );
    renderSharePeople(localHits);
    searchTimer = setTimeout(async () => {
      try {
        const res = await apiFetch(`/api/users/search?q=${encodeURIComponent(q)}`);
        const remote = (Array.isArray(res) ? res : []).filter(u => u && String(u._id) !== String(currentUser?._id));
        renderSharePeople(remote);
      } catch {}
    }, 220);
  });
};

window.sendPostToChatV8 = function(targetUserId, targetName, authorName, postId, btn) {
  if (!socket || !targetUserId) {
    showToast('Please wait, connecting to chat...', 'warning');
    return;
  }
  const shareUrl = `${window.location.origin}/p/${postId}`;
  socket.emit('private message', {
    to: targetUserId,
    content: `Shared a post by ${authorName || 'Swarg User'}: ${shareUrl}`
  });
  if (btn) {
    btn.textContent = 'Sent ✓';
    btn.disabled = true;
    btn.style.opacity = '0.7';
  }
  showToast(`Post sent to ${targetName}!`, 'success');
};

// Instagram-Style Public Single-Post Preview for Unregistered Visitors (/p/:postId or /?post=:postId)
(async function checkPublicSharedPostView() {
  const m = window.location.pathname.match(/^\/p\/([a-fA-F0-9]{24})/);
  const urlParams = new URLSearchParams(window.location.search);
  const sharedPostId = (m && m[1]) || urlParams.get('post');
  if (!sharedPostId) return;
  if (localStorage.getItem('token')) return; // Logged-in user uses full app

  const screen = document.getElementById('public-post-screen');
  if (!screen) return;

  const authScreen = document.getElementById('auth-screen');
  if (authScreen) authScreen.classList.add('hidden');
  screen.classList.remove('hidden');
  screen.innerHTML = '<div class="pub-post-shell"><div class="pub-post-loading">Loading post...</div></div>';

  const openLoginFromPreview = (tab = 'login') => {
    screen.classList.add('hidden');
    if (authScreen) authScreen.classList.remove('hidden');
    if (tab === 'register') {
      document.querySelector('[data-tab="register"]')?.click();
    }
  };
  window._openLoginFromPreview = openLoginFromPreview;

  try {
    const res = await fetch(`/api/public/posts/${encodeURIComponent(sharedPostId)}`);
    const data = await res.json();
    if (!res.ok || !data || data.error) {
      screen.innerHTML = `
        <div class="pub-post-shell">
          <div class="pub-top-bar">
            <span class="pub-brand">Swarg</span>
            <button type="button" class="btn-primary" style="padding:7px 14px;font-size:0.82rem;" onclick="window._openLoginFromPreview('login')">Log In</button>
          </div>
          <div class="pub-post-card" style="text-align:center;padding:32px 20px;">
            <i class="fas fa-lock" style="font-size:2rem;opacity:0.5;margin-bottom:12px;"></i>
            <h3 style="margin:0 0 8px;">Post Unavailable</h3>
            <p style="color:var(--text-secondary);font-size:0.88rem;margin:0 0 18px;">${escapeHtml(data?.error || 'This post is private or has been removed.')}</p>
            <button type="button" class="btn-primary" onclick="window._openLoginFromPreview('register')">Join Swarg Social</button>
          </div>
        </div>`;
      return;
    }

    const u = data.user || {};
    const mediaHtml = (data.media || []).map(med => {
      if (med.type === 'video') return `<video src="${med.url}" controls playsinline style="width:100%;border-radius:14px;margin-top:10px;max-height:460px;background:#000;"></video>`;
      return `<img src="${med.url}" alt="Post image" style="width:100%;border-radius:14px;margin-top:10px;max-height:480px;object-fit:cover;">`;
    }).join('');

    screen.innerHTML = `
      <div class="pub-post-shell">
        <div class="pub-top-bar">
          <span class="pub-brand">Swarg</span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn-secondary" style="padding:7px 13px;font-size:0.82rem;" onclick="window._openLoginFromPreview('login')">Log In</button>
            <button type="button" class="btn-primary" style="padding:7px 13px;font-size:0.82rem;" onclick="window._openLoginFromPreview('register')">Sign Up</button>
          </div>
        </div>

        <div class="pub-post-card">
          <div style="display:flex;align-items:center;gap:10px;cursor:pointer;" onclick="window._openLoginFromPreview('register')">
            ${getAvatarHtml(u, 42)}
            <div>
              <div style="font-weight:700;font-size:0.96rem;">${escapeHtml(u.name || 'Swarg User')} ${renderBadges(u)}</div>
              <div style="font-size:0.78rem;color:var(--text-secondary);">@${escapeHtml(u.username || '')} · ${timeAgo(data.createdAt)}</div>
            </div>
          </div>

          ${data.content ? `<div style="margin-top:12px;font-size:1rem;line-height:1.5;white-space:pre-wrap;">${escapeHtml(data.content)}</div>` : ''}
          ${mediaHtml}

          <div class="pub-post-stats" onclick="window._openLoginFromPreview('register')">
            <span><i class="far fa-heart"></i> ${data.likesCount || 0}</span>
            <span><i class="far fa-comment"></i> ${data.commentsCount || 0}</span>
            <span><i class="far fa-eye"></i> ${data.views || 0}</span>
          </div>
        </div>

        <div class="pub-cta-banner">
          <div style="font-weight:700;font-size:0.96rem;margin-bottom:4px;">Want to like, comment or see more?</div>
          <div style="font-size:0.82rem;color:var(--text-secondary);margin-bottom:14px;">Sign up or log in to Swarg Social to explore the full app.</div>
          <div style="display:flex;gap:10px;">
            <button type="button" class="btn-primary" style="flex:1;padding:11px;border-radius:12px;font-weight:600;" onclick="window._openLoginFromPreview('register')">Create Account</button>
            <button type="button" class="btn-secondary" style="flex:1;padding:11px;border-radius:12px;font-weight:600;" onclick="window._openLoginFromPreview('login')">Log In</button>
          </div>
        </div>
      </div>`;
  } catch {
    openLoginFromPreview('login');
  }
})();


// ========== SWARG v8.1: DELETE FOR ME / DELETE FOR EVERYONE & DELETE CHAT ==========
window.openDeleteMessageSheet = function(messageId, canDeleteEveryone) {
  const existing = document.getElementById('delete-msg-sheet');
  if (existing) existing.remove();
  const wrap = document.createElement('div');
  wrap.id = 'delete-msg-sheet';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);backdrop-filter:blur(6px);display:flex;align-items:flex-end;justify-content:center;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div class="share-sheet-box" style="padding:18px 16px 26px;">
      <h3 style="margin:0 0 12px;font-size:1rem;">Delete message?</h3>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${canDeleteEveryone ? `<button type="button" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;color:#f87171;font-weight:600;text-align:left;" onclick="execDeleteMessage('${messageId}', 'everyone')"><i class="fas fa-trash-alt" style="margin-right:8px;"></i> Delete for everyone</button>` : ''}
        <button type="button" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;font-weight:600;text-align:left;" onclick="execDeleteMessage('${messageId}', 'me')"><i class="fas fa-eye-slash" style="margin-right:8px;"></i> Delete for me</button>
        <button type="button" class="btn-secondary" style="width:100%;padding:11px;border-radius:12px;opacity:0.8;" onclick="document.getElementById('delete-msg-sheet')?.remove()">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
};

window.execDeleteMessage = async function(messageId, mode) {
  document.getElementById('delete-msg-sheet')?.remove();
  try {
    await apiFetch(`/api/messages/${messageId}?mode=${mode}`, { method: 'DELETE' });
    const el = document.querySelector(`.message[data-id="${messageId}"]`);
    if (mode === 'me') {
      el?.remove();
      showToast('Deleted for you', 'info');
    } else if (el) {
      el.innerHTML = '<div class="msg-deleted-placeholder"><i class="fas fa-ban"></i> This message was deleted</div>';
      showToast('Deleted for everyone', 'info');
    }
  } catch (err) {
    showToast(err.message || 'Could not delete message', 'error');
  }
};

window.deleteChatById = async function(chatId) {
  if (!chatId) return;
  const ok = await showConfirm('Delete Chat', 'Remove this conversation and its messages from your chat list?');
  if (!ok) return;
  try {
    await apiFetch(`/api/chats/${chatId}`, { method: 'DELETE' });
    showToast('Chat deleted', 'success');
    if (activeChat && String(activeChat.chatId) === String(chatId)) {
      closeActiveChat();
    } else {
      loadChatsList();
    }
  } catch (err) {
    showToast(err.message || 'Failed to delete chat', 'error');
  }
};

window.confirmDeleteActiveChat = function() {
  if (activeChat?.chatId) {
    deleteChatById(activeChat.chatId);
  } else {
    closeActiveChat();
  }
};


// ========== SWARG v8.2: SHOWCONFIRM FIX + WHATSAPP/INSTAGRAM LONG-PRESS MENUS ==========
window.showConfirm = function(title, message) {
  if (typeof showPopup === 'function') return showPopup(title, message, true);
  return Promise.resolve(window.confirm(message || title));
};

window.reactMessageWithEmoji = async function(messageId, emoji) {
  document.getElementById('msg-action-sheet')?.remove();
  try {
    const res = await apiFetch(`/api/messages/${messageId}/react`, {
      method: 'POST',
      body: JSON.stringify({ emoji })
    });
    updateMessageReactionsDom(messageId, res.reactions || []);
  } catch (err) {
    showToast(err.message || 'Could not react', 'error');
  }
};

window.openMessageActionSheet = function(msgEl) {
  if (!msgEl || !msgEl.dataset.id) return;
  const messageId = msgEl.dataset.id;
  const canDeleteAll = msgEl.dataset.canDeleteAll === '1';
  const isDeletedAll = msgEl.dataset.deletedAll === '1';
  const textContent = (msgEl.querySelector('.msg-text')?.textContent || '').trim();

  document.getElementById('msg-action-sheet')?.remove();
  if (navigator.vibrate) try { navigator.vibrate(18); } catch {}

  const emojis = ['❤️', '😂', '😮', '😢', '🔥', '👍'];
  const wrap = document.createElement('div');
  wrap.id = 'msg-action-sheet';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);backdrop-filter:blur(6px);display:flex;align-items:flex-end;justify-content:center;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div class="share-sheet-box" style="padding:18px 16px 26px;">
      ${!isDeletedAll ? `
        <div class="wa-react-bar">
          ${emojis.map(em => `<button type="button" class="wa-react-btn" onclick="reactMessageWithEmoji('${messageId}', '${em}')">${em}</button>`).join('')}
        </div>
      ` : ''}
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${!isDeletedAll ? `<button type="button" id="wa-reply-msg-btn" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;font-weight:600;text-align:left;color:#a5b4fc;"><i class="fas fa-reply" style="margin-right:10px;"></i> Reply</button>` : ''}
        ${textContent && !isDeletedAll ? `<button type="button" id="wa-copy-msg-btn" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;font-weight:600;text-align:left;"><i class="fas fa-copy" style="margin-right:10px;"></i> Copy text</button>` : ''}
        ${canDeleteAll ? `<button type="button" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;color:#f87171;font-weight:600;text-align:left;" onclick="document.getElementById('msg-action-sheet')?.remove(); execDeleteMessage('${messageId}', 'everyone')"><i class="fas fa-trash-alt" style="margin-right:10px;"></i> Delete for everyone</button>` : ''}
        <button type="button" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;font-weight:600;text-align:left;" onclick="document.getElementById('msg-action-sheet')?.remove(); execDeleteMessage('${messageId}', 'me')"><i class="fas fa-eye-slash" style="margin-right:10px;"></i> Delete for me</button>
        <button type="button" class="btn-secondary" style="width:100%;padding:11px;border-radius:12px;opacity:0.8;" onclick="document.getElementById('msg-action-sheet')?.remove()">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
  const replyBtn = wrap.querySelector('#wa-reply-msg-btn');
  if (replyBtn) {
    replyBtn.onclick = () => {
      wrap.remove();
      const sName = msgEl.dataset.senderName || 'Message';
      const preview = textContent || (msgEl.querySelector('img') ? '📷 Photo' : (msgEl.querySelector('.swarg-audio-card') ? '🎤 Voice message' : 'Attachment'));
      setChatReply({ messageId, senderName: sName, text: preview });
    };
  }
  const copyBtn = wrap.querySelector('#wa-copy-msg-btn');
  if (copyBtn) {
    copyBtn.onclick = () => {
      if (navigator.clipboard) navigator.clipboard.writeText(textContent).catch(() => {});
      showToast('Message copied!', 'success');
      wrap.remove();
    };
  }
};

window.openChatActionSheet = function(chatId, chatName) {
  if (!chatId) return;
  document.getElementById('chat-action-sheet')?.remove();
  if (navigator.vibrate) try { navigator.vibrate(18); } catch {}
  const wrap = document.createElement('div');
  wrap.id = 'chat-action-sheet';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);backdrop-filter:blur(6px);display:flex;align-items:flex-end;justify-content:center;';
  wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
  wrap.innerHTML = `
    <div class="share-sheet-box" style="padding:18px 16px 26px;">
      <h3 style="margin:0 0 12px;font-size:1rem;">${escapeHtml(chatName || 'Chat Options')}</h3>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <button type="button" class="btn-secondary" style="width:100%;padding:12px;border-radius:12px;color:#f87171;font-weight:600;text-align:left;" onclick="document.getElementById('chat-action-sheet')?.remove(); deleteChatById('${chatId}')"><i class="fas fa-trash-alt" style="margin-right:10px;"></i> Delete chat</button>
        <button type="button" class="btn-secondary" style="width:100%;padding:11px;border-radius:12px;opacity:0.8;" onclick="document.getElementById('chat-action-sheet')?.remove()">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
};

// Unified Long-Press (Touch + Mouse + ContextMenu) for Chat Rows & Message Bubbles
(function bindWhatsAppLongPress() {
  let lpTimer = null;
  let startX = 0, startY = 0;

  function clearLP() {
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
  }

  document.addEventListener('touchstart', (e) => {
    const msgEl = e.target.closest('.message[data-id]');
    const chatEl = !msgEl ? e.target.closest('.chat-item[data-chat-id]') : null;
    if (!msgEl && !chatEl) return;
    if (e.target.closest('button, a, audio, video, input')) return;
    const t = e.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    clearLP();
    lpTimer = setTimeout(() => {
      window._swargLPTriggered = true;
      if (msgEl) openMessageActionSheet(msgEl);
      else if (chatEl) openChatActionSheet(chatEl.dataset.chatId, chatEl.dataset.chatName);
    }, 420);
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!lpTimer) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - startX) > 12 || Math.abs(t.clientY - startY) > 12) clearLP();
  }, { passive: true });

  document.addEventListener('touchend', clearLP, { passive: true });
  document.addEventListener('touchcancel', clearLP, { passive: true });

  // Desktop right-click support on messages & chat rows
  document.addEventListener('contextmenu', (e) => {
    const msgEl = e.target.closest('.message[data-id]');
    const chatEl = !msgEl ? e.target.closest('.chat-item[data-chat-id]') : null;
    if (msgEl) {
      e.preventDefault();
      openMessageActionSheet(msgEl);
    } else if (chatEl) {
      e.preventDefault();
      openChatActionSheet(chatEl.dataset.chatId, chatEl.dataset.chatName);
    }
  });
})();


// ========== SWARG v8.3.0: WHATSAPP REPLY-TO-MESSAGE + SWARG AI CHAT + AI POST POLISH ==========
window._swargReplyTo = null;

window.setChatReply = function(info) {
  window._swargReplyTo = info;
  const bar = document.getElementById('chat-reply-bar');
  const sEl = document.getElementById('chat-reply-sender');
  const tEl = document.getElementById('chat-reply-text');
  if (!bar) return;
  if (sEl) sEl.textContent = `Replying to ${info.senderName || 'Message'}`;
  if (tEl) tEl.textContent = (info.text || '').slice(0, 120);
  bar.classList.remove('hidden');
  document.getElementById('chat-text-input')?.focus();
};

window.clearChatReply = function() {
  window._swargReplyTo = null;
  document.getElementById('chat-reply-bar')?.classList.add('hidden');
};

window.jumpToQuotedMessage = function(msgId) {
  if (!msgId) return;
  const target = document.querySelector(`.message[data-id="${msgId}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('msg-highlight-flash');
  void target.offsetWidth;
  target.classList.add('msg-highlight-flash');
};

// Hook Swarg AI overlay & action sheets into Android Back button
if (typeof window.swargHandleBack === 'function') {
  const _prevBackV83 = window.swargHandleBack;
  window.swargHandleBack = function() {
    if (document.getElementById('msg-action-sheet')) { document.getElementById('msg-action-sheet').remove(); return 'handled'; }
    if (document.getElementById('chat-action-sheet')) { document.getElementById('chat-action-sheet').remove(); return 'handled'; }
    return _prevBackV83();
  };
}
