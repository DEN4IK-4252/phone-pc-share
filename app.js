'use strict';

(() => {
  const GOOGLE_CLIENT_ID =
    '129980998284-68et4o3mu3pfvr1a0knslbshslkptnkc.apps.googleusercontent.com';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const API_BASE = 'https://www.googleapis.com';
  const TARGET_FOLDER = 'To_PC';

  const DB_NAME = 'to-pc-inbox';
  const DB_VERSION = 1;
  const STORE_NAME = 'pending-files';
  const UPLOAD_LOCK = 'to-pc-upload-queue';

  const TOKEN_STORAGE_KEY = 'toPcGoogleTokenV1';
  const TOKEN_SAFETY_MS = 60 * 1000;
  const MAX_RECENT_COMPLETED = 5;
  const NOTICE_DURATION_MS = 7000;

  const FILE_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M7 3.5h6.5L18 8v12.5H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M13.5 3.5V8H18M8.5 12h6M8.5 15.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHECK_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12.5l4.3 4.3L19 7.2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ERROR_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 8v5.5M12 16.7v.1M10.3 4.3L3.1 17a2 2 0 0 0 1.7 3h14.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const REMOVE_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  const ui = {
    installBtn: document.getElementById('installBtn'),
    authDot: document.getElementById('authDot'),
    authTitle: document.getElementById('authTitle'),
    authSubtitle: document.getElementById('authSubtitle'),
    signInBtn: document.getElementById('signInBtn'),
    signInLabel: document.getElementById('signInLabel'),
    signOutBtn: document.getElementById('signOutBtn'),
    pickFiles: document.getElementById('pickFiles'),
    fileInput: document.getElementById('fileInput'),
    notice: document.getElementById('notice'),
    statusDot: document.getElementById('statusDot'),
    statusTitle: document.getElementById('statusTitle'),
    statusDetail: document.getElementById('statusDetail'),
    queueCount: document.getElementById('queueCount'),
    queueList: document.getElementById('queueList'),
    progressTrack: document.getElementById('progressTrack'),
    progressFill: document.getElementById('progressFill'),
    retryBtn: document.getElementById('retryBtn'),
  };

  let accessToken = null;
  let tokenExpiresAt = 0;
  let tokenExpiryTimer = null;
  let tokenClient = null;
  let authBusy = false;
  let signInLoading = true;
  let gisPollTimer = null;

  let pendingFiles = [];
  const itemStates = new Map();
  let recentCompleted = [];

  let processing = false;
  let nextRun = { pending: false, retryFailed: false, resetAuth: false };
  let renderQueued = false;
  let noticeTimer = null;
  let deferredInstallPrompt = null;

  class DriveError extends Error {
    constructor(message, options = {}) {
      super(message);
      this.name = 'DriveError';
      this.status = options.status || 0;
      this.code = options.code || '';
      this.authFailure = Boolean(options.authFailure);
      this.transient = Boolean(options.transient);
    }
  }

  // -----------------------------------------------------------------------
  // Вспомогательные функции
  // -----------------------------------------------------------------------

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function formatSize(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024) {
      return `${value} Б`;
    }
    const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
    let size = value;
    let unitIndex = -1;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }
    const text =
      size >= 10
        ? String(Math.round(size))
        : size.toFixed(1).replace('.', ',');
    return `${text} ${units[unitIndex]}`;
  }

  function pluralFiles(count) {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) {
      return 'файл';
    }
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
      return 'файла';
    }
    return 'файлов';
  }

  function setNotice(message, tone = 'info') {
    ui.notice.textContent = message;
    ui.notice.dataset.tone = tone;
    ui.notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      ui.notice.hidden = true;
    }, NOTICE_DURATION_MS);
  }

  // -----------------------------------------------------------------------
  // IndexedDB: общая очередь для Service Worker и страницы
  // -----------------------------------------------------------------------

  function openInboxDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB недоступен'));
        return;
      }

      const request = window.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => {
        reject(request.error || new Error('Не удалось открыть локальное хранилище'));
      };
      request.onblocked = () => {
        reject(new Error('Локальное хранилище занято другим окном'));
      };
    });
  }

  async function getAllPending() {
    const db = await openInboxDb();
    try {
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const request = tx.objectStore(STORE_NAME).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
      return records.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    } finally {
      db.close();
    }
  }

  async function putPendingMany(records) {
    const db = await openInboxDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const record of records) {
          store.put(record);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () =>
          reject(tx.error || new Error('Не удалось сохранить файлы'));
      });
    } finally {
      db.close();
    }
  }

  async function deletePending(id) {
    const db = await openInboxDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () =>
          reject(tx.error || new Error('Не удалось удалить файл из очереди'));
      });
    } finally {
      db.close();
    }
  }

  async function refreshInbox() {
    const records = await getAllPending();
    pendingFiles = records;
    const ids = new Set(records.map((record) => record.id));
    for (const id of Array.from(itemStates.keys())) {
      if (!ids.has(id)) {
        itemStates.delete(id);
      }
    }
    renderApp();
  }

  // -----------------------------------------------------------------------
  // Авторизация Google Identity Services
  // -----------------------------------------------------------------------

  function tokenIsValid() {
    return Boolean(accessToken) && Date.now() < tokenExpiresAt;
  }

  function forgetToken() {
    accessToken = null;
    tokenExpiresAt = 0;
    clearTimeout(tokenExpiryTimer);
    tokenExpiryTimer = null;
    try {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch (error) {
      console.warn('Не удалось очистить сохранённый токен:', error);
    }
  }

  function loadStoredToken() {
    try {
      const raw = window.localStorage.getItem(TOKEN_STORAGE_KEY);
      if (!raw) {
        return;
      }
      const saved = JSON.parse(raw);
      if (
        saved &&
        typeof saved.accessToken === 'string' &&
        Number(saved.expiresAt) > Date.now() + 1000
      ) {
        accessToken = saved.accessToken;
        tokenExpiresAt = Number(saved.expiresAt);
        scheduleTokenExpiryTimer();
      } else {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch (error) {
      console.warn('Не удалось прочитать сохранённый токен:', error);
      try {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      } catch (removeError) {
        console.warn('Не удалось очистить сохранённый токен:', removeError);
      }
    }
  }

  function scheduleTokenExpiryTimer() {
    clearTimeout(tokenExpiryTimer);
    tokenExpiryTimer = null;
    if (!accessToken) {
      return;
    }
    const delay = Math.max(0, tokenExpiresAt - Date.now());
    tokenExpiryTimer = setTimeout(() => {
      if (!accessToken) {
        return;
      }
      if (tokenIsValid()) {
        scheduleTokenExpiryTimer();
        return;
      }
      forgetToken();
      authBusy = false;
      updateAuthUi();
      renderApp();
      setNotice(
        'Сессия Google истекла. Войдите снова — файлы останутся в очереди.',
        'info'
      );
    }, Math.min(delay, 2147483647));
  }

  function checkTokenFreshness() {
    if (accessToken && !tokenIsValid()) {
      forgetToken();
      authBusy = false;
      updateAuthUi();
      renderApp();
      setNotice(
        'Сессия Google истекла. Войдите снова — файлы останутся в очереди.',
        'info'
      );
    }
  }

  function syncSignInButton() {
    if (!ui.signInBtn) {
      return;
    }
    const signedIn = tokenIsValid();
    ui.signInBtn.hidden = signedIn;
    const busy = authBusy || (signInLoading && !tokenClient);
    ui.signInBtn.disabled = busy;
    ui.signInBtn.setAttribute('aria-busy', busy ? 'true' : 'false');

    if (authBusy) {
      ui.signInLabel.textContent = 'Вход…';
    } else if (!signedIn && signInLoading && !tokenClient) {
      ui.signInLabel.textContent = 'Подготовка входа…';
    } else if (!signedIn) {
      ui.signInLabel.textContent = 'Войти через Google';
    }
  }

  function updateAuthUi() {
    const signedIn = tokenIsValid();
    ui.authDot.dataset.state = signedIn ? 'ok' : 'idle';
    ui.authTitle.textContent = signedIn
      ? 'Google Диск подключён'
      : 'Google Диск';
    ui.authSubtitle.textContent = signedIn
      ? 'Файлы отправляются в папку To_PC'
      : 'Войдите, чтобы отправлять файлы';
    ui.signOutBtn.hidden = !signedIn;
    ui.signOutBtn.disabled = processing;
    syncSignInButton();
  }

  function initGoogleSignIn() {
    if (tokenClient) {
      signInLoading = false;
      syncSignInButton();
      return true;
    }

    const oauth2 =
      window.google && window.google.accounts && window.google.accounts.oauth2;
    if (!oauth2 || typeof oauth2.initTokenClient !== 'function') {
      return false;
    }

    try {
      tokenClient = oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: DRIVE_SCOPE,
        callback: handleTokenResponse,
        error_callback: handleTokenError,
      });
    } catch (error) {
      console.error('Не удалось инициализировать Google Identity Services:', error);
      tokenClient = null;
      return false;
    }

    signInLoading = false;
    if (gisPollTimer) {
      clearInterval(gisPollTimer);
      gisPollTimer = null;
    }
    syncSignInButton();
    return true;
  }

  function bootGoogleSignIn() {
    if (initGoogleSignIn()) {
      return;
    }

    signInLoading = true;
    syncSignInButton();
    let attempts = 0;
    clearInterval(gisPollTimer);
    gisPollTimer = setInterval(() => {
      if (initGoogleSignIn()) {
        return;
      }
      attempts += 1;
      if (attempts >= 24) {
        clearInterval(gisPollTimer);
        gisPollTimer = null;
        signInLoading = false;
        syncSignInButton();
      }
    }, 500);
  }

  window.onGoogleLibraryLoad = () => {
    initGoogleSignIn();
  };

  function handleSignInClick() {
    if (authBusy) {
      return;
    }

    if (!tokenClient && !initGoogleSignIn()) {
      setNotice(
        'Сервис входа ещё не загрузился. Проверьте подключение к интернету и попробуйте снова.',
        'error'
      );
      bootGoogleSignIn();
      return;
    }

    if (!navigator.onLine) {
      setNotice('Для входа в Google нужен интернет.', 'error');
      return;
    }

    authBusy = true;
    syncSignInButton();
    try {
      tokenClient.requestAccessToken({ prompt: '' });
    } catch (error) {
      console.error('Не удалось открыть окно входа Google:', error);
      authBusy = false;
      syncSignInButton();
      setNotice('Не удалось открыть окно входа. Попробуйте ещё раз.', 'error');
    }
  }

  function handleTokenError(error) {
    authBusy = false;
    syncSignInButton();

    const raw = String(
      (error && (error.type || error.message)) || error || 'unknown'
    );
    console.warn('Google Sign-In:', raw);

    let message = 'Не удалось войти через Google. Попробуйте ещё раз.';
    if (raw.includes('access_denied')) {
      message =
        'Доступ не предоставлен. Без разрешения Google Диска файлы не отправить.';
    } else if (raw.includes('popup_closed')) {
      message = 'Окно входа закрыто. Нажмите «Войти через Google» ещё раз.';
    } else if (raw.includes('popup_failed_to_open')) {
      message =
        'Не удалось открыть окно входа. Разрешите всплывающие окна и попробуйте снова.';
    } else if (
      raw.includes('interaction_required') ||
      raw.includes('login_required')
    ) {
      message = 'Нужно войти в аккаунт Google. Нажмите кнопку входа ещё раз.';
    }
    setNotice(message, 'error');
  }

  function handleTokenResponse(response) {
    if (!response || response.error) {
      handleTokenError({
        type: response && response.error,
        message: response && response.error_description,
      });
      return;
    }

    const grantedScopes = String(response.scope || '')
      .split(/\s+/)
      .filter(Boolean);
    if (!grantedScopes.includes(DRIVE_SCOPE) || !response.access_token) {
      authBusy = false;
      syncSignInButton();
      setNotice(
        'Google не выдал доступ к файлам Диска. Войдите снова и разрешите доступ.',
        'error'
      );
      return;
    }

    authBusy = false;
    const expiresInSeconds = Number(response.expires_in) || 3600;
    tokenExpiresAt =
      Date.now() + Math.max(5000, expiresInSeconds * 1000 - TOKEN_SAFETY_MS);
    accessToken = response.access_token;

    try {
      window.localStorage.setItem(
        TOKEN_STORAGE_KEY,
        JSON.stringify({
          accessToken: accessToken,
          expiresAt: tokenExpiresAt,
        })
      );
    } catch (error) {
      console.warn('Не удалось сохранить токен Google:', error);
    }

    scheduleTokenExpiryTimer();
    updateAuthUi();
    renderApp();

    if (pendingFiles.length) {
      setNotice('Вход выполнен. Отправляю файлы в To_PC…', 'success');
    }

    if (navigator.onLine) {
      requestProcessing({ resetAuth: true });
    }
  }

  function handleSignOut() {
    if (processing) {
      return;
    }
    forgetToken();
    authBusy = false;
    updateAuthUi();
    renderApp();
    setNotice(
      'Вы вышли из аккаунта. Файлы в очереди останутся на этом устройстве.',
      'info'
    );
  }

  // -----------------------------------------------------------------------
  // Google Drive API
  // -----------------------------------------------------------------------

  function networkError() {
    return new DriveError(
      'Нет соединения с Google Диском. Файл останется в очереди.',
      { status: 0, code: 'network', transient: true }
    );
  }

  function parseJsonSafe(text) {
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      return null;
    }
  }

  async function readErrorPayload(response) {
    try {
      return parseJsonSafe(await response.text());
    } catch (error) {
      return null;
    }
  }

  function makeHttpError(status, data, { fromUploadSession = false } = {}) {
    const errorObject = data && data.error ? data.error : null;
    const rawMessage =
      errorObject && errorObject.message ? String(errorObject.message) : '';
    const detailText =
      errorObject && Array.isArray(errorObject.errors)
        ? errorObject.errors
            .map((item) => `${item.reason || ''} ${item.message || ''}`)
            .join(' ')
        : '';
    const code =
      errorObject && errorObject.status ? String(errorObject.status) : '';
    const haystack = `${rawMessage} ${detailText} ${code}`.toLowerCase();

    let message;
    let authFailure = false;

    if (status === 401) {
      message = fromUploadSession
        ? 'Сессия загрузки истекла. Нажмите «Повторить загрузку».'
        : 'Сессия Google истекла. Войдите снова.';
      authFailure = !fromUploadSession;
    } else if (status === 403) {
      if (/storagequota|storage quota/.test(haystack)) {
        message = 'На Google Диске недостаточно свободного места.';
      } else if (/ratelimit|rate limit|toomanyrequests|too many/.test(haystack)) {
        message =
          'Google временно ограничил частоту запросов. Попробуйте позже.';
      } else if (
        /insufficient|scope|permission|forbidden/.test(haystack)
      ) {
        message =
          'Нет доступа к Google Диску. Войдите снова и разрешите доступ.';
        authFailure = !fromUploadSession;
      } else {
        message = 'Google Диск отклонил запрос (403).';
      }
    } else if (status === 404) {
      message = fromUploadSession
        ? 'Сессия загрузки не найдена. Нажмите «Повторить загрузку».'
        : 'Папка To_PC не найдена. Нажмите «Повторить загрузку».';
    } else if (status === 408) {
      message = 'Истекло время ожидания. Нажмите «Повторить загрузку».';
    } else if (status === 413) {
      message = 'Файл слишком большой для загрузки.';
    } else if (status === 429) {
      message = 'Слишком много запросов. Попробуйте чуть позже.';
    } else if (status >= 500) {
      message = 'Google Диск временно недоступен. Попробуйте ещё раз.';
    } else if (status === 400) {
      message = 'Google Диск не принял файл (400).';
    } else {
      message = `Ошибка Google Диска (${status}).`;
    }

    return new DriveError(message, {
      status,
      code,
      authFailure,
      transient: status === 408 || status === 429 || status >= 500,
    });
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      throw new DriveError(
        'Google Диск вернул некорректный ответ. Попробуйте ещё раз.',
        { transient: true, code: 'invalid-json' }
      );
    }
  }

  async function driveRequest(url, options = {}) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      throw networkError();
    }
    if (!response.ok) {
      const data = await readErrorPayload(response);
      throw makeHttpError(response.status, data);
    }
    return response;
  }

  async function findOrCreateFolder(token) {
    const listUrl = new URL(`${API_BASE}/drive/v3/files`);
    listUrl.search = new URLSearchParams({
      q: `name = '${TARGET_FOLDER}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and 'root' in parents`,
      spaces: 'drive',
      fields: 'files(id,name,createdTime)',
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    }).toString();

    const headers = { Authorization: `Bearer ${token}` };
    const listResponse = await driveRequest(listUrl.toString(), {
      method: 'GET',
      headers,
      cache: 'no-store',
    });
    const listData = await readJson(listResponse);
    const folders = Array.isArray(listData && listData.files)
      ? listData.files
      : [];

    if (folders.length) {
      folders.sort((a, b) =>
        String(a.createdTime || '').localeCompare(String(b.createdTime || ''))
      );
      return folders[0].id;
    }

    const createUrl = new URL(`${API_BASE}/drive/v3/files`);
    createUrl.search = new URLSearchParams({
      fields: 'id,name',
      supportsAllDrives: 'true',
    }).toString();

    const createResponse = await driveRequest(createUrl.toString(), {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        name: TARGET_FOLDER,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root'],
      }),
    });
    const created = await readJson(createResponse);
    if (!created || typeof created.id !== 'string') {
      throw new DriveError(
        'Не удалось создать папку To_PC. Попробуйте ещё раз.',
        { code: 'folder-not-created', transient: true }
      );
    }
    return created.id;
  }

  async function initiateResumableUpload(record, folderId, token) {
    const url = new URL(`${API_BASE}/upload/drive/v3/files`);
    url.search = new URLSearchParams({
      uploadType: 'resumable',
      supportsAllDrives: 'true',
      fields: 'id,name,size',
    }).toString();

    let response;
    try {
      response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': record.type || 'application/octet-stream',
          'X-Upload-Content-Length': String(record.size || 0),
        },
        body: JSON.stringify({
          name: record.name,
          parents: [folderId],
        }),
      });
    } catch (error) {
      throw networkError();
    }

    if (!response.ok) {
      const data = await readErrorPayload(response);
      throw makeHttpError(response.status, data);
    }

    const location = response.headers.get('Location');
    if (!location) {
      throw new DriveError(
        'Google Диск не выдал ссылку для загрузки. Попробуйте ещё раз.',
        { code: 'missing-upload-location', transient: true }
      );
    }
    return new URL(location, API_BASE).href;
  }

  function uploadToSession(record, uploadUrl, onProgress) {
    return new Promise((resolve, reject) => {
      let xhr;
      try {
        xhr = new XMLHttpRequest();
      } catch (error) {
        reject(networkError());
        return;
      }

      xhr.open('PUT', uploadUrl, true);
      xhr.setRequestHeader(
        'Content-Type',
        record.type || 'application/octet-stream'
      );

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          try {
            onProgress(event.loaded, event.total);
          } catch (error) {
            console.error('Ошибка обновления прогресса:', error);
          }
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parseJsonSafe(xhr.responseText));
        } else {
          reject(
            makeHttpError(xhr.status, parseJsonSafe(xhr.responseText), {
              fromUploadSession: true,
            })
          );
        }
      };
      xhr.onerror = () => reject(networkError());
      xhr.ontimeout = () =>
        reject(
          new DriveError(
            'Время ожидания загрузки истекло. Нажмите «Повторить загрузку».',
            { transient: true, code: 'timeout' }
          )
        );
      xhr.onabort = () =>
        reject(new DriveError('Загрузка отменена.', { code: 'aborted' }));

      try {
        xhr.send(record.blob);
      } catch (error) {
        reject(networkError());
      }
    });
  }

  async function uploadFileRecord(record, folderId, token, onProgress) {
    const uploadUrl = await initiateResumableUpload(record, folderId, token);
    await uploadToSession(record, uploadUrl, onProgress);
  }

  function toUserMessage(error) {
    if (error instanceof DriveError) {
      return error.message;
    }
    console.error('Неожиданная ошибка загрузки:', error);
    return 'Не удалось загрузить файл. Попробуйте ещё раз.';
  }

  // -----------------------------------------------------------------------
  // Очередь и загрузка
  // -----------------------------------------------------------------------

  function requestProcessing({ retryFailed = false, resetAuth = false } = {}) {
    nextRun.pending = true;
    nextRun.retryFailed = nextRun.retryFailed || retryFailed;
    nextRun.resetAuth = nextRun.resetAuth || resetAuth;
    if (processing) {
      return;
    }
    void runProcessingLoop();
  }

  async function runProcessingLoop() {
    if (processing) {
      return;
    }
    processing = true;
    updateAuthUi();
    renderApp();

    try {
      if (navigator.locks && typeof navigator.locks.request === 'function') {
        await navigator.locks.request(
          UPLOAD_LOCK,
          { mode: 'exclusive' },
          async () => {
            await drainProcessing();
          }
        );
      } else {
        await drainProcessing();
      }
    } catch (error) {
      console.error('Не удалось обработать очередь файлов:', error);
      setNotice(
        'Не удалось обработать очередь файлов. Попробуйте ещё раз.',
        'error'
      );
    } finally {
      processing = false;
      updateAuthUi();
      renderApp();
    }
  }

  async function drainProcessing() {
    while (nextRun.pending) {
      const run = nextRun;
      nextRun = { pending: false, retryFailed: false, resetAuth: false };

      if (run.resetAuth) {
        for (const [id, state] of Array.from(itemStates.entries())) {
          if (state.state === 'error' && state.auth) {
            itemStates.delete(id);
          }
        }
      }

      if (!tokenIsValid()) {
        updateAuthUi();
        break;
      }
      if (!navigator.onLine) {
        renderApp();
        break;
      }

      await refreshInbox();

      if (run.retryFailed) {
        for (const record of pendingFiles) {
          const state = itemStates.get(record.id);
          if (state && state.state === 'error') {
            itemStates.delete(record.id);
          }
        }
      }

      await uploadPass();

      if (nextRun.pending && (!tokenIsValid() || !navigator.onLine)) {
        nextRun = { pending: false, retryFailed: false, resetAuth: false };
        break;
      }
    }
  }

  async function uploadPass() {
    await refreshInbox();

    const candidates = pendingFiles.filter((record) => {
      const state = itemStates.get(record.id);
      return !state || state.state !== 'error';
    });
    if (!candidates.length) {
      return;
    }

    let folderId = null;

    for (const record of candidates) {
      if (!tokenIsValid()) {
        return;
      }
      if (!navigator.onLine) {
        return;
      }

      const token = accessToken;
      itemStates.set(record.id, {
        state: 'uploading',
        phase: 'folder',
        progress: 0,
      });
      renderApp();

      try {
        if (!folderId) {
          folderId = await findOrCreateFolder(token);
          const current = itemStates.get(record.id);
          if (current && current.state === 'uploading') {
            current.phase = 'upload';
            current.progress = 0;
            scheduleRender();
          }
        }

        await uploadFileRecord(record, folderId, token, (loaded, total) => {
          const percent =
            total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 99;
          const current = itemStates.get(record.id);
          if (current && current.state === 'uploading') {
            current.phase = 'upload';
            current.progress = percent;
            scheduleRender();
          }
        });

        await deletePending(record.id);
        itemStates.delete(record.id);
        recentCompleted = recentCompleted.filter(
          (item) => item.id !== record.id
        );
        recentCompleted.unshift({
          id: record.id,
          name: record.name,
          size: record.size,
          completed: true,
        });
        if (recentCompleted.length > MAX_RECENT_COMPLETED) {
          recentCompleted.length = MAX_RECENT_COMPLETED;
        }
        await refreshInbox();
      } catch (error) {
        if (error instanceof DriveError && error.authFailure) {
          forgetToken();
          authBusy = false;
          itemStates.delete(record.id);
          updateAuthUi();
          renderApp();
          setNotice(
            'Сессия Google истекла. Войдите снова — файлы останутся в очереди.',
            'error'
          );
          return;
        }

        console.error(`Не удалось загрузить «${record.name}»:`, error);
        itemStates.set(record.id, {
          state: 'error',
          progress: 0,
          message: toUserMessage(error),
        });
        renderApp();
      }
    }
  }

  async function stageFiles(fileList) {
    const files = Array.from(fileList || []).filter(
      (file) =>
        file &&
        typeof file.size === 'number' &&
        typeof file.name === 'string' &&
        file.name
    );
    if (!files.length) {
      return;
    }

    try {
      const now = Date.now();
      const records = files.map((file, index) => ({
        id: makeId(),
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        blob: file,
        source: 'picker',
        createdAt: now + index,
      }));

      await putPendingMany(records);
      await refreshInbox();

      if (tokenIsValid()) {
        setNotice(
          files.length > 1
            ? `Файлов добавлено в очередь: ${files.length}.`
            : 'Файл добавлен в очередь.',
          'info'
        );
      } else {
        setNotice(
          'Файлы сохранены на устройстве. Войдите через Google, чтобы отправить их.',
          'info'
        );
      }

      if (tokenIsValid() && navigator.onLine) {
        requestProcessing();
      }
    } catch (error) {
      console.error('Не удалось сохранить выбранные файлы:', error);
      setNotice(
        'Не удалось сохранить файлы на устройстве. Проверьте свободное место и попробуйте снова.',
        'error'
      );
    }
  }

  async function removePendingItem(id) {
    if (processing) {
      return;
    }
    try {
      await deletePending(id);
      itemStates.delete(id);
      await refreshInbox();
      setNotice('Файл убран из очереди.', 'info');
    } catch (error) {
      console.error('Не удалось убрать файл из очереди:', error);
      setNotice('Не удалось убрать файл из очереди.', 'error');
    }
  }

  async function handleFilesPicked(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length) {
      await stageFiles(files);
    }
  }

  function handleRetryClick() {
    if (!tokenIsValid()) {
      setNotice('Войдите через Google, чтобы продолжить.', 'info');
      return;
    }
    if (!navigator.onLine) {
      setNotice(
        'Нет подключения к интернету. Попробуйте, когда сеть появится.',
        'error'
      );
      return;
    }
    requestProcessing({ retryFailed: true });
  }

  async function handleInboxUpdated() {
    try {
      await refreshInbox();
    } catch (error) {
      console.error('Не удалось обновить очередь после «Поделиться»:', error);
      return;
    }

    if (tokenIsValid() && navigator.onLine) {
      requestProcessing();
    } else if (pendingFiles.length) {
      setNotice(
        'Файлы получены. Войдите через Google, чтобы отправить их в To_PC.',
        'info'
      );
    }
  }

  // -----------------------------------------------------------------------
  // Отрисовка интерфейса
  // -----------------------------------------------------------------------

  function describeItem(record) {
    const state = itemStates.get(record.id);

    if (state && state.state === 'uploading') {
      if (state.phase === 'folder') {
        return {
          state: 'uploading',
          phase: 'folder',
          label: 'Подготовка…',
          progress: 0,
        };
      }
      return {
        state: 'uploading',
        phase: 'upload',
        label: `Загрузка ${state.progress}%`,
        progress: Math.min(100, Math.max(0, Number(state.progress) || 0)),
      };
    }

    if (state && state.state === 'error') {
      return {
        state: 'error',
        label: 'Ошибка',
        message: state.message || 'Не удалось загрузить файл.',
      };
    }

    if (!tokenIsValid()) {
      return {
        state: 'waiting_auth',
        label: 'Ожидает входа в Google',
        progress: 0,
      };
    }

    return {
      state: 'queued',
      label: processing ? 'В очереди' : 'Готов к отправке',
      progress: 0,
    };
  }

  function renderQueue() {
    const pendingIds = new Set(pendingFiles.map((record) => record.id));
    const items = pendingFiles.map((record) => ({
      record,
      completed: false,
      view: describeItem(record),
    }));

    for (const record of recentCompleted) {
      if (!pendingIds.has(record.id)) {
        items.push({
          record,
          completed: true,
          view: { state: 'done', label: 'Загружено' },
        });
      }
    }

    ui.queueCount.hidden = pendingFiles.length === 0;
    ui.queueCount.textContent = String(pendingFiles.length);
    ui.queueList.hidden = items.length === 0;

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const { record, completed, view } = item;
      const row = document.createElement('li');
      row.className = 'queue-item';
      row.dataset.state = view.state;

      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.setAttribute('aria-hidden', 'true');
      if (view.state === 'done') {
        icon.innerHTML = CHECK_ICON_SVG;
      } else if (view.state === 'error') {
        icon.innerHTML = ERROR_ICON_SVG;
      } else {
        icon.innerHTML = FILE_ICON_SVG;
      }

      const main = document.createElement('div');
      main.className = 'file-main';

      const name = document.createElement('p');
      name.className = 'file-name';
      name.textContent = record.name || 'Файл';
      name.title = record.name || '';

      const meta = document.createElement('p');
      meta.className = 'file-meta';
      meta.textContent = `${formatSize(record.size)} · ${view.label}`;

      main.append(name, meta);

      if (view.state === 'uploading' && view.phase !== 'folder') {
        const bar = document.createElement('div');
        bar.className = 'mini-progress';
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', `Загрузка «${record.name}»`);
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        bar.setAttribute('aria-valuenow', String(view.progress));
        const fill = document.createElement('span');
        fill.style.width = `${view.progress}%`;
        bar.append(fill);
        main.append(bar);
      }

      if (view.state === 'error' && view.message) {
        const message = document.createElement('p');
        message.className = 'file-message';
        message.textContent = view.message;
        main.append(message);
      }

      row.append(icon, main);

      if (!completed && !processing) {
        const remove = document.createElement('button');
        remove.className = 'remove-item';
        remove.type = 'button';
        remove.setAttribute(
          'aria-label',
          `Убрать «${record.name || 'файл'}» из очереди`
        );
        remove.innerHTML = REMOVE_ICON_SVG;
        remove.addEventListener('click', () => {
          void removePendingItem(record.id);
        });
        row.append(remove);
      }

      fragment.append(row);
    }

    ui.queueList.replaceChildren(fragment);
  }

  function renderStatus(signedIn) {
    const activeRecord = pendingFiles.find((record) => {
      const state = itemStates.get(record.id);
      return state && state.state === 'uploading';
    });
    const activeState = activeRecord
      ? itemStates.get(activeRecord.id)
      : null;
    const errors = pendingFiles.filter((record) => {
      const state = itemStates.get(record.id);
      return state && state.state === 'error';
    });

    let title = 'Готово к работе';
    let detail =
      'Очередь пуста. Выберите файл или поделитесь им из другого приложения.';
    let tone = 'idle';
    let showProgress = false;
    let indeterminate = false;
    let progress = 0;

    if (!navigator.onLine) {
      title = 'Нет подключения к интернету';
      detail = pendingFiles.length
        ? 'Файлы сохранены на устройстве. Загрузка продолжится, когда появится сеть.'
        : 'Для входа и загрузки файлов нужен интернет.';
      tone = 'warn';
    } else if (activeRecord && activeState) {
      tone = 'busy';
      showProgress = true;
      if (activeState.phase === 'folder') {
        title = 'Подготовка загрузки';
        detail = 'Ищу или создаю папку To_PC на Google Диске…';
        indeterminate = true;
      } else {
        title = 'Загрузка на Google Диск';
        progress = Math.min(100, Math.max(0, Number(activeState.progress) || 0));
        detail = `${activeRecord.name} · ${progress}%`;
      }
    } else if (processing) {
      title = 'Обработка очереди';
      detail = 'Проверяю файлы и папку To_PC…';
      tone = 'busy';
      showProgress = true;
      indeterminate = true;
    } else if (pendingFiles.length && !signedIn) {
      title = 'Требуется вход в Google';
      detail =
        'Файлы сохранены и загрузятся автоматически после входа в аккаунт.';
      tone = 'warn';
    } else if (pendingFiles.length && errors.length === pendingFiles.length) {
      title = 'Не удалось загрузить';
      detail =
        'Проверьте сообщения об ошибках и нажмите «Повторить загрузку».';
      tone = 'error';
    } else if (pendingFiles.length) {
      title = 'Файлы в очереди';
      detail =
        'Нажмите «Повторить загрузку», чтобы отправить оставшиеся файлы.';
      tone = 'warn';
    } else if (recentCompleted.length) {
      title = 'Файлы отправлены';
      detail = `В папке To_PC: ${recentCompleted.length} ${pluralFiles(
        recentCompleted.length
      )}.`;
      tone = 'ok';
    }

    ui.statusDot.dataset.state = tone;
    ui.statusTitle.textContent = title;
    ui.statusDetail.textContent = detail;
    ui.progressTrack.hidden = !showProgress;
    ui.progressTrack.classList.toggle('is-indeterminate', indeterminate);
    ui.progressFill.style.width = indeterminate ? '' : `${progress}%`;
    if (showProgress && !indeterminate) {
      ui.progressTrack.setAttribute('aria-valuemin', '0');
      ui.progressTrack.setAttribute('aria-valuemax', '100');
      ui.progressTrack.setAttribute('aria-valuenow', String(progress));
      ui.progressTrack.setAttribute('aria-label', 'Прогресс загрузки файла');
    } else {
      ui.progressTrack.removeAttribute('aria-valuenow');
      ui.progressTrack.setAttribute('aria-label', 'Обработка очереди файлов');
    }

    ui.retryBtn.hidden = !(
      signedIn &&
      errors.length > 0 &&
      !processing &&
      navigator.onLine
    );
  }

  function renderApp() {
    const signedIn = tokenIsValid();
    renderQueue();
    renderStatus(signedIn);
    updateAuthUi();
  }

  function scheduleRender() {
    if (renderQueued) {
      return;
    }
    renderQueued = true;
    const raf =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (callback) => setTimeout(callback, 16);
    raf(() => {
      renderQueued = false;
      renderApp();
    });
  }

  // -----------------------------------------------------------------------
  // Запуск, установка PWA, события
  // -----------------------------------------------------------------------

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      return;
    }
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .catch((error) => {
        console.warn('Не удалось зарегистрировать Service Worker:', error);
      });
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'INBOX_UPDATED') {
        void handleInboxUpdated();
      }
    });
  }

  function readLaunchParams() {
    const params = new URLSearchParams(window.location.search);
    const shared = params.get('shared') === '1';
    const error = params.get('share_error');
    if (shared || error) {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.hash
      );
    }
    return { shared, error };
  }

  function bindUi() {
    ui.signInBtn.addEventListener('click', handleSignInClick);
    ui.signOutBtn.addEventListener('click', handleSignOut);
    ui.pickFiles.addEventListener('click', () => ui.fileInput.click());
    ui.fileInput.addEventListener('change', (event) => {
      void handleFilesPicked(event);
    });
    ui.retryBtn.addEventListener('click', handleRetryClick);

    window.addEventListener('offline', () => {
      renderApp();
    });
    window.addEventListener('online', () => {
      renderApp();
      if (
        tokenIsValid() &&
        pendingFiles.some((record) => {
          const state = itemStates.get(record.id);
          return !state || state.state !== 'error' || state.transient;
        })
      ) {
        requestProcessing({ retryFailed: true });
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        return;
      }
      checkTokenFreshness();
      renderApp();
      if (
        tokenIsValid() &&
        navigator.onLine &&
        pendingFiles.length &&
        !processing &&
        pendingFiles.some((record) => {
          const state = itemStates.get(record.id);
          return !state || state.state !== 'error';
        })
      ) {
        requestProcessing();
      }
    });

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstallPrompt = event;
      ui.installBtn.hidden = false;
    });
    ui.installBtn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) {
        ui.installBtn.hidden = true;
        return;
      }
      const prompt = deferredInstallPrompt;
      deferredInstallPrompt = null;
      ui.installBtn.hidden = true;
      try {
        await prompt.prompt();
        await prompt.userChoice;
      } catch (error) {
        console.warn('Не удалось показать предложение установки:', error);
      }
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      ui.installBtn.hidden = true;
      setNotice(
        'Приложение установлено. Теперь «На ПК» появится в меню «Поделиться».',
        'success'
      );
    });
  }

  async function init() {
    loadStoredToken();
    bindUi();
    registerServiceWorker();
    updateAuthUi();
    bootGoogleSignIn();

    const launch = readLaunchParams();
    let inboxError = null;
    try {
      await refreshInbox();
    } catch (error) {
      console.error('Не удалось открыть локальную очередь:', error);
      inboxError = error;
    }

    if (launch.error) {
      setNotice(
        'Не удалось получить файлы из меню «Поделиться». Выберите их кнопкой «Выбрать файлы».',
        'error'
      );
    } else if (launch.shared && pendingFiles.length) {
      setNotice(
        tokenIsValid()
          ? 'Файлы получены. Отправляю в To_PC…'
          : 'Файлы получены. Войдите через Google, чтобы отправить их в To_PC.',
        'info'
      );
    }

    if (inboxError) {
      setNotice(
        'Не удалось открыть локальную очередь файлов. Перезагрузите страницу.',
        'error'
      );
    }

    renderApp();

    if (tokenIsValid() && navigator.onLine && pendingFiles.length) {
      requestProcessing();
    }
  }

  void init();
})();
