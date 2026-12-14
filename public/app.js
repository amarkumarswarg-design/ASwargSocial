// ==================== Configuration ====================
// PWA Service Worker Registration
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

const API_BASE = '';
let socket = null;
let currentUser = null;
let currentChatUser = null;
let currentGroup = null;
let activeChatId = null;
let activeGroupId = null;
let cropper = null;
let currentPostId = null;
let editingPostId = null;
let unsavedChanges = false;
let historyStack = [];
let onlineUserIds = new Set();
let userBookmarks = new Set();
let feedPage = 1;
let feedHasMore = true;
let searchSeq = 0;

// In-flight locks for optimistic UI
const pendingLikes = new Set();
const pendingBookmarks = new Set();
const pendingFollows = new Set();

// Lightweight client-side view cache (15s TTL)
const viewCache = {
  feed: { data: null, stories: null, ts: 0 },
  users: { data: null, ts: 0 },
  notifications: { data: null, ts: 0 },
  chats: { data: null, ts: 0 }
};
const CACHE_TTL = 15000;

function invalidateCache(keys) {
  (keys || Object.keys(viewCache)).forEach(k => {
    if (viewCache[k]) viewCache[k].ts = 0;
  });
}

// DOM Elements (cached on DOMContentLoaded)
let loadingEl, authContainer, mainContainer, contentArea, bottomNavItems, fabCreate;

// ==================== Helper Functions ====================
function showLoading() { loadingEl?.classList.remove('hidden'); }
function hideLoading() { loadingEl?.classList.add('hidden'); }

function getToken() { return localStorage.getItem('token'); }
function setToken(token) {
  if (token) localStorage.setItem('token', token);
  else {
    localStorage.removeItem('token');
    localStorage.removeItem('swarg_user');
  }
}

function getCachedUser() {
  try {
    const raw = localStorage.getItem('swarg_user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setCachedUser(user) {
  if (user) {
    try { localStorage.setItem('swarg_user', JSON.stringify(user)); } catch {}
  } else {
    localStorage.removeItem('swarg_user');
  }
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizePreview(text) {
  if (!text) return '';
  // Remove replacement characters and non-printable control chars that render as boxes
  const cleaned = String(text).replace(/[\uFFFD\u0000-\u001F\u007F-\u009F]/g, '').trim();
  return escapeHtml(cleaned || 'Media message');
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-8px)';
    toast.style.transition = 'all 0.2s ease';
    setTimeout(() => toast.remove(), 220);
  }, 2600);
}

async function apiRequest(endpoint, options = {}) {
  const token = getToken();
  const headers = { 'Content-Type': 'application/json', ...options.headers };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${endpoint}`, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  let data = {};
  if (contentType.includes('application/json')) {
    data = await res.json().catch(() => ({}));
  } else {
    const text = await res.text().catch(() => '');
    data = { error: text || `Server error (${res.status})` };
  }

  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Client-side Canvas Image Compression (max 5MB input, compressed JPEG output)
function compressImageFile(file, maxDim = 1080, quality = 0.8) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('No file selected'));
    const maxBytes = 5 * 1024 * 1024; // 5MB
    if (file.size > maxBytes) {
      return reject(new Error('Image is larger than 5MB. Please pick a smaller image.'));
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => resolve(e.target.result);
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function debounce(fn, delay) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), delay); };
}

function formatTime(dateString) {
  if (!dateString) return '';
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now - date;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

function formatExactTime(dateString) {
  const date = new Date(dateString);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateHeader(dateString) {
  const date = new Date(dateString);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function updateOnlineStatus(userId, isUserOnline) {
  document.querySelectorAll(`[data-online-id="${userId}"]`).forEach(dot => {
    dot.style.display = isUserOnline ? 'block' : 'none';
  });
}

function isOnline(userId) {
  return onlineUserIds.has(userId ? userId.toString() : '');
}

function renderSkeletonCards(count = 3) {
  return Array.from({ length: count }, () => `
    <div class="skeleton-card">
      <div class="skeleton-row">
        <div class="skeleton-circle"></div>
        <div style="flex:1;">
          <div class="skeleton-line" style="width:45%;"></div>
          <div class="skeleton-line" style="width:28%; height:9px;"></div>
        </div>
      </div>
      <div class="skeleton-line" style="width:92%;"></div>
      <div class="skeleton-line" style="width:70%;"></div>
    </div>
  `).join('');
}

// ==================== Custom Popup (for confirmations & important dialogs) ====================
function showPopup(message, type = 'info', callback = null) {
  const modal = document.getElementById('popup-modal');
  const titleEl = document.getElementById('popup-title');
  const msgEl = document.getElementById('popup-message');
  const confirmBtn = document.getElementById('popup-confirm');
  const cancelBtn = document.getElementById('popup-cancel');

  msgEl.textContent = message;

  if (type === 'success') titleEl.textContent = 'Success';
  else if (type === 'error') titleEl.textContent = 'Error';
  else if (type === 'warning') titleEl.textContent = 'Warning';
  else if (type === 'confirm') titleEl.textContent = 'Confirm';
  else titleEl.textContent = 'Notice';

  if (type === 'confirm') {
    cancelBtn.classList.remove('hidden');
    confirmBtn.textContent = 'Yes';
  } else {
    cancelBtn.classList.add('hidden');
    confirmBtn.textContent = 'OK';
  }

  modal.classList.add('active');

  confirmBtn.onclick = () => {
    modal.classList.remove('active');
    if (callback) callback(true);
  };

  cancelBtn.onclick = () => {
    modal.classList.remove('active');
    if (callback) callback(false);
  };

  document.querySelector('.close-popup').onclick = () => {
    modal.classList.remove('active');
    if (callback) callback(false);
  };
}

// ==================== Unsaved Changes Warning ====================
window.addEventListener('beforeunload', (e) => {
  if (unsavedChanges) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ==================== Back Button Handling ====================
window.addEventListener('popstate', () => {
  if (historyStack.length > 1) {
    historyStack.pop();
    const prevState = historyStack[historyStack.length - 1];
    if (prevState.view === 'chat' && prevState.chatId) {
      openChat(prevState.userId, prevState.chatId, false);
    } else if (prevState.view === 'group' && prevState.groupId) {
      openGroup(prevState.groupId, false);
    } else {
      loadView(prevState.view, prevState.param, false);
    }
  }
});

function pushHistory(view, param, chatId, groupId) {
  const state = { view, param, chatId, groupId };
  historyStack.push(state);
  history.pushState(state, '');
}

// ==================== Initialization ====================
document.addEventListener('DOMContentLoaded', async () => {
  loadingEl = document.getElementById('loading');
  authContainer = document.getElementById('auth-container');
  mainContainer = document.getElementById('main-container');
  contentArea = document.getElementById('content-area');
  bottomNavItems = document.querySelectorAll('.nav-item');
  fabCreate = document.getElementById('fab-create');

  // Password show/hide toggles
  document.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest('.toggle-password');
    if (!toggleBtn) return;
    const input = document.getElementById(toggleBtn.dataset.target);
    if (!input) return;
    const isPass = input.type === 'password';
    input.type = isPass ? 'text' : 'password';
    const icon = toggleBtn.querySelector('i');
    if (icon) {
      icon.classList.toggle('fa-eye', !isPass);
      icon.classList.toggle('fa-eye-slash', isPass);
    }
  });

  // Session restoration on reload — NEVER log out on transient network/5xx errors
  if (getToken()) {
    const cachedUser = getCachedUser();
    if (cachedUser) {
      currentUser = cachedUser;
      authContainer.classList.add('hidden');
      mainContainer.classList.remove('hidden');
      initApp();
      // Verify token silently in background
      apiRequest('/api/auth/me')
        .then((freshUser) => {
          currentUser = freshUser;
          setCachedUser(freshUser);
        })
        .catch((err) => {
          if (err.status === 401) {
            setToken(null);
            showAuth();
            showToast('Session expired. Please log in again.', 'warning');
          }
        });
    } else {
      try {
        showLoading();
        currentUser = await apiRequest('/api/auth/me');
        setCachedUser(currentUser);
        authContainer.classList.add('hidden');
        mainContainer.classList.remove('hidden');
        initApp();
      } catch (err) {
        if (err.status === 401) {
          setToken(null);
          showAuth();
        } else {
          showAuth();
          showToast('Server is waking up. Please try again in a moment.', 'warning');
        }
      } finally {
        hideLoading();
      }
    }
  } else {
    showAuth();
  }

  // Auth tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      document.querySelectorAll('.auth-form').forEach(f => f.classList.remove('active'));
      document.getElementById(`${tab}-form`).classList.add('active');
      document.getElementById('ssn-display').classList.add('hidden');
      document.getElementById('login-message').textContent = '';
      document.getElementById('register-message').textContent = '';
    });
  });

  // Clear inline auth errors when typing
  ['login-identifier', 'login-password'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
      document.getElementById('login-message').textContent = '';
    });
  });
  ['reg-name', 'reg-username', 'reg-password'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', () => {
      document.getElementById('register-message').textContent = '';
    });
  });

  // Registration DP + cropper with 5MB guard
  const regDp = document.getElementById('reg-dp');
  const dpPreview = document.getElementById('dp-preview');
  const dpPreviewContainer = document.getElementById('dp-preview-container');
  const cropBtn = document.getElementById('crop-btn');
  regDp?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      showToast('Please choose an image smaller than 5MB.', 'warning');
      regDp.value = '';
      return;
    }
    try {
      const compressed = await compressImageFile(file, 900, 0.82);
      dpPreview.src = compressed;
      window.regDpBase64 = compressed;
      dpPreviewContainer.classList.remove('hidden');
      if (cropper) cropper.destroy();
      cropper = new Cropper(dpPreview, { aspectRatio: 1, viewMode: 1 });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  cropBtn?.addEventListener('click', () => {
    if (cropper) {
      const canvas = cropper.getCroppedCanvas({ width: 480, height: 480 });
      window.regDpBase64 = canvas.toDataURL('image/jpeg', 0.8);
      showToast('Profile photo cropped!', 'success');
    }
  });

  // Register submit
  document.getElementById('register-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('reg-name').value.trim();
    const username = document.getElementById('reg-username').value.trim();
    const password = document.getElementById('reg-password').value;
    const profilePic = window.regDpBase64 || '';
    const msgEl = document.getElementById('register-message');
    const submitBtn = document.getElementById('register-submit-btn');

    msgEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating account...';
    try {
      const data = await apiRequest('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ name, username, password, profilePic })
      });
      setToken(data.token);
      currentUser = data.user;
      setCachedUser(data.user);
      msgEl.style.color = '#10b981';
      msgEl.textContent = 'Account created! Logging you in...';
      document.getElementById('ssn-value').textContent = data.user.ssn;
      document.getElementById('ssn-display').classList.remove('hidden');
      showToast('Welcome to Swarg Social!', 'success');
      setTimeout(() => {
        authContainer.classList.add('hidden');
        mainContainer.classList.remove('hidden');
        initApp();
      }, 1500);
    } catch (err) {
      msgEl.style.color = '#f472b6';
      msgEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Register';
    }
  });

  // Login submit (clean single inline error — no duplicate popup)
  document.getElementById('login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = document.getElementById('login-identifier').value.trim();
    const password = document.getElementById('login-password').value;
    const msgEl = document.getElementById('login-message');
    const submitBtn = document.getElementById('login-submit-btn');

    msgEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Logging in...';
    try {
      const data = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password })
      });
      setToken(data.token);
      currentUser = data.user;
      setCachedUser(data.user);
      authContainer.classList.add('hidden');
      mainContainer.classList.remove('hidden');
      showToast(`Welcome back, ${data.user.name}!`, 'success');
      initApp();
    } catch (err) {
      msgEl.style.color = '#f472b6';
      msgEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Login';
    }
  });

  // One-Click Guest / AI Demo Mode
  document.getElementById('guest-login-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('guest-login-btn');
    const msgEl = document.getElementById('login-message');
    msgEl.textContent = '';
    btn.disabled = true;
    const prevHtml = btn.innerHTML;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Entering Demo Mode...';
    try {
      const data = await apiRequest('/api/auth/guest', { method: 'POST' });
      setToken(data.token);
      currentUser = data.user;
      setCachedUser(data.user);
      authContainer.classList.add('hidden');
      mainContainer.classList.remove('hidden');
      showToast('Entered Guest / AI Demo Mode!', 'success');
      initApp();
    } catch (err) {
      msgEl.style.color = '#f472b6';
      msgEl.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  });

  document.getElementById('copy-ssn')?.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('ssn-value').textContent);
    showToast('Swarg SSN copied!', 'success');
  });

  window.logout = () => {
    setToken(null);
    invalidateCache();
    window.location.reload();
  };

  window.showAbout = () => {
    document.getElementById('settings-modal')?.classList.remove('active');
    document.getElementById('about-modal').classList.add('active');
  };

  window.showLegalModal = (type) => {
    document.getElementById('settings-modal')?.classList.remove('active');
    const titleEl = document.getElementById('legal-modal-title');
    const bodyEl = document.getElementById('legal-modal-body');
    if (type === 'terms') {
      titleEl.textContent = 'Terms of Service';
      bodyEl.innerHTML = `
        <p><strong>1. Community Respect:</strong> Be respectful when posting, commenting, and messaging on Swarg Social. Harassment, spam, or illegal content is not permitted.</p>
        <p><strong>2. Virtual SSNs:</strong> Swarg Social Numbers (<code>+1(212)908-XXXX</code>) are fictional in-app identifiers for connecting with friends and testing features. They are not real phone numbers.</p>
        <p><strong>3. Guest / Demo Mode:</strong> Guest accounts are shared demo spaces intended for quick exploration and testing. Avoid posting personal or private information in Guest Mode.</p>
      `;
    } else {
      titleEl.textContent = 'Privacy Policy';
      bodyEl.innerHTML = `
        <p><strong>1. Data We Store:</strong> Swarg Social stores only the profile details, posts, comments, and messages you choose to submit.</p>
        <p><strong>2. Passwords & Sessions:</strong> Passwords are encrypted with bcrypt. Login sessions use secure tokens stored locally in your browser so you stay signed in across reloads.</p>
        <p><strong>3. Control Over Your Data:</strong> You can edit your profile, delete individual posts or comments, or permanently delete your account anytime from Edit Profile.</p>
      `;
    }
    document.getElementById('legal-modal').classList.add('active');
  };

  window.openCreateGroup = () => {
    document.getElementById('new-chat-modal').classList.remove('active');
    document.getElementById('create-group-modal').classList.add('active');
  };

  window.openAddContact = () => {
    document.getElementById('new-chat-modal').classList.remove('active');
    document.getElementById('add-contact-modal').classList.add('active');
  };

  document.querySelectorAll('.close-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.closest('.modal')?.classList.remove('active');
    });
  });

  // Close modal when clicking backdrop
  document.querySelectorAll('.modal').forEach(modal => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal && modal.id !== 'popup-modal') {
        modal.classList.remove('active');
      }
    });
  });

  document.addEventListener('click', (e) => {
    if (e.target.id === 'delete-account-btn') {
      deleteAccount();
    }
  });

  // Edit profile modal save
  document.getElementById('save-profile')?.addEventListener('click', saveProfile);
  document.getElementById('change-pic-btn')?.addEventListener('click', () => {
    document.getElementById('edit-dp').click();
  });
  document.getElementById('edit-dp')?.addEventListener('change', handleEditDp);

  // Edit Post modal save
  document.getElementById('save-edit-post')?.addEventListener('click', saveEditedPost);

  // Group settings
  document.getElementById('generate-invite')?.addEventListener('click', generateInviteLink);
  document.getElementById('update-group')?.addEventListener('click', updateGroup);
  document.getElementById('copy-invite')?.addEventListener('click', copyInviteLink);

  // FAB click
  fabCreate?.addEventListener('click', () => {
    document.getElementById('create-post-modal').classList.add('active');
    setTimeout(() => document.getElementById('post-content')?.focus(), 100);
  });

  // Create post modal
  document.getElementById('attach-media')?.addEventListener('click', () => {
    document.getElementById('post-media').click();
  });
  document.getElementById('post-media')?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 1200, 0.8);
      document.getElementById('post-media-preview').innerHTML = `<img src="${compressed}" style="max-width:140px; border-radius:12px;">`;
      window.postMediaBase64 = compressed;
      unsavedChanges = true;
    } catch (err) {
      showToast(err.message, 'warning');
    }
  });

  document.getElementById('submit-post')?.addEventListener('click', async () => {
    const content = document.getElementById('post-content').value.trim();
    const mediaBase64 = window.postMediaBase64;
    if (!content && !mediaBase64) return showToast('Write something or attach an image first.', 'warning');
    const media = mediaBase64 ? [{ url: mediaBase64, type: 'image' }] : [];
    const btn = document.getElementById('submit-post');
    const originalText = btn.textContent;
    btn.textContent = 'Posting...';
    btn.disabled = true;
    try {
      await apiRequest('/api/posts', { method: 'POST', body: JSON.stringify({ content, media }) });
      document.getElementById('post-content').value = '';
      document.getElementById('post-media-preview').innerHTML = '';
      delete window.postMediaBase64;
      unsavedChanges = false;
      invalidateCache(['feed']);
      showToast('Post published!', 'success');
      document.getElementById('create-post-modal').classList.remove('active');
      loadView('feed');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.textContent = originalText;
      btn.disabled = false;
    }
  });

  // Group creation: member search
  document.getElementById('member-search')?.addEventListener('input', debounce(searchMembers, 300));
  window.selectedMembers = [];
  window.selectedMemberNames = {};

  document.getElementById('group-dp-create')?.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 600, 0.8);
      window.groupDpBase64 = compressed;
      document.getElementById('group-dp-create-preview').innerHTML = `<img src="${compressed}" style="max-width:90px; border-radius:12px; margin-top:8px;">`;
    } catch (err) {
      showToast(err.message, 'warning');
    }
  });

  document.getElementById('create-group-btn')?.addEventListener('click', async () => {
    const name = document.getElementById('group-name').value.trim();
    const dpBase64 = window.groupDpBase64;
    const members = window.selectedMembers || [];
    if (!name) return showToast('Enter a group name', 'warning');
    try {
      await apiRequest('/api/groups', {
        method: 'POST',
        body: JSON.stringify({ name, dp: dpBase64, members })
      });
      document.getElementById('create-group-modal').classList.remove('active');
      document.getElementById('group-name').value = '';
      document.getElementById('group-dp-create-preview').innerHTML = '';
      window.groupDpBase64 = null;
      window.selectedMembers = [];
      window.selectedMemberNames = {};
      updateSelectedMembers();
      invalidateCache(['chats']);
      showToast('Group created!', 'success');
      loadView('chats');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('save-contact')?.addEventListener('click', async () => {
    const identifier = document.getElementById('contact-identifier').value.trim();
    const nickname = document.getElementById('contact-nickname').value.trim();
    if (!identifier) return showToast('Enter username or SSN', 'warning');
    try {
      await apiRequest('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({ identifier, nickname })
      });
      document.getElementById('add-contact-modal').classList.remove('active');
      document.getElementById('contact-identifier').value = '';
      document.getElementById('contact-nickname').value = '';
      showToast('Contact added!', 'success');
      if (document.getElementById('chats-view')?.classList.contains('active')) {
        loadView('chats');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
});

function showAuth() {
  authContainer.classList.remove('hidden');
  mainContainer.classList.add('hidden');
}

let appInitialized = false;
function initApp() {
  if (appInitialized) {
    loadView('feed');
    return;
  }
  appInitialized = true;

  socket = io({ auth: { token: getToken() } });
  socket.on('connect', () => console.log('Socket connected'));
  socket.on('connect_error', (err) => console.warn('Socket reconnect:', err.message));
  socket.on('private message', handleIncomingPrivateMessage);
  socket.on('group message', handleIncomingGroupMessage);
  socket.on('message deleted', handleMessageDeleted);
  socket.on('message read', handleMessageRead);
  socket.on('new notification', handleNewNotification);
  socket.on('user online', (data) => {
    onlineUserIds.add(data.userId);
    updateOnlineStatus(data.userId, true);
  });
  socket.on('user offline', (data) => {
    onlineUserIds.delete(data.userId);
    updateOnlineStatus(data.userId, false);
  });
  socket.on('message reaction', (data) => {
    const msgEl = document.querySelector(`.message[data-message-id="${data.messageId}"]`);
    if (msgEl) {
      let rd = msgEl.querySelector('.msg-reactions');
      if (!rd) { rd = document.createElement('div'); rd.className = 'msg-reactions'; msgEl.appendChild(rd); }
      const grouped = {};
      data.reactions.forEach(r => { grouped[r.emoji] = (grouped[r.emoji] || 0) + 1; });
      rd.innerHTML = Object.entries(grouped).map(([e, c]) => `<span class="reaction-pill">${e} ${c}</span>`).join('');
    }
  });
  socket.on('system notification', (data) => {
    showToast(`${data.from}: ${data.message}`, 'info');
  });

  // Load bookmarks & online users (non-blocking)
  apiRequest('/api/posts/bookmarks').then(posts => {
    userBookmarks = new Set(posts.map(p => p._id));
  }).catch(() => {});
  apiRequest('/api/users/online').then(d => {
    (d.onlineIds || []).forEach(id => onlineUserIds.add(id));
  }).catch(() => {});

  bottomNavItems.forEach(item => {
    item.addEventListener('click', () => {
      bottomNavItems.forEach(i => i.classList.remove('active'));
      item.classList.add('active');
      const view = item.dataset.view;
      loadView(view);
      if (view === 'feed') fabCreate.classList.remove('hidden');
      else fabCreate.classList.add('hidden');
    });
  });

  loadView('feed');
  pushHistory('feed');
}

async function loadView(view, param, addToHistory = true) {
  unsavedChanges = false;
  document.body.classList.remove('chat-fullscreen');
  window.scrollTo({ top: 0, behavior: 'instant' });

  // Sync active nav highlight
  bottomNavItems?.forEach(i => {
    i.classList.toggle('active', i.dataset.view === view);
  });

  if (view === 'feed') {
    fabCreate.classList.remove('hidden');
    await renderFeed();
  } else if (view === 'search') {
    fabCreate.classList.add('hidden');
    await renderSearch();
  } else if (view === 'notifications') {
    fabCreate.classList.add('hidden');
    await renderNotifications();
  } else if (view === 'chats') {
    fabCreate.classList.add('hidden');
    await renderChats();
  } else if (view === 'profile') {
    fabCreate.classList.add('hidden');
    await renderProfile(param || currentUser._id);
  } else if (view === 'group-info') {
    fabCreate.classList.add('hidden');
    await renderGroupInfo(param);
  }
  if (addToHistory) pushHistory(view, param);
}

// ==================== Feed ====================
async function renderFeed() {
  feedPage = 1;
  feedHasMore = true;
  contentArea.innerHTML = `
    <div class="view active" id="feed-view">
      <div class="story-row" id="story-row"></div>
      <div id="feed-posts">${renderSkeletonCards(3)}</div>
      <div class="load-more-wrap" id="feed-load-more-wrap"></div>
    </div>
  `;

  const now = Date.now();
  if (viewCache.feed.data && now - viewCache.feed.ts < CACHE_TTL) {
    renderStoriesUI(viewCache.feed.stories || []);
    renderFeedPostsUI(viewCache.feed.data, false);
    // Quiet background refresh
    Promise.all([
      apiRequest('/api/stories/feed').catch(() => null),
      apiRequest('/api/posts/feed?page=1').catch(() => null)
    ]).then(([storiesData, posts]) => {
      if (storiesData) {
        viewCache.feed.stories = storiesData;
        if (document.getElementById('story-row')) renderStoriesUI(storiesData);
      }
      if (posts) {
        viewCache.feed.data = posts;
        viewCache.feed.ts = Date.now();
        if (document.getElementById('feed-posts') && feedPage === 1) renderFeedPostsUI(posts, false);
      }
    });
    return;
  }

  await Promise.all([loadStories(), loadFeedPosts(1, false)]);
}

async function loadStories() {
  try {
    const storiesData = await apiRequest('/api/stories/feed');
    viewCache.feed.stories = storiesData;
    renderStoriesUI(storiesData);
  } catch (err) {
    console.error(err);
  }
}

function renderStoriesUI(storiesData) {
  const container = document.getElementById('story-row');
  if (!container) return;
  container.innerHTML = `
    <div class="story-item add-story" id="add-story-btn">
      <div class="story-avatar">
        <i class="fas fa-plus"></i>
      </div>
      <span class="story-name">Add</span>
    </div>
  ` + storiesData.map(s => `
    <div class="story-item" data-story-id="${s._id}">
      <div class="story-avatar">
        ${s.user.profilePic
          ? `<img src="${s.user.profilePic}" loading="lazy" alt="${escapeHtml(s.user.name)}">`
          : `<div class="default-avatar" style="width:54px;height:54px;">${escapeHtml(s.user.name.charAt(0).toUpperCase())}</div>`}
      </div>
      <span class="story-name">${escapeHtml(s.user.username)}</span>
    </div>
  `).join('');

  document.getElementById('add-story-btn')?.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        showLoading();
        const compressed = await compressImageFile(file, 1080, 0.8);
        await apiRequest('/api/stories', {
          method: 'POST',
          body: JSON.stringify({ media: compressed })
        });
        invalidateCache(['feed']);
        showToast('Story posted!', 'success');
        loadView('feed');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        hideLoading();
      }
    };
    input.click();
  });

  document.querySelectorAll('.story-item[data-story-id]').forEach(item => {
    item.addEventListener('click', () => {
      const id = item.dataset.storyId;
      const story = storiesData.find(s => s._id === id);
      if (story) showStory(story);
    });
  });
}

function showStory(story) {
  const modal = document.getElementById('story-viewer-modal');
  document.getElementById('story-username').textContent = story.user.username;
  document.getElementById('story-image-container').innerHTML = `<img src="${story.media.url}" alt="Story">`;
  document.getElementById('story-likes').textContent = story.viewers.length;
  const likeBtn = document.getElementById('like-story');
  const deleteBtn = document.getElementById('delete-story');

  likeBtn.classList.toggle('liked', story.viewers.includes(currentUser._id));
  likeBtn.onclick = async () => {
    try {
      const data = await apiRequest(`/api/stories/${story._id}/like`, { method: 'POST' });
      document.getElementById('story-likes').textContent = data.viewers.length;
      likeBtn.classList.toggle('liked');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  deleteBtn.style.display = story.user._id === currentUser._id ? 'inline-flex' : 'none';
  deleteBtn.onclick = async () => {
    if (story.user._id !== currentUser._id) return showToast('You can only delete your own stories', 'warning');
    showPopup('Delete this story?', 'confirm', async (confirmed) => {
      if (confirmed) {
        try {
          await apiRequest(`/api/stories/${story._id}`, { method: 'DELETE' });
          modal.classList.remove('active');
          invalidateCache(['feed']);
          showToast('Story deleted', 'info');
          loadView('feed');
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });
  };
  modal.classList.add('active');
}

async function loadFeedPosts(page = 1, append = false) {
  try {
    const posts = await apiRequest(`/api/posts/feed?page=${page}`);
    if (page === 1) {
      viewCache.feed.data = posts;
      viewCache.feed.ts = Date.now();
    }
    feedHasMore = posts.length >= 10;
    renderFeedPostsUI(posts, append);
  } catch (err) {
    const el = document.getElementById('feed-posts');
    if (el && !append) el.innerHTML = `<div class="empty-state">Could not load feed. Pull to refresh or tap Feed again.</div>`;
    console.error(err);
  }
}

function renderFeedPostsUI(posts, append = false) {
  const container = document.getElementById('feed-posts');
  if (!container) return;
  if (!append && posts.length === 0) {
    container.innerHTML = `<div class="empty-state">No posts yet. Tap + to create the first post!</div>`;
  } else if (append) {
    container.insertAdjacentHTML('beforeend', posts.map(post => renderPost(post)).join(''));
  } else {
    container.innerHTML = posts.map(post => renderPost(post)).join('');
  }
  attachPostListeners(container);

  const wrap = document.getElementById('feed-load-more-wrap');
  if (wrap) {
    if (feedHasMore && posts.length >= 10) {
      wrap.innerHTML = `<button type="button" class="btn-secondary" id="load-more-posts-btn">Load More Posts</button>`;
      document.getElementById('load-more-posts-btn').onclick = async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Loading...';
        feedPage += 1;
        await loadFeedPosts(feedPage, true);
      };
    } else {
      wrap.innerHTML = '';
    }
  }
}

function renderPost(post) {
  const likesArr = post.likes || [];
  const commentsArr = post.comments || [];
  const liked = likesArr.some(id => id.toString() === currentUser._id.toString());
  const bookmarked = userBookmarks.has(post._id);
  const isOwn = post.user._id === currentUser._id;
  const isEdited = post.updatedAt && post.createdAt && (new Date(post.updatedAt) - new Date(post.createdAt) > 2000);

  return `
    <div class="post-card" data-post-id="${post._id}">
      <div class="post-header" onclick="openProfile('${post.user._id}')">
        ${post.user.profilePic
          ? `<img src="${post.user.profilePic}" class="post-avatar" loading="lazy" alt="${escapeHtml(post.user.name)}">`
          : `<div class="default-avatar post-avatar" style="width:40px;height:40px;">${escapeHtml(post.user.name.charAt(0).toUpperCase())}</div>`}
        <div class="post-header-meta">
          <div class="post-user">
            <span>${escapeHtml(post.user.name)}</span>
            ${post.user.verified ? '<span class="verified-badge" title="Verified">✓</span>' : ''}
            ${post.user.ownerBadge ? '<span class="owner-badge" title="Owner">👑</span>' : ''}
            ${!isOwn ? `<button type="button" class="follow-btn-small ${post.user.isFollowing ? 'following' : ''}" data-user-id="${post.user._id}" onclick="event.stopPropagation(); toggleFollowFromPost('${post.user._id}', this)">${post.user.isFollowing ? 'Unfollow' : 'Follow'}</button>` : ''}
          </div>
          <div class="post-time">
            ${formatTime(post.createdAt)}${isEdited ? '<span class="post-edited-tag">(edited)</span>' : ''}
          </div>
        </div>
        ${isOwn ? `
          <div class="post-header-actions" onclick="event.stopPropagation()">
            <button type="button" class="edit-post-btn" data-post-id="${post._id}" title="Edit post"><i class="fas fa-pen"></i></button>
            <button type="button" class="delete-post-btn" data-post-id="${post._id}" title="Delete post"><i class="fas fa-trash"></i></button>
          </div>
        ` : ''}
      </div>
      <div class="post-content">${escapeHtml(post.content || '')}</div>
      ${(post.media || []).map(m => m.type === 'image' ? `<img src="${m.url}" class="post-media" loading="lazy" alt="Post image">` : '').join('')}
      <div class="post-actions">
        <button type="button" class="like-btn ${liked ? 'liked' : ''}" data-post-id="${post._id}">
          <i class="fas fa-heart"></i> <span class="like-count">${likesArr.length}</span>
        </button>
        <button type="button" class="comment-btn" data-post-id="${post._id}">
          <i class="fas fa-comment"></i> <span class="comment-count">${commentsArr.length}</span>
        </button>
        <button type="button" class="bookmark-btn ${bookmarked ? 'bookmarked' : ''}" data-post-id="${post._id}" onclick="event.stopPropagation(); toggleBookmark('${post._id}', this)" title="Save post">
          <i class="fa${bookmarked ? 's' : 'r'} fa-bookmark"></i>
        </button>
        <button type="button" class="share-btn" data-post-id="${post._id}" onclick="event.stopPropagation(); sharePost('${post._id}')" title="Share post">
          <i class="fas fa-share-alt"></i>
        </button>
      </div>
    </div>
  `;
}

// Optimistic Bookmark
window.toggleBookmark = async (postId, btn) => {
  if (pendingBookmarks.has(postId)) return;
  pendingBookmarks.add(postId);

  const wasBookmarked = userBookmarks.has(postId);
  const nextBookmarked = !wasBookmarked;

  // Optimistic UI update
  if (nextBookmarked) userBookmarks.add(postId);
  else userBookmarks.delete(postId);
  document.querySelectorAll(`.bookmark-btn[data-post-id="${postId}"]`).forEach(b => {
    b.classList.toggle('bookmarked', nextBookmarked);
    b.innerHTML = `<i class="fa${nextBookmarked ? 's' : 'r'} fa-bookmark"></i>`;
  });

  try {
    const data = await apiRequest(`/api/posts/${postId}/bookmark`, { method: 'POST' });
    showToast(data.bookmarked ? 'Post saved!' : 'Removed from saved', 'info');
  } catch (err) {
    // Rollback
    if (wasBookmarked) userBookmarks.add(postId);
    else userBookmarks.delete(postId);
    document.querySelectorAll(`.bookmark-btn[data-post-id="${postId}"]`).forEach(b => {
      b.classList.toggle('bookmarked', wasBookmarked);
      b.innerHTML = `<i class="fa${wasBookmarked ? 's' : 'r'} fa-bookmark"></i>`;
    });
    showToast(err.message, 'error');
  } finally {
    pendingBookmarks.delete(postId);
  }
};

// Share Post
window.sharePost = async (postId) => {
  const card = document.querySelector(`.post-card[data-post-id="${postId}"]`);
  const text = card?.querySelector('.post-content')?.textContent?.trim() || 'Check out this post on Swarg Social!';
  const shareUrl = `${window.location.origin}/?post=${postId}`;
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Swarg Social', text, url: shareUrl });
    } else {
      await navigator.clipboard.writeText(`${text}\n${shareUrl}`);
      showToast('Post link copied to clipboard!', 'success');
    }
  } catch {}
};

// Edit Post
function openEditPostModal(postId) {
  const card = document.querySelector(`.post-card[data-post-id="${postId}"]`);
  const contentEl = card?.querySelector('.post-content');
  editingPostId = postId;
  document.getElementById('edit-post-content').value = contentEl ? contentEl.textContent : '';
  document.getElementById('edit-post-modal').classList.add('active');
}

async function saveEditedPost() {
  if (!editingPostId) return;
  const newContent = document.getElementById('edit-post-content').value.trim();
  const btn = document.getElementById('save-edit-post');
  btn.disabled = true;
  btn.textContent = 'Saving...';
  try {
    await apiRequest(`/api/posts/${editingPostId}`, {
      method: 'PUT',
      body: JSON.stringify({ content: newContent })
    });
    document.querySelectorAll(`.post-card[data-post-id="${editingPostId}"] .post-content`).forEach(el => {
      el.textContent = newContent;
    });
    invalidateCache(['feed']);
    document.getElementById('edit-post-modal').classList.remove('active');
    showToast('Post updated!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save Changes';
  }
}

// Optimistic Follow from Post
window.toggleFollowFromPost = async (userId, btn) => {
  if (pendingFollows.has(userId)) return;
  pendingFollows.add(userId);

  const wasFollowing = btn.classList.contains('following');
  const nextFollowing = !wasFollowing;

  document.querySelectorAll(`.follow-btn-small[data-user-id="${userId}"]`).forEach(b => {
    b.textContent = nextFollowing ? 'Unfollow' : 'Follow';
    b.classList.toggle('following', nextFollowing);
  });

  try {
    if (wasFollowing) {
      await apiRequest(`/api/follow/${userId}`, { method: 'DELETE' });
    } else {
      await apiRequest(`/api/follow/${userId}`, { method: 'POST' });
    }
    invalidateCache(['feed', 'users']);
  } catch (err) {
    document.querySelectorAll(`.follow-btn-small[data-user-id="${userId}"]`).forEach(b => {
      b.textContent = wasFollowing ? 'Unfollow' : 'Follow';
      b.classList.toggle('following', wasFollowing);
    });
    showToast(err.message, 'error');
  } finally {
    pendingFollows.delete(userId);
  }
};

function attachPostListeners(root = document) {
  root.querySelectorAll('.like-btn').forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const postId = btn.dataset.postId;
      if (pendingLikes.has(postId)) return;
      pendingLikes.add(postId);

      const countSpan = btn.querySelector('.like-count');
      const wasLiked = btn.classList.contains('liked');
      const prevCount = parseInt(countSpan.textContent, 10) || 0;
      const nextLiked = !wasLiked;
      const nextCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));

      // Instant optimistic update
      btn.classList.toggle('liked', nextLiked);
      countSpan.textContent = nextCount;

      try {
        const data = await apiRequest(`/api/posts/${postId}/like`, { method: 'PUT' });
        const serverLiked = data.likes.some(id => id.toString() === currentUser._id.toString());
        document.querySelectorAll(`.like-btn[data-post-id="${postId}"]`).forEach(b => {
          b.classList.toggle('liked', serverLiked);
          b.querySelector('.like-count').textContent = data.likes.length;
        });
        invalidateCache(['feed']);
      } catch (err) {
        btn.classList.toggle('liked', wasLiked);
        countSpan.textContent = prevCount;
        showToast(err.message, 'error');
      } finally {
        pendingLikes.delete(postId);
      }
    });
  });

  root.querySelectorAll('.comment-btn').forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      currentPostId = btn.dataset.postId;
      loadCommentsModal(currentPostId);
    });
  });

  root.querySelectorAll('.edit-post-btn').forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditPostModal(btn.dataset.postId);
    });
  });

  root.querySelectorAll('.delete-post-btn').forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const postId = btn.dataset.postId;
      showPopup('Delete this post?', 'confirm', async (confirmed) => {
        if (confirmed) {
          try {
            await apiRequest(`/api/posts/${postId}`, { method: 'DELETE' });
            document.querySelectorAll(`.post-card[data-post-id="${postId}"]`).forEach(el => el.remove());
            invalidateCache(['feed', 'notifications']);
            showToast('Post deleted', 'info');
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      });
    });
  });
}

async function loadCommentsModal(postId) {
  const modal = document.getElementById('comments-modal');
  const list = document.getElementById('comments-list');
  const input = document.getElementById('comment-input');
  const submitBtn = document.getElementById('submit-comment');

  list.innerHTML = renderSkeletonCards(2);
  modal.classList.add('active');

  try {
    const post = await apiRequest(`/api/posts/${postId}`);
    renderCommentsList(postId, post.comments || []);

    const sendComment = async () => {
      const text = input.value.trim();
      if (!text || submitBtn.disabled) return;
      submitBtn.disabled = true;
      input.value = '';

      // Optimistic append
      const emptyMsg = list.querySelector('.empty-state');
      if (emptyMsg) emptyMsg.remove();
      const tempId = 'temp-' + Date.now();
      list.insertAdjacentHTML('beforeend', `
        <div class="comment-item" data-temp-id="${tempId}" style="opacity:0.75;">
          ${currentUser.profilePic
            ? `<img src="${currentUser.profilePic}" style="width:32px;height:32px;border-radius:50%;object-fit:cover;">`
            : `<div class="default-avatar" style="width:32px;height:32px;">${escapeHtml(currentUser.name.charAt(0).toUpperCase())}</div>`}
          <div class="comment-body">
            <strong>@${escapeHtml(currentUser.username)}</strong> ${escapeHtml(text)}
            <div class="comment-time">Just now</div>
          </div>
        </div>
      `);
      list.scrollTop = list.scrollHeight;

      try {
        const updatedComments = await apiRequest(`/api/posts/${postId}/comment`, {
          method: 'POST',
          body: JSON.stringify({ text })
        });
        renderCommentsList(postId, updatedComments);
        document.querySelectorAll(`.comment-btn[data-post-id="${postId}"] .comment-count`).forEach(span => {
          span.textContent = updatedComments.length;
        });
        invalidateCache(['feed']);
      } catch (err) {
        list.querySelector(`[data-temp-id="${tempId}"]`)?.remove();
        input.value = text;
        showToast(err.message, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    };

    submitBtn.onclick = sendComment;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendComment();
      }
    };
  } catch (err) {
    modal.classList.remove('active');
    showToast(err.message, 'error');
  }
}

function renderCommentsList(postId, comments) {
  const list = document.getElementById('comments-list');
  if (!comments.length) {
    list.innerHTML = '<div class="empty-state">No comments yet. Be the first!</div>';
    return;
  }
  list.innerHTML = comments.map(c => `
    <div class="comment-item">
      ${c.user?.profilePic
        ? `<img src="${c.user.profilePic}" style="width:32px;height:32px;border-radius:50%;object-fit:cover;" loading="lazy">`
        : `<div class="default-avatar" style="width:32px;height:32px;">${escapeHtml(c.user?.name?.charAt(0).toUpperCase() || '?')}</div>`}
      <div class="comment-body">
        <strong>@${escapeHtml(c.user?.username || 'user')}</strong> ${escapeHtml(c.text)}
        <div class="comment-time">${formatTime(c.createdAt)}</div>
      </div>
      ${c.user?._id === currentUser._id ? `<button type="button" class="delete-comment" data-comment-id="${c._id}" title="Delete comment"><i class="fas fa-trash"></i></button>` : ''}
    </div>
  `).join('');

  list.querySelectorAll('.delete-comment').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const commentId = e.currentTarget.dataset.commentId;
      try {
        await apiRequest(`/api/posts/${postId}/comment/${commentId}`, { method: 'DELETE' });
        const item = btn.closest('.comment-item');
        item?.remove();
        const remaining = list.querySelectorAll('.comment-item').length;
        document.querySelectorAll(`.comment-btn[data-post-id="${postId}"] .comment-count`).forEach(span => {
          span.textContent = remaining;
        });
        if (remaining === 0) list.innerHTML = '<div class="empty-state">No comments yet.</div>';
        invalidateCache(['feed']);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// ==================== Search ====================
async function renderSearch() {
  contentArea.innerHTML = `
    <div class="view active" id="search-view">
      <div class="search-box glass-card">
        <i class="fas fa-search"></i>
        <input type="text" id="search-input" placeholder="Search by name, @username, or SSN...">
      </div>
      <div id="search-results">${renderSkeletonCards(3)}</div>
    </div>
  `;
  document.getElementById('search-input').addEventListener('input', debounce(handleSearch, 300));
  await loadAllUsers();
}

async function loadAllUsers() {
  const now = Date.now();
  if (viewCache.users.data && now - viewCache.users.ts < CACHE_TTL) {
    displayUsers(viewCache.users.data);
    return;
  }
  try {
    const seq = ++searchSeq;
    const users = await apiRequest('/api/users/all?page=1');
    if (seq !== searchSeq) return;
    viewCache.users.data = users;
    viewCache.users.ts = Date.now();
    displayUsers(users);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function displayUsers(users) {
  const resultsDiv = document.getElementById('search-results');
  if (!resultsDiv) return;
  // Safety filter: never show own profile in search list
  const filtered = (users || []).filter(u => u._id !== currentUser._id);
  if (!filtered.length) {
    resultsDiv.innerHTML = '<div class="empty-state">No matching users found.</div>';
    return;
  }
  resultsDiv.innerHTML = filtered.map(u => `
    <div class="user-item" data-user-id="${u._id}">
      ${u.profilePic
        ? `<img src="${u.profilePic}" loading="lazy" alt="${escapeHtml(u.name)}">`
        : `<div class="default-avatar" style="width:48px;height:48px;">${escapeHtml(u.name.charAt(0).toUpperCase())}</div>`}
      <div class="user-info">
        <h4>
          <span>${escapeHtml(u.name)}</span>
          ${u.verified ? '<span class="verified-badge">✓</span>' : ''}
          ${u.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
        </h4>
        <p>@${escapeHtml(u.username)} · SSN: ${escapeHtml(u.ssn)}</p>
      </div>
      <div class="user-item-actions">
        <button type="button" class="follow-btn btn-secondary" data-user-id="${u._id}">${u.isFollowing ? 'Unfollow' : 'Follow'}</button>
        <button type="button" class="chat-btn btn-primary" data-user-id="${u._id}" title="Message"><i class="fas fa-comment"></i></button>
      </div>
    </div>
  `).join('');

  resultsDiv.querySelectorAll('.user-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (!e.target.closest('button')) openProfile(item.dataset.userId);
    });
  });

  resultsDiv.querySelectorAll('.follow-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await toggleFollow(btn.dataset.userId, btn);
    });
  });

  resultsDiv.querySelectorAll('.chat-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await navigateToChat(btn.dataset.userId);
    });
  });
}

async function handleSearch() {
  const input = document.getElementById('search-input');
  if (!input) return;
  const query = input.value.trim();
  if (query.length < 2) {
    loadAllUsers();
    return;
  }
  const seq = ++searchSeq;
  try {
    const users = await apiRequest(`/api/users/search?q=${encodeURIComponent(query)}`);
    if (seq !== searchSeq) return; // Ignore stale out-of-order response
    displayUsers(users);
  } catch (err) {
    if (seq === searchSeq) showToast(err.message, 'error');
  }
}

// ==================== Notifications ====================
async function renderNotifications() {
  contentArea.innerHTML = `
    <div class="view active" id="notifications-view">
      <div class="notifications-header">
        <h3>Notifications</h3>
        <button type="button" class="btn-secondary" id="mark-all-read-btn" style="padding:6px 14px; font-size:0.8rem;">Mark all read</button>
      </div>
      <div id="notifications-container">${renderSkeletonCards(3)}</div>
    </div>
  `;
  document.getElementById('mark-all-read-btn').onclick = async () => {
    try {
      await apiRequest('/api/notifications/read-all', { method: 'POST' });
      document.querySelectorAll('.notification-item.unread').forEach(el => el.classList.remove('unread'));
      invalidateCache(['notifications']);
      showToast('All notifications marked as read', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  await loadNotifications();
}

async function loadNotifications() {
  try {
    const notifications = await apiRequest('/api/notifications');
    viewCache.notifications.data = notifications;
    viewCache.notifications.ts = Date.now();
    const container = document.getElementById('notifications-container');
    if (!container) return;
    if (notifications.length === 0) {
      container.innerHTML = '<div class="empty-state">No notifications yet.</div>';
      return;
    }
    container.innerHTML = notifications.map(n => `
      <div class="notification-item ${n.read ? '' : 'unread'}" data-notification-id="${n._id}" data-type="${n.type}" data-from="${n.from?._id || ''}" data-post="${n.post?._id || ''}" data-group="${n.group?._id || ''}">
        ${n.from?.profilePic
          ? `<img src="${n.from.profilePic}" loading="lazy">`
          : `<div class="default-avatar" style="width:42px;height:42px;">${escapeHtml(n.from?.name?.charAt(0).toUpperCase() || 'S')}</div>`}
        <div class="notification-content">
          <div class="notification-text">${escapeHtml(n.message)}</div>
          <div class="notification-time">${formatTime(n.createdAt)}</div>
        </div>
      </div>
    `).join('');

    container.querySelectorAll('.notification-item').forEach(item => {
      item.addEventListener('click', async () => {
        const id = item.dataset.notificationId;
        item.classList.remove('unread');
        apiRequest(`/api/notifications/${id}/read`, { method: 'POST' }).catch(() => {});
        const type = item.dataset.type;
        if (type === 'follow' && item.dataset.from) {
          openProfile(item.dataset.from);
        } else if ((type === 'like' || type === 'comment' || type === 'post') && item.dataset.post) {
          loadCommentsModal(item.dataset.post);
        } else if (type === 'message' && item.dataset.from) {
          navigateToChat(item.dataset.from);
        } else if (type === 'group_message' || type === 'group_add' || type === 'group_admin') {
          loadView('chats');
        }
        document.getElementById('notifications-modal')?.classList.remove('active');
      });
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function handleNewNotification() {
  invalidateCache(['notifications']);
  if (document.getElementById('notifications-view')?.classList.contains('active')) {
    loadNotifications();
  }
}

// ==================== Profile ====================
async function renderProfile(userId) {
  contentArea.innerHTML = `<div class="view active" id="profile-view">${renderSkeletonCards(3)}</div>`;
  if (!currentUser) {
    try {
      currentUser = await apiRequest('/api/auth/me');
      setCachedUser(currentUser);
    } catch {
      showToast('Failed to load profile', 'error');
      return;
    }
  }
  const isOwn = userId === currentUser._id;
  try {
    const requests = [
      apiRequest(`/api/users/${userId}`),
      apiRequest(`/api/posts/user/${userId}`)
    ];
    if (isOwn) requests.push(apiRequest('/api/users/suggestions').catch(() => []));
    const [user, posts, suggestions = []] = await Promise.all(requests);

    // Record profile view non-blocking when viewing someone else
    if (!isOwn) {
      apiRequest(`/api/users/${userId}/view`, { method: 'POST' }).catch(() => {});
    }

    let broadcastHtml = '';
    if (isOwn && currentUser.username === 'amar') {
      try {
        const broadcast = await apiRequest('/api/users/swarg');
        broadcastHtml = `
          <div class="broadcast-card glass-card" style="margin-bottom:16px; padding:15px; display:flex; align-items:center; gap:15px; cursor:pointer;" onclick="navigateToChat('${broadcast._id}')">
            ${broadcast.profilePic ? `<img src="${broadcast.profilePic}" style="width:50px;height:50px;border-radius:50%;">` : `<div class="default-avatar" style="width:50px;height:50px;">S</div>`}
            <div>
              <h4>${escapeHtml(broadcast.name)} ${broadcast.verified ? '<span class="verified-badge">✓</span>' : ''}</h4>
              <p style="font-size:0.82rem; color:var(--text-secondary);">Broadcast channel – only you can message</p>
            </div>
          </div>
        `;
      } catch {}
    }

    const profileHtml = `
      <div class="view active" id="profile-view">
        <div class="profile-header glass-card">
          <div style="position: relative;">
            ${user.profilePic
              ? `<img src="${user.profilePic}" class="profile-avatar" alt="${escapeHtml(user.name)}">`
              : `<div class="default-avatar profile-avatar" style="width:80px;height:80px;font-size:1.8rem;">${escapeHtml(user.name.charAt(0).toUpperCase())}</div>`}
          </div>
          ${isOwn ? `<i class="fas fa-cog settings-icon" title="Settings" onclick="document.getElementById('settings-modal').classList.add('active')"></i>` : ''}
          <div style="flex:1; min-width:180px;">
            <h3>
              ${escapeHtml(user.name)}
              ${user.verified ? '<span class="verified-badge">✓</span>' : ''}
              ${user.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
            </h3>
            <p style="color:var(--text-secondary); font-size:0.9rem;">@${escapeHtml(user.username)}</p>
            <p style="color:var(--text-secondary); font-size:0.82rem;">Swarg SSN: ${escapeHtml(user.ssn)}</p>
            <div class="profile-stats">
              <div class="stat" id="followers-stat">
                <div class="stat-number">${user.followersCount || 0}</div>
                <div class="stat-label">Followers</div>
              </div>
              <div class="stat" id="following-stat">
                <div class="stat-number">${user.followingCount || 0}</div>
                <div class="stat-label">Following</div>
              </div>
              <div class="stat">
                <div class="stat-number">${user.postsCount || 0}</div>
                <div class="stat-label">Posts</div>
              </div>
            </div>
            ${!isOwn ? `
              <div style="display:flex; gap:8px; margin-top:12px; flex-wrap:wrap;">
                <button type="button" class="follow-btn btn-primary" style="padding:9px 20px;" data-user-id="${userId}">${user.isFollowing ? 'Unfollow' : 'Follow'}</button>
                <button type="button" class="btn-secondary" onclick="navigateToChat('${userId}')"><i class="fas fa-comment"></i> Message</button>
                <button type="button" class="add-contact-btn btn-secondary" data-user-id="${userId}"><i class="fas fa-user-plus"></i></button>
              </div>
            ` : ''}
          </div>
        </div>

        ${user.bio || user.work || user.education || user.location || user.relationship ? `
        <div class="profile-details glass-card">
          ${user.bio ? `<div class="detail-item"><i class="fas fa-quote-right"></i> <span>${escapeHtml(user.bio)}</span></div>` : ''}
          ${user.work ? `<div class="detail-item"><i class="fas fa-briefcase"></i> <span>${escapeHtml(user.work)}</span></div>` : ''}
          ${user.education ? `<div class="detail-item"><i class="fas fa-graduation-cap"></i> <span>${escapeHtml(user.education)}</span></div>` : ''}
          ${user.location ? `<div class="detail-item"><i class="fas fa-map-marker-alt"></i> <span>${escapeHtml(user.location)}</span></div>` : ''}
          ${user.relationship ? `<div class="detail-item"><i class="fas fa-heart"></i> <span>${escapeHtml(user.relationship)}</span></div>` : ''}
        </div>
        ` : ''}

        ${broadcastHtml}

        <div id="profile-posts" class="profile-posts">
          ${posts.length ? posts.map(p => renderPost(p)).join('') : '<div class="empty-state">No posts yet.</div>'}
        </div>

        ${isOwn && suggestions.length > 0 ? `
        <h4 style="margin:16px 4px 6px; font-size:0.95rem; color:var(--text-secondary);">Suggested People</h4>
        <div class="suggestions-row">
          ${suggestions.map(s => `
            <div class="suggestion-item" onclick="openProfile('${s._id}')">
              ${s.profilePic
                ? `<img src="${s.profilePic}" loading="lazy">`
                : `<div class="default-avatar" style="width:58px;height:58px;margin:0 auto;">${escapeHtml(s.name.charAt(0).toUpperCase())}</div>`}
              <span>${escapeHtml(s.username)}</span>
            </div>
          `).join('')}
        </div>
        ` : ''}
      </div>
    `;
    contentArea.innerHTML = profileHtml;
    attachPostListeners(contentArea);

    if (!isOwn) {
      document.querySelector('#profile-view .follow-btn')?.addEventListener('click', async (e) => {
        await toggleFollow(userId, e.currentTarget);
      });
      document.querySelector('#profile-view .add-contact-btn')?.addEventListener('click', () => {
        document.getElementById('contact-identifier').value = user.username;
        document.getElementById('add-contact-modal').classList.add('active');
      });
    }

    document.getElementById('followers-stat')?.addEventListener('click', () => showFollowList(userId, 'followers'));
    document.getElementById('following-stat')?.addEventListener('click', () => showFollowList(userId, 'following'));
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Optimistic Follow
async function toggleFollow(userId, btn) {
  if (pendingFollows.has(userId)) return;
  pendingFollows.add(userId);

  const wasFollowing = btn.textContent.trim() === 'Unfollow';
  const nextFollowing = !wasFollowing;
  btn.textContent = nextFollowing ? 'Unfollow' : 'Follow';

  const stat = document.querySelector('#followers-stat .stat-number');
  const prevStat = stat ? parseInt(stat.textContent, 10) : null;
  if (stat) stat.textContent = Math.max(0, prevStat + (nextFollowing ? 1 : -1));

  try {
    if (wasFollowing) {
      await apiRequest(`/api/follow/${userId}`, { method: 'DELETE' });
    } else {
      await apiRequest(`/api/follow/${userId}`, { method: 'POST' });
    }
    invalidateCache(['feed', 'users']);
  } catch (err) {
    btn.textContent = wasFollowing ? 'Unfollow' : 'Follow';
    if (stat && prevStat !== null) stat.textContent = prevStat;
    showToast(err.message, 'error');
  } finally {
    pendingFollows.delete(userId);
  }
}

async function showFollowList(userId, type) {
  try {
    const users = await apiRequest(`/api/users/${userId}/${type}`);
    const modal = document.getElementById(`${type}-modal`);
    const list = document.getElementById(`${type}-list`);
    list.innerHTML = users.length === 0
      ? `<div class="empty-state">No ${type} yet.</div>`
      : users.map(u => `
        <div class="user-item" data-user-id="${u._id}">
          ${u.profilePic
            ? `<img src="${u.profilePic}" loading="lazy">`
            : `<div class="default-avatar" style="width:46px;height:46px;">${escapeHtml(u.name.charAt(0).toUpperCase())}</div>`}
          <div class="user-info">
            <h4>
              ${escapeHtml(u.name)}
              ${u.verified ? '<span class="verified-badge">✓</span>' : ''}
              ${u.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
            </h4>
            <p>@${escapeHtml(u.username)} · SSN: ${escapeHtml(u.ssn)}</p>
          </div>
          <button type="button" class="btn-secondary view-profile">View</button>
        </div>
      `).join('');
    modal.classList.add('active');

    list.querySelectorAll('.view-profile').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const uid = e.target.closest('.user-item').dataset.userId;
        modal.classList.remove('active');
        openProfile(uid);
      });
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Edit profile modal
let editDpBase64 = '';

function openEditProfileModal() {
  const modal = document.getElementById('edit-profile-modal');
  editDpBase64 = '';
  document.getElementById('edit-name').value = currentUser.name || '';
  document.getElementById('edit-username').value = currentUser.username || '';
  document.getElementById('edit-bio').value = currentUser.bio || '';
  document.getElementById('edit-work').value = currentUser.work || '';
  document.getElementById('edit-education').value = currentUser.education || '';
  document.getElementById('edit-location').value = currentUser.location || '';
  document.getElementById('edit-relationship').value = currentUser.relationship || '';
  document.getElementById('edit-password').value = '';
  const pic = document.getElementById('edit-profile-pic');
  pic.src = currentUser.profilePic || 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="100%" height="100%" fill="#6366f1"/><text x="50%" y="55%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-size="38" font-family="Inter,sans-serif">${(currentUser.name || '?').charAt(0).toUpperCase()}</text></svg>`);
  modal.classList.add('active');
}

async function handleEditDp(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const compressed = await compressImageFile(file, 600, 0.82);
    editDpBase64 = compressed;
    document.getElementById('edit-profile-pic').src = compressed;
    unsavedChanges = true;
  } catch (err) {
    showToast(err.message, 'warning');
  }
}

async function saveProfile() {
  const updates = {};
  const name = document.getElementById('edit-name').value.trim();
  if (name && name !== currentUser.name) updates.name = name;
  const username = document.getElementById('edit-username').value.trim();
  if (username && username !== currentUser.username) updates.username = username;
  const bio = document.getElementById('edit-bio').value;
  if (bio !== (currentUser.bio || '')) updates.bio = bio;
  const work = document.getElementById('edit-work').value;
  if (work !== (currentUser.work || '')) updates.work = work;
  const education = document.getElementById('edit-education').value;
  if (education !== (currentUser.education || '')) updates.education = education;
  const location = document.getElementById('edit-location').value;
  if (location !== (currentUser.location || '')) updates.location = location;
  const relationship = document.getElementById('edit-relationship').value;
  if (relationship !== (currentUser.relationship || '')) updates.relationship = relationship;
  const password = document.getElementById('edit-password').value;
  if (password) updates.password = password;
  if (editDpBase64) updates.profilePic = editDpBase64;

  try {
    showLoading();
    const data = await apiRequest('/api/users/me', {
      method: 'PUT',
      body: JSON.stringify(updates)
    });
    currentUser = data;
    setCachedUser(data);
    document.getElementById('edit-profile-modal').classList.remove('active');
    unsavedChanges = false;
    invalidateCache();
    showToast('Profile updated!', 'success');
    loadView('profile', currentUser._id);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    hideLoading();
  }
}

async function deleteAccount() {
  const passwordEl = document.getElementById('delete-password');
  if (!passwordEl) return showToast('Password field not found', 'error');
  const password = passwordEl.value;
  if (!password) return showToast('Enter your password to confirm', 'warning');
  showPopup('This will permanently delete your account. Are you sure?', 'confirm', async (confirmed) => {
    if (confirmed) {
      try {
        showLoading();
        await apiRequest('/api/users/me', {
          method: 'DELETE',
          body: JSON.stringify({ password })
        });
        setToken(null);
        showToast('Account deleted', 'info');
        setTimeout(() => window.location.reload(), 1200);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        hideLoading();
      }
    }
  });
}

// ==================== Chats ====================
let currentChatTab = 'all';

async function renderChats() {
  contentArea.innerHTML = `
    <div class="view active" id="chats-view">
      <div id="chats-list-container">
        <div class="chats-header">
          <h3>Chats</h3>
          <button type="button" id="new-chat-btn" title="New Chat"><i class="fas fa-plus"></i></button>
        </div>
        <div class="chats-tabs">
          <button type="button" class="chat-tab ${currentChatTab === 'all' ? 'active' : ''}" data-tab="all">All</button>
          <button type="button" class="chat-tab ${currentChatTab === 'contacts' ? 'active' : ''}" data-tab="contacts">Contacts</button>
          <button type="button" class="chat-tab ${currentChatTab === 'groups' ? 'active' : ''}" data-tab="groups">Groups</button>
        </div>
        <div class="chats-list" id="chats-list">${renderSkeletonCards(3)}</div>
      </div>
      <div class="chat-window hidden" id="chat-window">
        <div class="chat-header">
          <button type="button" class="btn-icon" id="back-from-chat" aria-label="Back"><i class="fas fa-arrow-left"></i></button>
          <div id="chat-header-info"></div>
        </div>
        <div class="chat-messages" id="chat-messages"></div>
        <div class="chat-input-area">
          <input type="text" id="chat-input" placeholder="Type a message...">
          <button type="button" id="attach-chat-media" class="btn-icon" title="Attach image"><i class="fas fa-image"></i></button>
          <input type="file" id="chat-media" accept="image/*" hidden>
          <button type="button" id="send-chat" aria-label="Send message"><i class="fas fa-paper-plane"></i></button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('new-chat-btn').addEventListener('click', () => {
    document.getElementById('new-chat-modal').classList.add('active');
  });

  document.getElementById('back-from-chat').addEventListener('click', () => {
    document.getElementById('chat-window').classList.add('hidden');
    document.getElementById('chats-list-container').classList.remove('hidden');
    currentChatUser = null;
    currentGroup = null;
    activeChatId = null;
    activeGroupId = null;
    document.body.classList.remove('chat-fullscreen');
    loadView('chats', null, false);
  });

  document.querySelectorAll('.chat-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.chat-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentChatTab = tab.dataset.tab;
      loadChatListByTab();
    });
  });

  document.getElementById('attach-chat-media').addEventListener('click', () => {
    document.getElementById('chat-media').click();
  });
  document.getElementById('chat-media').addEventListener('change', handleChatMedia);

  await loadChatListByTab();
}

async function loadChatListByTab() {
  if (currentChatTab === 'all') await loadAllChats();
  else if (currentChatTab === 'contacts') await loadContactsList();
  else if (currentChatTab === 'groups') await loadGroupsList();
}

let chatMediaBase64 = null;
async function handleChatMedia(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    chatMediaBase64 = await compressImageFile(file, 1000, 0.8);
    showToast('Image attached — press Send to upload.', 'success');
  } catch (err) {
    showToast(err.message, 'warning');
  }
}

async function loadAllChats() {
  try {
    const [chats, groups] = await Promise.all([
      apiRequest('/api/chats'),
      apiRequest('/api/groups')
    ]);

    const all = [
      ...chats.map(c => ({ ...c, type: 'chat' })),
      ...groups.map(g => ({ ...g, type: 'group' }))
    ];
    all.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));

    const list = document.getElementById('chats-list');
    if (!list) return;
    if (!all.length) {
      list.innerHTML = '<div class="empty-state">No conversations yet. Search for a user or tap + to start!</div>';
      return;
    }

    list.innerHTML = all.map(item => {
      if (item.type === 'chat') {
        const preview = item.lastMessage?.content ? sanitizePreview(item.lastMessage.content) : (item.lastMessage?.media?.length ? '📷 Photo' : 'No messages yet');
        return `
          <div class="chat-item" data-chat-id="${item._id}" data-user-id="${item.otherUser?._id || ''}" data-type="chat">
            ${item.otherUser?.profilePic
              ? `<img src="${item.otherUser.profilePic}" loading="lazy">`
              : `<div class="default-avatar" style="width:48px;height:48px;">${escapeHtml(item.otherUser?.name?.charAt(0).toUpperCase() || '?')}</div>`}
            <div class="chat-info">
              <div class="chat-name">
                <span>${escapeHtml(item.otherUser?.name || 'Unknown')}</span>
                ${item.otherUser?.verified ? '<span class="verified-badge">✓</span>' : ''}
                ${item.otherUser?.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
              </div>
              <div class="chat-last">${preview}</div>
            </div>
            <div class="chat-time">${item.lastMessage ? formatTime(item.lastMessage.createdAt) : ''}</div>
            ${item.unreadCount ? `<span class="unread-badge">${item.unreadCount}</span>` : ''}
          </div>
        `;
      } else {
        const preview = item.lastMessage?.content ? sanitizePreview(item.lastMessage.content) : 'No messages yet';
        return `
          <div class="chat-item" data-group-id="${item._id}" data-type="group">
            ${item.dp
              ? `<img src="${item.dp}" loading="lazy">`
              : `<div class="default-avatar" style="width:48px;height:48px;">${escapeHtml(item.name.charAt(0).toUpperCase())}</div>`}
            <div class="chat-info">
              <div class="chat-name">${escapeHtml(item.name)}</div>
              <div class="chat-last">${preview}</div>
            </div>
            <div class="chat-time">${item.lastMessage ? formatTime(item.lastMessage.createdAt) : ''}</div>
          </div>
        `;
      }
    }).join('');
    attachChatItemListeners();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadGroupsList() {
  try {
    const groups = await apiRequest('/api/groups');
    const list = document.getElementById('chats-list');
    if (!list) return;
    if (!groups.length) {
      list.innerHTML = '<div class="empty-state">No groups yet. Tap + to create one!</div>';
      return;
    }
    list.innerHTML = groups.map(g => `
      <div class="chat-item" data-group-id="${g._id}" data-type="group">
        ${g.dp
          ? `<img src="${g.dp}" loading="lazy">`
          : `<div class="default-avatar" style="width:48px;height:48px;">${escapeHtml(g.name.charAt(0).toUpperCase())}</div>`}
        <div class="chat-info">
          <div class="chat-name">${escapeHtml(g.name)}</div>
          <div class="chat-last">${g.lastMessage?.content ? sanitizePreview(g.lastMessage.content) : 'No messages yet'}</div>
        </div>
        <div class="chat-time">${g.lastMessage ? formatTime(g.lastMessage.createdAt) : ''}</div>
      </div>
    `).join('');
    attachChatItemListeners();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadContactsList() {
  try {
    const contacts = await apiRequest('/api/contacts');
    const list = document.getElementById('chats-list');
    if (!list) return;
    if (!contacts.length) {
      list.innerHTML = '<div class="empty-state">No contacts saved yet.</div>';
      return;
    }
    list.innerHTML = contacts.map(c => `
      <div class="chat-item" data-user-id="${c.contact._id}" data-type="contact">
        ${c.contact.profilePic
          ? `<img src="${c.contact.profilePic}" loading="lazy">`
          : `<div class="default-avatar" style="width:48px;height:48px;">${escapeHtml(c.contact.name.charAt(0).toUpperCase())}</div>`}
        <div class="chat-info">
          <div class="chat-name">
            ${escapeHtml(c.nickname || c.contact.name)}
            ${c.contact.verified ? '<span class="verified-badge">✓</span>' : ''}
            ${c.contact.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
          </div>
          <div class="chat-last">@${escapeHtml(c.contact.username)}</div>
        </div>
        <button type="button" class="btn-secondary message-contact" data-user-id="${c.contact._id}">Message</button>
      </div>
    `).join('');
    list.querySelectorAll('.message-contact').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        navigateToChat(btn.dataset.userId);
      });
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function attachChatItemListeners() {
  document.querySelectorAll('.chat-item[data-chat-id]').forEach(item => {
    item.addEventListener('click', () => openChat(item.dataset.userId, item.dataset.chatId));
  });
  document.querySelectorAll('.chat-item[data-group-id]').forEach(item => {
    item.addEventListener('click', () => openGroup(item.dataset.groupId));
  });
}

async function openChat(otherUserId, chatId, addToHistory = true) {
  if (!otherUserId) return;
  currentChatUser = otherUserId;
  currentGroup = null;
  activeChatId = chatId;
  activeGroupId = null;

  document.getElementById('chats-list-container')?.classList.add('hidden');
  document.getElementById('chat-window')?.classList.remove('hidden');
  document.body.classList.add('chat-fullscreen');

  document.getElementById('chat-messages').innerHTML = renderSkeletonCards(2);

  if (!chatId) {
    const chats = await apiRequest('/api/chats').catch(() => []);
    const found = chats.find(c => c.otherUser?._id === otherUserId);
    activeChatId = found ? found._id : null;
  }

  const [msgs, otherUser] = await Promise.all([
    activeChatId ? apiRequest(`/api/chats/${activeChatId}/messages`).catch(() => []) : Promise.resolve([]),
    apiRequest(`/api/users/${otherUserId}`)
  ]);

  renderMessages(msgs, 'chat');

  const online = isOnline(otherUserId);
  document.getElementById('chat-header-info').innerHTML = `
    <div style="position:relative;display:inline-block;flex-shrink:0;">
      ${otherUser.profilePic
        ? `<img src="${otherUser.profilePic}" style="width:38px;height:38px;border-radius:50%;object-fit:cover;">`
        : `<div class="default-avatar" style="width:38px;height:38px;">${escapeHtml(otherUser.name.charAt(0).toUpperCase())}</div>`}
      <span data-online-id="${otherUserId}" style="display:${online ? 'block' : 'none'};position:absolute;bottom:0;right:0;width:10px;height:10px;background:#22c55e;border-radius:50%;border:2px solid var(--bg-primary);"></span>
    </div>
    <div style="min-width:0;">
      <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
        ${escapeHtml(otherUser.name)}
        ${otherUser.verified ? '<span class="verified-badge">✓</span>' : ''}
        ${otherUser.ownerBadge ? '<span class="owner-badge">👑</span>' : ''}
      </strong>
      <div style="font-size:11px;color:${online ? '#22c55e' : 'var(--text-secondary)'};">${online ? 'Online' : 'Offline'}</div>
    </div>
  `;
  document.getElementById('send-chat').onclick = sendPrivateMessage;
  document.getElementById('chat-input').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendPrivateMessage();
    }
  };

  if (addToHistory) pushHistory('chat', otherUserId, activeChatId);
}

async function openGroup(groupId, addToHistory = true) {
  if (!groupId) return;
  currentGroup = groupId;
  currentChatUser = null;
  activeGroupId = groupId;
  activeChatId = null;

  document.getElementById('chats-list-container')?.classList.add('hidden');
  document.getElementById('chat-window')?.classList.remove('hidden');
  document.body.classList.add('chat-fullscreen');
  document.getElementById('chat-messages').innerHTML = renderSkeletonCards(2);

  socket.emit('join group', groupId);

  const [msgs, group] = await Promise.all([
    apiRequest(`/api/groups/${groupId}/messages`),
    apiRequest(`/api/groups/${groupId}`)
  ]);
  renderMessages(msgs, 'group');

  const isAdmin = (group.admins || []).some(a => (a._id || a) === currentUser._id);
  document.getElementById('chat-header-info').innerHTML = `
    ${group.dp
      ? `<img src="${group.dp}" style="width:38px;height:38px;border-radius:50%;object-fit:cover;">`
      : `<div class="default-avatar" style="width:38px;height:38px;">${escapeHtml(group.name.charAt(0).toUpperCase())}</div>`}
    <div>
      <strong id="group-name-header" style="cursor:pointer;">${escapeHtml(group.name)}</strong>
      ${isAdmin ? '<span style="font-size:0.75rem; color:var(--text-secondary);"> (Admin)</span>' : ''}
    </div>
  `;
  document.getElementById('group-name-header').onclick = () => loadView('group-info', groupId);
  document.getElementById('send-chat').onclick = sendGroupMessage;
  document.getElementById('chat-input').onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendGroupMessage();
    }
  };

  if (addToHistory) pushHistory('group', groupId, null, groupId);
}

function renderMessages(messages, type) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  if (!messages.length) {
    container.innerHTML = '<div class="empty-state">Say hello to start the conversation!</div>';
    return;
  }
  let lastDate = '';
  container.innerHTML = messages.map(m => {
    const isOwn = m.sender._id === currentUser._id;
    const dateHeader = formatDateHeader(m.createdAt);
    let headerHtml = '';
    if (dateHeader !== lastDate) {
      headerHtml = `<div class="date-separator" style="text-align:center;color:var(--text-secondary);font-size:0.78rem;margin:10px 0;">${dateHeader}</div>`;
      lastDate = dateHeader;
    }
    const timeStr = formatExactTime(m.createdAt);
    const groupedReactions = {};
    (m.reactions || []).forEach(r => { groupedReactions[r.emoji] = (groupedReactions[r.emoji] || 0) + 1; });
    const reactionsHtml = Object.entries(groupedReactions).map(([e, c]) => `<span class="reaction-pill">${e} ${c}</span>`).join('');

    return headerHtml + `
      <div class="message ${isOwn ? 'own' : ''}" data-message-id="${m._id}">
        ${!isOwn && type === 'group' ? `<div style="font-size:0.78rem; font-weight:600; margin-bottom:3px;">${escapeHtml(m.sender.name)}</div>` : ''}
        <div>${sanitizePreview(m.content)}</div>
        ${m.media && m.media.length ? `<img src="${m.media[0].url}" loading="lazy" style="max-width:180px;border-radius:12px;display:block;margin-top:6px;">` : ''}
        <div class="msg-reactions">${reactionsHtml}</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
          <span class="message-time">${timeStr}</span>
          ${isOwn ? `<span class="message-status">${m.readBy?.length > 1 ? '✓✓' : '✓'}</span>` : ''}
          <button type="button" onclick="showReactionPicker('${m._id}')" style="background:none;border:none;cursor:pointer;font-size:13px;opacity:0.65;padding:0 2px;">😊</button>
          ${isOwn ? `<button type="button" onclick="deleteMessage('${m._id}')" style="background:none;border:none;cursor:pointer;color:rgba(255,255,255,0.7);padding:0 2px;" title="Delete"><i class="fas fa-trash" style="font-size:11px;"></i></button>` : ''}
        </div>
      </div>
    `;
  }).join('');
  container.scrollTop = container.scrollHeight;
}

async function deleteMessage(messageId) {
  showPopup('Delete this message?', 'confirm', async (confirmed) => {
    if (confirmed) {
      try {
        await apiRequest(`/api/messages/${messageId}`, { method: 'DELETE' });
        document.querySelector(`.message[data-message-id="${messageId}"]`)?.remove();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });
}

function handleMessageDeleted(data) {
  document.querySelector(`.message[data-message-id="${data.messageId}"]`)?.remove();
}

function handleMessageRead(data) {
  const msgEl = document.querySelector(`.message[data-message-id="${data.messageId}"] .message-status`);
  if (msgEl) msgEl.textContent = '✓✓';
}

async function sendPrivateMessage() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  const media = chatMediaBase64 ? [{ url: chatMediaBase64, type: 'image' }] : [];
  if (!text && media.length === 0) return;

  socket.emit('private message', { to: currentChatUser, content: text, media });

  input.value = '';
  chatMediaBase64 = null;

  const container = document.getElementById('chat-messages');
  container.querySelector('.empty-state')?.remove();
  container.insertAdjacentHTML('beforeend', `
    <div class="message own">
      <div>${escapeHtml(text)}</div>
      ${media.length ? `<img src="${media[0].url}" style="max-width:180px;border-radius:12px;display:block;margin-top:6px;">` : ''}
      <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
        <span class="message-time">${formatExactTime(new Date())}</span>
        <span class="message-status">✓</span>
      </div>
    </div>
  `);
  container.scrollTop = container.scrollHeight;
}

async function sendGroupMessage() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  const media = chatMediaBase64 ? [{ url: chatMediaBase64, type: 'image' }] : [];
  if (!text && media.length === 0) return;

  socket.emit('group message', { groupId: currentGroup, content: text, media });

  input.value = '';
  chatMediaBase64 = null;

  const container = document.getElementById('chat-messages');
  container.querySelector('.empty-state')?.remove();
  container.insertAdjacentHTML('beforeend', `
    <div class="message own">
      <div>${escapeHtml(text)}</div>
      ${media.length ? `<img src="${media[0].url}" style="max-width:180px;border-radius:12px;display:block;margin-top:6px;">` : ''}
      <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
        <span class="message-time">${formatExactTime(new Date())}</span>
        <span class="message-status">✓</span>
      </div>
    </div>
  `);
  container.scrollTop = container.scrollHeight;
}

function handleIncomingPrivateMessage(data) {
  if (currentChatUser && data.from === currentChatUser) {
    const container = document.getElementById('chat-messages');
    container.querySelector('.empty-state')?.remove();
    container.insertAdjacentHTML('beforeend', `
      <div class="message" data-message-id="${data._id || ''}">
        <div>${sanitizePreview(data.content)}</div>
        ${data.media && data.media.length ? `<img src="${data.media[0].url}" style="max-width:180px;border-radius:12px;display:block;margin-top:6px;">` : ''}
        <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
          <span class="message-time">${formatExactTime(data.createdAt)}</span>
        </div>
      </div>
    `);
    container.scrollTop = container.scrollHeight;
  } else if (document.getElementById('chats-view')?.classList.contains('active') && currentChatTab === 'all') {
    loadAllChats();
  }
}

function handleIncomingGroupMessage(data) {
  if (currentGroup && data.groupId === currentGroup) {
    const container = document.getElementById('chat-messages');
    container.querySelector('.empty-state')?.remove();
    container.insertAdjacentHTML('beforeend', `
      <div class="message" data-message-id="${data._id || ''}">
        <div style="font-size:0.78rem; font-weight:600; margin-bottom:3px;">${escapeHtml(data.fromName)}</div>
        <div>${sanitizePreview(data.content)}</div>
        ${data.media && data.media.length ? `<img src="${data.media[0].url}" style="max-width:180px;border-radius:12px;display:block;margin-top:6px;">` : ''}
        <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
          <span class="message-time">${formatExactTime(data.createdAt)}</span>
        </div>
      </div>
    `);
    container.scrollTop = container.scrollHeight;
  } else if (document.getElementById('chats-view')?.classList.contains('active') && (currentChatTab === 'all' || currentChatTab === 'groups')) {
    if (currentChatTab === 'all') loadAllChats();
    else loadGroupsList();
  }
}

// Group info full page
async function renderGroupInfo(groupId) {
  try {
    const group = await apiRequest(`/api/groups/${groupId}`);
    const adminIds = (group.admins || []).map(a => (a._id || a).toString());
    const isAdmin = adminIds.includes(currentUser._id.toString());
    const isOwner = group.owner._id === currentUser._id;

    let membersHtml = '<h4 style="margin-bottom:10px;">Members</h4>';
    group.members.forEach(member => {
      const memberIsAdmin = adminIds.includes(member._id.toString());
      membersHtml += `
        <div class="user-item" onclick="openProfile('${member._id}')">
          ${member.profilePic ? `<img src="${member.profilePic}" loading="lazy">` : `<div class="default-avatar" style="width:42px;height:42px;">${escapeHtml(member.name.charAt(0).toUpperCase())}</div>`}
          <div class="user-info">
            <h4>${escapeHtml(member.name)} ${memberIsAdmin ? '(Admin)' : ''}</h4>
            <p>@${escapeHtml(member.username)}</p>
          </div>
        </div>
      `;
    });

    window._activeGroupInfoObj = group;
    contentArea.innerHTML = `
      <div class="view active" id="group-info-view">
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
          <button type="button" class="btn-icon" onclick="loadView('chats')"><i class="fas fa-arrow-left"></i></button>
          <h3>Group Info</h3>
        </div>
        <div class="glass-card" style="padding:20px; display:flex; align-items:center; gap:15px;">
          ${group.dp ? `<img src="${group.dp}" style="width:60px;height:60px;border-radius:50%;object-fit:cover;">` : `<div class="default-avatar" style="width:60px;height:60px;">${escapeHtml(group.name.charAt(0).toUpperCase())}</div>`}
          <div>
            <h2>${escapeHtml(group.name)}</h2>
            <p style="color:var(--text-secondary); font-size:0.88rem;">Owner: ${escapeHtml(group.owner.name)}</p>
            <p style="color:var(--text-secondary); font-size:0.85rem;">${group.members.length} members</p>
          </div>
        </div>
        <div class="glass-card" style="margin-top:16px; padding:15px;">
          ${membersHtml}
        </div>
        ${isAdmin ? `
          <div style="margin-top:16px; display:flex; gap:10px;">
            <button type="button" class="btn-primary" style="width:100%;" onclick="openGroupSettings(window._activeGroupInfoObj)">Edit Group</button>
          </div>
        ` : ''}
        ${isOwner ? `
          <button type="button" class="btn-danger" style="margin-top:10px;" onclick="deleteGroup('${group._id}')">Delete Group</button>
        ` : ''}
      </div>
    `;
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteGroup(groupId) {
  showPopup('Delete this group permanently?', 'confirm', async (confirmed) => {
    if (confirmed) {
      try {
        await apiRequest(`/api/groups/${groupId}`, { method: 'DELETE' });
        showToast('Group deleted', 'info');
        loadView('chats');
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });
}

// Group settings modal
let currentGroupObj = null;
let groupDpBase64 = '';

async function openGroupSettings(group) {
  currentGroupObj = group;
  const modal = document.getElementById('group-settings-modal');
  const details = document.getElementById('group-details');
  const membersList = document.getElementById('group-members-list');
  const adminIds = (group.admins || []).map(a => (a._id || a).toString());
  const isAdmin = adminIds.includes(currentUser._id.toString());
  const isOwner = group.owner._id === currentUser._id;

  details.innerHTML = `
    <p><strong>Group:</strong> ${escapeHtml(group.name)}</p>
    <p><strong>Owner:</strong> ${escapeHtml(group.owner.name)}</p>
  `;

  document.getElementById('group-name-edit').value = group.name;
  document.getElementById('group-dp-preview').innerHTML = group.dp ? `<img src="${group.dp}" width="50">` : '';

  membersList.innerHTML = '<h4 style="margin-bottom:8px;">Members</h4>';
  group.members.forEach(member => {
    const memberIsAdmin = adminIds.includes(member._id.toString());
    membersList.innerHTML += `
      <div class="user-item">
        ${member.profilePic ? `<img src="${member.profilePic}" style="width:34px;height:34px;">` : `<div class="default-avatar" style="width:34px;height:34px;">${escapeHtml(member.name.charAt(0).toUpperCase())}</div>`}
        <span style="flex:1;">${escapeHtml(member.name)} ${memberIsAdmin ? '(Admin)' : ''}</span>
        ${isAdmin && member._id !== currentUser._id ? `
          <button type="button" class="btn-secondary promote-admin" style="padding:5px 10px;font-size:0.75rem;" data-user-id="${member._id}">Admin</button>
          <button type="button" class="btn-danger remove-member" style="width:auto;padding:5px 10px;font-size:0.75rem;" data-user-id="${member._id}">Remove</button>
        ` : ''}
        ${isOwner && memberIsAdmin && member._id !== currentUser._id ? `
          <button type="button" class="btn-secondary demote-admin" style="padding:5px 10px;font-size:0.75rem;" data-user-id="${member._id}">Demote</button>
        ` : ''}
      </div>
    `;
  });

  if (isOwner) {
    membersList.innerHTML += `<button type="button" class="btn-danger" id="delete-group" style="margin-top:10px;">Delete Group</button>`;
  }

  modal.classList.add('active');

  document.querySelectorAll('.promote-admin').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await apiRequest(`/api/groups/${group._id}/admins`, {
          method: 'POST',
          body: JSON.stringify({ userId: btn.dataset.userId })
        });
        showToast('User promoted to admin', 'success');
        modal.classList.remove('active');
        openGroup(group._id, false);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('.demote-admin').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await apiRequest(`/api/groups/${group._id}/admins/${btn.dataset.userId}`, { method: 'DELETE' });
        showToast('Admin demoted', 'info');
        modal.classList.remove('active');
        openGroup(group._id, false);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.querySelectorAll('.remove-member').forEach(btn => {
    btn.addEventListener('click', async () => {
      const reason = prompt('Enter reason for removal (optional):');
      if (reason === null) return;
      try {
        await apiRequest(`/api/groups/${group._id}/members/${btn.dataset.userId}`, {
          method: 'DELETE',
          body: JSON.stringify({ reason })
        });
        showToast('Member removed', 'info');
        modal.classList.remove('active');
        openGroup(group._id, false);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  document.getElementById('delete-group')?.addEventListener('click', () => {
    modal.classList.remove('active');
    deleteGroup(group._id);
  });
}

async function updateGroup() {
  const name = document.getElementById('group-name-edit').value.trim();
  const dp = groupDpBase64;
  if (!name && !dp) return showToast('No changes to save', 'warning');
  try {
    const updates = {};
    if (name && name !== currentGroupObj.name) updates.name = name;
    if (dp) updates.dp = dp;
    await apiRequest(`/api/groups/${currentGroupObj._id}`, {
      method: 'PUT',
      body: JSON.stringify(updates)
    });
    showToast('Group updated!', 'success');
    document.getElementById('group-settings-modal').classList.remove('active');
    openGroup(currentGroupObj._id, false);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

document.getElementById('group-dp')?.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const compressed = await compressImageFile(file, 600, 0.8);
    groupDpBase64 = compressed;
    document.getElementById('group-dp-preview').innerHTML = `<img src="${compressed}" width="50">`;
  } catch (err) {
    showToast(err.message, 'warning');
  }
});

async function generateInviteLink() {
  if (!currentGroupObj) return;
  try {
    const data = await apiRequest(`/api/groups/${currentGroupObj._id}/invite`, { method: 'POST' });
    document.getElementById('invite-link').value = data.inviteLink;
    document.getElementById('invite-link-container').classList.remove('hidden');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function copyInviteLink() {
  const link = document.getElementById('invite-link');
  link.select();
  navigator.clipboard.writeText(link.value);
  showToast('Invite link copied!', 'success');
}

// Member search for group creation
async function searchMembers() {
  const query = document.getElementById('member-search').value.trim();
  if (query.length < 2) {
    document.getElementById('member-search-results').innerHTML = '';
    return;
  }
  try {
    const users = await apiRequest(`/api/users/search?q=${encodeURIComponent(query)}`);
    const resultsDiv = document.getElementById('member-search-results');
    resultsDiv.innerHTML = users.map(u => `
      <div class="member-result-item" data-user-id="${u._id}" data-name="${escapeHtml(u.name)}" style="display:flex; align-items:center; gap:10px; padding:6px; cursor:pointer; border-radius:10px;">
        ${u.profilePic ? `<img src="${u.profilePic}" width="30" height="30" style="border-radius:50%;object-fit:cover;">` : `<div class="default-avatar" style="width:30px;height:30px;">${escapeHtml(u.name.charAt(0).toUpperCase())}</div>`}
        <span>${escapeHtml(u.name)} (@${escapeHtml(u.username)})</span>
      </div>
    `).join('');
    document.querySelectorAll('.member-result-item').forEach(item => {
      item.addEventListener('click', () => {
        const userId = item.dataset.userId;
        const name = item.dataset.name;
        if (!window.selectedMembers) window.selectedMembers = [];
        if (!window.selectedMemberNames) window.selectedMemberNames = {};
        if (!window.selectedMembers.includes(userId)) {
          window.selectedMembers.push(userId);
          window.selectedMemberNames[userId] = name;
          updateSelectedMembers();
        }
        document.getElementById('member-search').value = '';
        document.getElementById('member-search-results').innerHTML = '';
      });
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function updateSelectedMembers() {
  const container = document.getElementById('selected-members');
  if (!container) return;
  container.innerHTML = (window.selectedMembers || []).map(id => {
    const label = (window.selectedMemberNames && window.selectedMemberNames[id]) || id.substring(0, 6);
    return `<span class="selected-member-tag" data-user-id="${id}">
      ${escapeHtml(label)} <i class="fas fa-times" onclick="removeSelectedMember('${id}')"></i>
    </span>`;
  }).join('');
}

window.removeSelectedMember = (userId) => {
  window.selectedMembers = (window.selectedMembers || []).filter(id => id !== userId);
  updateSelectedMembers();
};

// ==================== Navigation Helpers ====================
async function navigateToChat(userId) {
  await loadView('chats');
  setTimeout(() => openChat(userId, null), 120);
}

function openProfile(userId) {
  loadView('profile', userId);
}

window.openProfile = openProfile;
window.navigateToChat = navigateToChat;
window.deleteMessage = deleteMessage;
window.deleteGroup = deleteGroup;
window.openEditProfileModal = openEditProfileModal;
window.openGroupSettings = openGroupSettings;

// ===== Reaction Picker =====
window.showReactionPicker = (messageId) => {
  document.getElementById('reaction-picker')?.remove();
  const emojis = ['❤️', '😂', '👍', '😮', '😢', '🔥'];
  const picker = document.createElement('div');
  picker.id = 'reaction-picker';
  picker.style.cssText = 'position:fixed;bottom:84px;left:50%;transform:translateX(-50%);background:var(--bg-secondary);border:1px solid var(--border);border-radius:30px;padding:10px 16px;display:flex;gap:14px;z-index:11000;box-shadow:0 6px 24px rgba(0,0,0,0.5);';
  picker.innerHTML = emojis.map(e => `<span style="font-size:24px;cursor:pointer;" onclick="sendReaction('${messageId}','${e}')">${e}</span>`).join('');
  document.body.appendChild(picker);
  setTimeout(() => picker.remove(), 4000);
};

window.sendReaction = async (messageId, emoji) => {
  document.getElementById('reaction-picker')?.remove();
  try {
    await apiRequest(`/api/messages/${messageId}/react`, { method: 'POST', body: JSON.stringify({ emoji }) });
  } catch (e) {
    showToast(e.message, 'error');
  }
};

// ===== Profile Views =====
window.showProfileViews = async () => {
  try {
    const views = await apiRequest('/api/users/me/profile-views');
    const modal = document.getElementById('profile-views-modal');
    const list = document.getElementById('profile-views-list');
    if (!modal) return;
    list.innerHTML = views.length === 0
      ? '<div class="empty-state">No profile views yet.</div>'
      : views.map(v => `
          <div class="user-item" onclick="openProfile('${v.viewer._id}'); document.getElementById('profile-views-modal').classList.remove('active');">
            ${v.viewer.profilePic ? `<img src="${v.viewer.profilePic}" style="width:45px;height:45px;border-radius:50%;object-fit:cover;">` : `<div class="default-avatar" style="width:45px;height:45px;">${escapeHtml(v.viewer.name.charAt(0).toUpperCase())}</div>`}
            <div class="user-info">
              <h4>${escapeHtml(v.viewer.name)} ${v.viewer.verified ? '<span class="verified-badge">✓</span>' : ''}</h4>
              <p>@${escapeHtml(v.viewer.username)} · ${formatTime(v.viewedAt)}</p>
            </div>
          </div>`).join('');
    modal.classList.add('active');
  } catch (e) {
    showToast(e.message, 'error');
  }
};

// ===== Bookmarks =====
window.loadBookmarks = async () => {
  try {
    const posts = await apiRequest('/api/posts/bookmarks');
    const modal = document.getElementById('bookmarks-modal');
    const list = document.getElementById('bookmarks-list');
    if (!modal) return;
    list.innerHTML = posts.length === 0
      ? '<div class="empty-state">No saved posts yet.</div>'
      : posts.map(post => renderPost(post)).join('');
    modal.classList.add('active');
    attachPostListeners(list);
  } catch (e) {
    showToast(e.message, 'error');
  }
};
