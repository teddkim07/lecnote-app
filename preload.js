const { contextBridge, ipcRenderer } = require('electron');

// 허용된 채널만 화이트리스트로 관리
const VALID_SEND_CHANNELS = ['setup-status', 'update-available', 'update-progress', 'update-downloaded', 'update-error', 'recording-saved'];

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,

  // 전사
  transcribeBase64: (base64, mime, lang) => {
    if (typeof base64 !== 'string' || typeof mime !== 'string') return Promise.resolve('');
    return ipcRenderer.invoke('transcribe-base64', base64, mime, lang);
  },

  // 데이터 저장/로드
  loadData: () => ipcRenderer.invoke('load-data'),
  saveData: (data) => ipcRenderer.invoke('save-data', data),

  // 오디오 소스
  getAudioSources: () => ipcRenderer.invoke('get-audio-sources'),

  // 앱 버전
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),

  // 녹음 파일 영구 저장
  saveRecording:   (base64, mime, noteId) => ipcRenderer.invoke('save-recording', base64, mime, noteId),
  loadRecording:   (noteId)              => ipcRenderer.invoke('load-recording', noteId),
  deleteRecording: (noteId)              => ipcRenderer.invoke('delete-recording', noteId),

  // 업데이트
  checkUpdate:    () => ipcRenderer.invoke('check-update'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate:  () => ipcRenderer.invoke('install-update'),

  // 이벤트 수신 (화이트리스트 채널만)
  on: (channel, cb) => {
    if (!VALID_SEND_CHANNELS.includes(channel)) return;
    const handler = (_, data) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler); // cleanup 반환
  },

  // 기존 호환성 유지
  onSetupStatus: (cb) => ipcRenderer.on('setup-status', (_, data) => cb(data)),
});
