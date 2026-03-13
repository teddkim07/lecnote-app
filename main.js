const { app, BrowserWindow, ipcMain, session, desktopCapturer } = require('electron');
const path = require('path');
const fs   = require('fs');
const https = require('https');
const http  = require('http');
const { execFile, spawnSync, spawn } = require('child_process');
const os = require('os');

let mainWindow;

// ── 경로 상수 ──
// 패키징(asar) 환경에서는 process.resourcesPath 사용
const RESOURCES_DIR  = app.isPackaged
  ? path.join(process.resourcesPath, 'resources')
  : path.join(__dirname, 'resources');
const WHISPER_EXE    = path.join(RESOURCES_DIR, 'whisper-cli.exe');
const MODEL_PATH     = path.join(RESOURCES_DIR, 'ggml-small.bin');
const FFMPEG_EXE     = path.join(RESOURCES_DIR, 'ffmpeg.exe');
const VAD_MODEL_PATH = path.join(RESOURCES_DIR, 'ggml-silero-v5.1.2.bin');
const VAD_MODEL_URL  = 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin';
const DATA_PATH       = path.join(app.getPath('userData'), 'lecnote-data.json');
const RECORDINGS_DIR  = path.join(app.getPath('userData'), 'recordings');

// ── 다운로드 URL 목록 ──
const FFMPEG_ZIP_URLS = [
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
  'https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-essentials_build.zip',
];
const WHISPER_ZIP_URLS = [
  'https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip',
  'https://github.com/ggerganov/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip',
];
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin';

// ══════════════════════════════════════
// 데이터 저장/로드
// ══════════════════════════════════════
function loadData() {
  try {
    if (fs.existsSync(DATA_PATH)) {
      const raw = fs.readFileSync(DATA_PATH, 'utf8');
      return JSON.parse(raw);
    }
  } catch(e) {}
  return null;
}

function saveData(data) {
  try {
    // 오디오 base64 등 대용량 필드 제외하고 저장
    fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch(e) {}
}

ipcMain.handle('load-data', () => loadData());
ipcMain.handle('save-data', (event, data) => {
  // 보안: renderer에서 온 데이터 기본 검증
  if (!data || typeof data !== 'object') return false;
  saveData(data);
  return true;
});

// ══════════════════════════════════════
// 자동 업데이트
// ══════════════════════════════════════
function setupAutoUpdater() {
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false; // 사용자가 버튼 눌러야 다운로드

    autoUpdater.on('update-available', (info) => {
      mainWindow?.webContents.send('update-available', {
        version: info.version,
        releaseNotes: info.releaseNotes || ''
      });
    });

    autoUpdater.on('download-progress', (progress) => {
      mainWindow?.webContents.send('update-progress', Math.round(progress.percent));
    });

    autoUpdater.on('update-downloaded', () => {
      mainWindow?.webContents.send('update-downloaded');
    });

    autoUpdater.on('error', (err) => {
      mainWindow?.webContents.send('update-error', err.message);
    });

    // 시작 시 업데이트 확인 (30초 후)
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(() => {});
    }, 30000);

    // IPC 핸들러
    ipcMain.handle('check-update',    () => autoUpdater.checkForUpdates().catch(() => {}));
    ipcMain.handle('download-update', () => autoUpdater.downloadUpdate().catch(() => {}));
    ipcMain.handle('install-update',  () => autoUpdater.quitAndInstall());

  } catch(e) {
    // electron-updater 없으면 스킵 (개발 환경)
    ipcMain.handle('check-update',    () => {});
    ipcMain.handle('download-update', () => {});
    ipcMain.handle('install-update',  () => {});
  }
}

// ══════════════════════════════════════
// 리소스 다운로드
// ══════════════════════════════════════
function downloadFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    let redirectCount = 0;
    const file = fs.createWriteStream(destPath);
    const doRequest = (u) => {
      const mod = u.startsWith('https') ? https : http;
      mod.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 LecNote/1.0' } }, (res) => {
        if ([301,302,303,307,308].includes(res.statusCode)) {
          if (++redirectCount > 10) { reject(new Error('리다이렉트 초과')); return; }
          return doRequest(res.headers.location);
        }
        if (res.statusCode !== 200) {
          file.close(); fs.unlink(destPath, ()=>{});
          reject(new Error('HTTP ' + res.statusCode)); return;
        }
        const total = parseInt(res.headers['content-length'] || '0');
        let downloaded = 0;
        res.on('data', chunk => {
          downloaded += chunk.length;
          if (onProgress && total) onProgress(Math.round(downloaded / total * 100));
        });
        res.pipe(file);
        file.on('finish', () => file.close(resolve));
        file.on('error', e => { fs.unlink(destPath, ()=>{}); reject(e); });
      }).on('error', e => { fs.unlink(destPath, ()=>{}); reject(e); });
    };
    doRequest(url);
  });
}

async function downloadWithFallback(urls, destPath, onProgress) {
  let lastErr;
  for (const url of urls) {
    try { await downloadFile(url, destPath, onProgress); return; }
    catch(e) { lastErr = e; if (fs.existsSync(destPath)) fs.unlinkSync(destPath); }
  }
  throw lastErr;
}

function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) { const r = findFile(full, name); if(r) return r; }
    else if (f.name === name) return full;
  }
  return null;
}

async function ensureResources(win) {
  if (!fs.existsSync(RESOURCES_DIR)) fs.mkdirSync(RESOURCES_DIR, { recursive: true });

  // 1. whisper-cli.exe
  if (!fs.existsSync(WHISPER_EXE)) {
    const zipPath    = path.join(RESOURCES_DIR, 'whisper.zip');
    const extractDir = path.join(RESOURCES_DIR, 'whisper_extracted');
    win.webContents.send('setup-status', { step:'progress', msg:'whisper 엔진 다운로드 중...', progress:0 });
    try {
      await downloadWithFallback(WHISPER_ZIP_URLS, zipPath, p =>
        win.webContents.send('setup-status', { step:'progress', msg:`whisper 엔진 다운로드 중... ${p}%`, progress: p * 0.6 }));
    } catch(e) {
      win.webContents.send('setup-status', { step:'error', msg:'whisper 다운로드 실패: ' + e.message }); return;
    }
    win.webContents.send('setup-status', { step:'progress', msg:'압축 해제 중...', progress:60 });
    const ps = spawnSync('powershell', ['-NoProfile','-Command',
      `Expand-Archive -Force -Path "${zipPath}" -DestinationPath "${extractDir}"`], { timeout:60000 });
    if (ps.status !== 0) {
      win.webContents.send('setup-status', { step:'error', msg:'압축 해제 실패' }); return;
    }
    const found = findFile(extractDir, 'whisper-cli.exe');
    if (!found) { win.webContents.send('setup-status', { step:'error', msg:'whisper-cli.exe를 찾을 수 없어요' }); return; }
    const whisperDir = path.dirname(found);
    for (const f of fs.readdirSync(whisperDir)) {
      if (f.endsWith('.exe') || f.endsWith('.dll'))
        fs.copyFileSync(path.join(whisperDir, f), path.join(RESOURCES_DIR, f));
    }
    try { fs.rmSync(extractDir, { recursive:true }); } catch(e) {}
    try { fs.unlinkSync(zipPath); } catch(e) {}
    win.webContents.send('setup-status', { step:'progress', msg:'whisper 설치 완료!', progress:65 });
  }

  // 2. ffmpeg.exe
  if (!fs.existsSync(FFMPEG_EXE)) {
    const ffZipPath    = path.join(RESOURCES_DIR, 'ffmpeg.zip');
    const ffExtractDir = path.join(RESOURCES_DIR, 'ffmpeg_extracted');
    win.webContents.send('setup-status', { step:'progress', msg:'ffmpeg 다운로드 중...', progress:65 });
    try {
      await downloadWithFallback(FFMPEG_ZIP_URLS, ffZipPath, p =>
        win.webContents.send('setup-status', { step:'progress', msg:`ffmpeg 다운로드 중... ${p}%`, progress: 65 + p * 0.05 }));
      spawnSync('powershell', ['-NoProfile','-Command',
        `Expand-Archive -Force -Path "${ffZipPath}" -DestinationPath "${ffExtractDir}"`], { timeout:60000 });
      const foundFf = findFile(ffExtractDir, 'ffmpeg.exe');
      if (foundFf) fs.copyFileSync(foundFf, FFMPEG_EXE);
      try { fs.rmSync(ffExtractDir, { recursive:true }); } catch(e) {}
      try { fs.unlinkSync(ffZipPath); } catch(e) {}
    } catch(e) { try { fs.unlinkSync(ffZipPath); } catch(e2) {} }
  }

  // 3. Whisper 모델
  if (!fs.existsSync(MODEL_PATH)) {
    win.webContents.send('setup-status', { step:'progress', msg:'Whisper 모델 다운로드 중... (488MB)', progress:70 });
    try {
      await downloadFile(MODEL_URL, MODEL_PATH, p =>
        win.webContents.send('setup-status', { step:'progress', msg:`Whisper 모델 다운로드 중... ${p}%`, progress: 70 + p * 0.30 }));
    } catch(e) {
      win.webContents.send('setup-status', { step:'error', msg:'모델 다운로드 실패: ' + e.message }); return;
    }
  }

  win.webContents.send('setup-status', { step:'done' });
}

// ══════════════════════════════════════
// IPC: 전사
// ══════════════════════════════════════
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG_EXE, args, { timeout:30000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message)); else resolve();
    });
  });
}

// 허용 언어 화이트리스트
const ALLOWED_LANGS = new Set(['ko','en','ja','zh','fr','de','es','pt','ru','auto']);

ipcMain.handle('transcribe-base64', async (event, base64, mimeType, lang) => {
  // ── 보안 검증 ──
  if (typeof base64 !== 'string' || base64.length > 50 * 1024 * 1024) return ''; // 50MB 초과 차단
  if (typeof mimeType !== 'string') return '';
  const safeLang = ALLOWED_LANGS.has(lang) ? lang : 'ko'; // 화이트리스트 외 언어 차단

  if (!fs.existsSync(WHISPER_EXE) || !fs.existsSync(MODEL_PATH)) return '';

  const tmpId    = Date.now() + '_' + Math.random().toString(36).slice(2);
  const ext      = mimeType.includes('ogg') ? '.ogg' : mimeType.includes('wav') ? '.wav' : '.webm';
  const tmpInput = path.join(os.tmpdir(), `lecnote_in_${tmpId}${ext}`);
  const tmpWav   = path.join(os.tmpdir(), `lecnote_wav_${tmpId}.wav`);

  try { fs.writeFileSync(tmpInput, Buffer.from(base64, 'base64')); }
  catch(e) { return ''; }

  let audioFile = tmpInput;
  if (ext !== '.wav' && fs.existsSync(FFMPEG_EXE)) {
    try {
      await runFfmpeg(['-y','-fflags','+discardcorrupt+genpts','-err_detect','ignore_err',
        '-i', tmpInput, '-ar','16000','-ac','1','-f','wav', tmpWav]);
      if (fs.existsSync(tmpWav)) audioFile = tmpWav;
    } catch(e) {}
  }

  return new Promise((resolve) => {
    const vadArgs = fs.existsSync(VAD_MODEL_PATH) ? ['--vad','--vad-model', VAD_MODEL_PATH] : [];
    const child = spawn(WHISPER_EXE, [
      '-m', MODEL_PATH, '-f', audioFile,
      '-l', safeLang, '--no-timestamps', '-otxt',
      '--no-speech-thold', '0.6',
      ...vadArgs,
    ], { detached:false, windowsHide:true, stdio:['ignore','pipe','pipe'] });

    let stdout = '';
    child.stdout.on('data', d => { stdout += d.toString(); });

    const timer = setTimeout(() => { try { child.kill(); } catch(e) {} cleanup(); resolve(''); }, 90000);

    const cleanup = () => {
      clearTimeout(timer);
      try { fs.unlinkSync(tmpInput); } catch(e) {}
      try { if (audioFile !== tmpInput) fs.unlinkSync(tmpWav); } catch(e) {}
    };

    child.on('close', () => {
      cleanup();
      const txtPath = audioFile.replace(/\.[^.]+$/, '') + '.txt';
      let text = '';
      if (fs.existsSync(txtPath)) {
        text = fs.readFileSync(txtPath, 'utf8').trim();
        try { fs.unlinkSync(txtPath); } catch(e) {}
      } else {
        text = stdout.replace(/\[.*?\]/g, '').trim();
      }
      const hallucinations = [/감사합니다/,/구독/,/좋아요/,/뉴스/,/앵커/,/기자/,/MBC/,/KBS/,/SBS/,/자막/,
        /subscribe/i,/thank you/i,/thanks for watching/i,/music/i];
      if (text.length > 0 && hallucinations.some(r => r.test(text))) text = '';
      resolve(text);
    });

    child.on('error', () => { cleanup(); resolve(''); });
  });
});

ipcMain.handle('get-audio-sources', async () => {
  const sources = await desktopCapturer.getSources({ types:['screen'] });
  return sources.map(s => ({ id:s.id, name:s.name }));
});

ipcMain.handle('get-app-version', () => app.getVersion());

// ── IPC: 녹음 파일 저장 (webm → 32kbps opus) ──
ipcMain.handle('save-recording', async (event, base64, mimeType, noteId) => {
  // 보안 검증
  if (typeof base64 !== 'string' || base64.length > 200 * 1024 * 1024) return { ok:false, err:'too large' };
  if (typeof noteId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(noteId)) return { ok:false, err:'invalid noteId' };

  if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive:true });

  const tmpId   = Date.now() + '_' + Math.random().toString(36).slice(2);
  const ext     = mimeType?.includes('ogg') ? '.ogg' : '.webm';
  const tmpIn   = path.join(os.tmpdir(), `lecnote_rec_${tmpId}${ext}`);
  const outPath = path.join(RECORDINGS_DIR, `${noteId}.opus`);

  try {
    fs.writeFileSync(tmpIn, Buffer.from(base64, 'base64'));
  } catch(e) { return { ok:false, err:e.message }; }

  if (!fs.existsSync(FFMPEG_EXE)) {
    // ffmpeg 없으면 원본 그대로 저장
    try { fs.copyFileSync(tmpIn, outPath.replace('.opus', ext)); fs.unlinkSync(tmpIn); }
    catch(e) {}
    return { ok:true, path: outPath.replace('.opus', ext) };
  }

  try {
    await runFfmpeg([
      '-y', '-i', tmpIn,
      '-c:a', 'libopus',      // opus 코덱
      '-b:a', '32k',          // 32kbps
      '-ac', '1',             // mono
      '-ar', '16000',         // 16kHz (음성 최적화)
      '-application', 'voip', // 음성 최적화 모드
      outPath
    ]);
    try { fs.unlinkSync(tmpIn); } catch(e) {}
    return { ok:true, path: outPath };
  } catch(e) {
    // opus 실패 시 원본 저장
    try { fs.copyFileSync(tmpIn, outPath.replace('.opus', ext)); } catch(e2) {}
    try { fs.unlinkSync(tmpIn); } catch(e2) {}
    return { ok:true, path: outPath.replace('.opus', ext) };
  }
});

// ── IPC: 녹음 파일 로드 (base64로 반환) ──
ipcMain.handle('load-recording', async (event, noteId) => {
  if (typeof noteId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(noteId)) return null;

  // .opus 또는 원본 확장자 모두 시도
  for (const ext of ['.opus', '.webm', '.ogg']) {
    const p = path.join(RECORDINGS_DIR, noteId + ext);
    if (fs.existsSync(p)) {
      try {
        const buf = fs.readFileSync(p);
        return { base64: buf.toString('base64'), ext, size: buf.length };
      } catch(e) {}
    }
  }
  return null;
});

// ── IPC: 녹음 파일 삭제 ──
ipcMain.handle('delete-recording', async (event, noteId) => {
  if (typeof noteId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(noteId)) return false;
  for (const ext of ['.opus', '.webm', '.ogg']) {
    const p = path.join(RECORDINGS_DIR, noteId + ext);
    if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch(e) {} return true; }
  }
  return false;
});

// ══════════════════════════════════════
// 윈도우 생성
// ══════════════════════════════════════
function createWindow() {
  mainWindow = new BrowserWindow({
    width:1400, height:900, minWidth:1000, minHeight:700,
    title:'LecNote', backgroundColor:'#0a0a0b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,              // 보안: renderer 샌드박스
      webSecurity: true,
    },
    frame:true, show:false,
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    ensureResources(mainWindow).catch(err =>
      mainWindow.webContents.send('setup-status', { step:'error', msg:err.message }));
  });

  // 외부 링크는 브라우저로 열기
  mainWindow.webContents.setWindowOpenHandler(() => ({ action:'deny' }));
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
}

app.whenReady().then(() => {
  // CSP 헤더 설정
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net; connect-src 'self' https://lecnote-api.vercel.app; img-src 'self' data:"
        ]
      }
    });
  });

  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) =>
    cb(permission === 'media'));
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types:['screen'] }).then(sources =>
      callback({ video:sources[0], audio:'loopback' })).catch(() => callback({}));
  }, { useSystemPicker:false });

  createWindow();
  setupAutoUpdater();
});

app.on('window-all-closed', () => app.quit());
