/* Proceso principal del escritorio (Electron). Carga el servidor de desarrollo
   de CRA si está corriendo (localhost:3000), si no, carga el build de producción. */
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const DEV_SERVER_URL = 'http://localhost:3000';

function isDevServerRunning() {
  return new Promise((resolve) => {
    const req = http.get(DEV_SERVER_URL, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveStartUrl() {
  const candidates = [
    path.join(app.getAppPath(), 'build', 'index.html'),
    path.join(__dirname, '..', 'build', 'index.html'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(__dirname, '..', 'build', 'index.html');
}

function safeStartUrl(requested) {
  if (!requested) return null;
  // Solo se permite el servidor de desarrollo local; cualquier otra URL
  // externa se ignora para no cargar código remoto con privilegios.
  if (requested === DEV_SERVER_URL || requested === DEV_SERVER_URL + '/') return DEV_SERVER_URL;
  try {
    const parsed = new URL(requested);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return null;
  } catch {
    // No es una URL absoluta: puede ser una ruta de archivo local.
  }
  return fs.existsSync(requested) || requested.endsWith('.html') ? requested : null;
}

let mainWindow = null;

// Guardar siempre en Descargas por defecto, sin dejar archivos regados.
ipcMain.handle('save-translated-file', async (event, payload) => {
  const { name, bytes, filters } = payload || {};
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Guardar archivo traducido',
    defaultPath: path.join(app.getPath('downloads'), name || 'archivo-traducido'),
    filters: filters || [{ name: 'Todos los archivos', extensions: ['*'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  await fs.promises.writeFile(filePath, Buffer.from(bytes || []));
  return { canceled: false, filePath };
});

// Traducción de imágenes con Google Lens (chrome-lens-py). Se ejecuta en el
// proceso principal porque el renderer no puede lanzar procesos.
const LENS_LANGS = new Set(['es', 'en', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'zh', 'ja', 'ko', 'ar', 'tr']);

function findLensScan() {
  const pythonDir = path.join(process.env.APPDATA || '', 'Python');
  if (fs.existsSync(pythonDir)) {
    for (const entry of fs.readdirSync(pythonDir).sort().reverse()) {
      if (!entry.startsWith('Python')) continue;
      const candidate = path.join(pythonDir, entry, 'Scripts', 'lens_scan.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return 'lens_scan';
}

ipcMain.handle('lens-translate', async (event, payload) => {
  const { bytes, to } = payload || {};
  const lang = LENS_LANGS.has(to) ? to : 'es';
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('No se recibió ninguna imagen para traducir.');
  }

  const tmpDir = os.tmpdir();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const inputPath = path.join(tmpDir, `pdit-in-${id}.png`);
  const outputPath = path.join(tmpDir, `pdit-out-${id}.png`);

  try {
    await fs.promises.writeFile(inputPath, Buffer.from(bytes));
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      const child = spawn(findLensScan(), [inputPath, '-t', lang, '-to', outputPath, '-q'], {
        windowsHide: true,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Google Lens tardó demasiado.')); }, 120000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error('No se encontró lens_scan. Instala Python y chrome-lens-py (pip install chrome-lens-py).'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout: out, stderr: err });
        else reject(new Error((err || out || `Google Lens falló (código ${code}).`).trim()));
      });
    });

    if (!fs.existsSync(outputPath)) {
      throw new Error('Google Lens no devolvió la imagen traducida.');
    }
    const resultBytes = await fs.promises.readFile(outputPath);
    return { bytes: new Uint8Array(resultBytes), text: stdout.trim() };
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inputPath),
      fs.promises.unlink(outputPath),
    ]);
  }
});

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  // Los enlaces externos se abren en el navegador del sistema, nunca dentro
  // del renderer (evita que un sitio externo herede la ventana de la app).
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith('http:') || target.startsWith('https:')) {
      shell.openExternal(target).catch(() => {});
    }
    return { action: 'deny' };
  });

  try {
    const iconPath = path.join(__dirname, '..', 'build', 'icon.ico');
    if (fs.existsSync(iconPath)) mainWindow.setIcon(iconPath);
  } catch {
    // El icono empaquetado ya se usa en el exe.
  }

  const wc = mainWindow.webContents;
  wc.on('did-fail-load', (e, code, desc, validated) => console.log('[main] did-fail-load', code, desc, validated));
  wc.on('render-process-gone', (e, details) => console.log('[main] render-process-gone', JSON.stringify(details)));
  wc.on('did-finish-load', () => console.log('[main] did-finish-load', wc.getURL()));

  if (url.startsWith('http') || url.startsWith('file://')) {
    mainWindow.loadURL(url);
  } else if (fs.existsSync(url)) {
    mainWindow.loadFile(url);
  } else {
    mainWindow.loadURL(pathToFileURL(url).href);
  }
}

app.whenReady().then(async () => {
  const requested = safeStartUrl(process.env.ELECTRON_START_URL);
  const url = requested || ((await isDevServerRunning()) ? DEV_SERVER_URL : resolveStartUrl());
  createWindow(url);
  app.on('activate', () => {
    if (!mainWindow) createWindow(url);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
