import React, { useEffect, useRef, useState } from 'react';
import type { Lang } from './services/translate';
import type { ExtractedPdfPage } from './services/pdf-render';
import type { TranslatedPdfPage } from './services/pdf-generate';
import { translatedPdfName, translatedImageName } from './services/output-format';
import { APP_VERSION } from './version';
import './App.css';

const MAX_PAGES = 60;
const CONCURRENT_PAGES = 4; // páginas traducidas en paralelo

const LANGUAGES: { value: Lang; label: string }[] = [
  { value: 'es', label: 'Español' },
  { value: 'en', label: 'Inglés' },
  { value: 'fr', label: 'Francés' },
  { value: 'de', label: 'Alemán' },
  { value: 'it', label: 'Italiano' },
  { value: 'pt', label: 'Portugués' },
  { value: 'nl', label: 'Neerlandés' },
  { value: 'pl', label: 'Polaco' },
  { value: 'ru', label: 'Ruso' },
  { value: 'zh', label: 'Chino' },
  { value: 'ja', label: 'Japonés' },
  { value: 'ko', label: 'Coreano' },
  { value: 'ar', label: 'Árabe' },
  { value: 'tr', label: 'Turco' },
];

interface PdfResult {
  type: 'pdf';
  blobUrl: string;
  downloadName: string;
  pageCount: number;
  totalPages: number;
  scannedPages: number;
  outputBytes: number;
  /** Orientación de la primera página, para ajustar la impresión. */
  orientation: 'landscape' | 'portrait';
  texts: string[];
  pageImages: string[];
}

interface ImageResult {
  type: 'image';
  blobUrl: string;
  downloadName: string;
  outputBytes: number;
}

type Result = PdfResult | ImageResult | null;

function fileThumbUrl(file: File): string {
  try {
    return URL.createObjectURL(file);
  } catch {
    return '';
  }
}

function detectKind(file: File): 'pdf' | 'image' {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  return 'image';
}

function isImageFile(file: File): boolean {
  return detectKind(file) === 'image';
}

function isPdfFile(file: File): boolean {
  return detectKind(file) === 'pdf';
}

function classNames(...parts: (string | Record<string, boolean> | undefined)[]): string {
  const names: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (typeof part === 'string') {
      names.push(part);
    } else {
      for (const [name, value] of Object.entries(part)) if (value) names.push(name);
    }
  }
  return names.join(' ');
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Nombre original + número incremental (nombre1.pdf, nombre2.pdf, ...). */
function numberedName(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let number = 1;
  try {
    const counters = JSON.parse(window.localStorage.getItem('pdfTranslator:saveCounter') ?? '{}') as Record<string, number>;
    number = (counters[base] ?? 0) + 1;
    counters[base] = number;
    window.localStorage.setItem('pdfTranslator:saveCounter', JSON.stringify(counters));
  } catch {
    // Sin localStorage se usa siempre 1.
  }
  return `${base}${number}${ext}`;
}

function readStoredDarkMode(): boolean {
  try {
    const stored = window.localStorage.getItem('pdfTranslator:dark');
    return stored === null ? true : stored === 'true';
  } catch {
    return true;
  }
}

export default function App() {
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<'pdf' | 'image' | null>(null);
  const [toLang, setToLang] = useState<Lang>('es');
  const [fromLang, setFromLang] = useState('auto');
  const [status, setStatus] = useState<'idle' | 'busy' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [warning, setWarning] = useState('');
  const [result, setResult] = useState<Result>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dark, setDark] = useState<boolean>(readStoredDarkMode);
  const [thumbUrl, setThumbUrl] = useState('');
  const thumbRef = useRef('');
  const translateTimerRef = useRef<number | null>(null);
  const latestLangsRef = useRef<{ to: Lang; from: string }>({ to: 'es', from: 'auto' });
  const [dragging, setDragging] = useState(false);
  const [aiEnabled, setAiEnabled] = useState(() => localStorage.getItem('pdftranslator:geminiEnabled') === '1');
  const [apiKey, setApiKey] = useState(() => localStorage.getItem('pdftranslator:geminiKey') || '');
  const [aiProvider, setAiProvider] = useState(() => localStorage.getItem('pdftranslator:aiProvider') || 'gemini');
  const [accountId, setAccountId] = useState(() => localStorage.getItem('pdftranslator:cfAccount') || '');

  useEffect(() => {
    latestLangsRef.current = { to: toLang, from: fromLang };
  }, [toLang, fromLang]);

  useEffect(() => {
    try {
      window.localStorage.setItem('pdfTranslator:dark', String(dark));
    } catch {
      // Sin acceso a localStorage (p. ej. ventana anónima); todo igual.
    }
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  useEffect(() => {
    return () => {
      if (result) URL.revokeObjectURL(result.blobUrl);
    };
  }, [result]);

  useEffect(
    () => () => {
      if (thumbRef.current) URL.revokeObjectURL(thumbRef.current);
      if (translateTimerRef.current) window.clearTimeout(translateTimerRef.current);
    },
    []
  );

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0] ?? null;
    setFile(f);
    setKind(f ? detectKind(f) : null);
    setResult(null);
    setWarning('');
    setStatus('idle');
    setMessage('');

    if (thumbRef.current) URL.revokeObjectURL(thumbRef.current);
    thumbRef.current = f ? fileThumbUrl(f) : '';
    setThumbUrl(thumbRef.current);

    if (translateTimerRef.current) {
      window.clearTimeout(translateTimerRef.current);
      translateTimerRef.current = null;
    }

    if (f && isImageFile(f)) {
      translateTimerRef.current = window.setTimeout(() => {
        translateTimerRef.current = null;
        void translateImage(f, latestLangsRef.current.to, latestLangsRef.current.from);
      }, 300);
    }
  }

  function onDragOver(e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    setDragging(true);
  }

  function onDragLeave(e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    setDragging(false);
  }

  function onDrop(e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f) {
      const input = inputRef.current;
      if (input) {
        const dt = new DataTransfer();
        dt.items.add(f);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  }

  function onPaste(e: React.ClipboardEvent<HTMLElement>) {
    e.preventDefault();
    setDragging(false);
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageItem = Array.from(items).find((it) => it.type.startsWith('image/'));
    if (!imageItem) return;
    const pasted = imageItem.getAsFile?.();
    if (!pasted) return;
    const input = inputRef.current;
    if (input) {
      const dt = new DataTransfer();
      dt.items.add(pasted);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function browseFiles() {
    inputRef.current?.click();
  }

  async function saveWithPicker(e: React.MouseEvent<HTMLAnchorElement>) {
    if (!result) return;
    const saveName = numberedName(result.downloadName);
    e.currentTarget.download = saveName;

    const electronAPI = (window as unknown as {
      electronAPI?: {
        saveTranslatedFile: (payload: object) => Promise<{ canceled: boolean; filePath?: string }>;
      };
    }).electronAPI;
    if (electronAPI) {
      e.preventDefault();
      try {
        const blob = await (await fetch(result.blobUrl)).blob();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const saved = await electronAPI.saveTranslatedFile({
          name: saveName,
          bytes,
          filters:
            result.type === 'pdf'
              ? [{ name: 'PDF', extensions: ['pdf'] }]
              : [{ name: 'Imagen', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        });
        if (!saved.canceled && saved.filePath) setMessage('Guardado en: ' + saved.filePath);
      } catch (error) {
        setStatus('error');
        setMessage('No se pudo guardar: ' + (error as Error).message);
      }
      return;
    }

    const picker = (window as unknown as {
      showSaveFilePicker?: (options: object) => Promise<{
        createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>;
      }>;
    }).showSaveFilePicker;
    if (!picker) return;
    e.preventDefault();
    try {
      const handle = await picker({
        suggestedName: saveName,
        types:
          result.type === 'pdf'
            ? [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }]
            : [{ description: 'Imagen', accept: { 'image/*': ['.png', '.jpg', '.jpeg', '.webp'] } }],
      });
      const blob = await (await fetch(result.blobUrl)).blob();
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    } catch (error) {
      if ((error as Error).name === 'AbortError') return;
      setStatus('error');
      setMessage('No se pudo guardar: ' + (error as Error).message);
    }
  }

  function toggleDarkMode() {
    setDark((d) => !d);
  }

  async function translatePdf() {
    if (!file) return;
    setStatus('busy');
    setWarning('');
    setMessage('Analizando estructura del PDF…');
    try {
      const { extractPdfPages, renderPdfPreviewImages } = await import('./services/pdf-render');
      const { generateVectorPdf } = await import('./services/pdf-generate');
      const { translateLines } = await import('./services/translate');

      const sourceBytes = await file.arrayBuffer();
      const { pages: selected, totalPages } = await extractPdfPages(sourceBytes, {
        limit: MAX_PAGES,
        sourceLang: fromLang,
        onProgress: (page, total, isScanned) => {
          setMessage(
            isScanned
              ? `Página escaneada ${page}/${total} · aplicando OCR local…`
              : `Leyendo página ${page}/${total}…`
          );
        },
      });

      if (totalPages > MAX_PAGES) {
        setWarning(`El PDF tiene ${totalPages} páginas; se traducen las primeras ${MAX_PAGES}.`);
      }

      const scannedPages = selected.filter((p) => p.isScanned).length;

      setMessage('Traduciendo párrafos…');
      const translatePage = async (page: ExtractedPdfPage): Promise<TranslatedPdfPage> => {
        const translated = await translateLines(
          page.blocks.map((block) => block.str),
          toLang,
          fromLang
        );
        const blocks = page.blocks.flatMap((block, index) => {
          const text = (translated[index] ?? '').trim();
          if (!text || text.toLowerCase() === block.str.trim().toLowerCase()) return [];
          return [
            {
              str: text,
              x: block.x,
              yTop: block.yTop,
              width: block.width,
              maxWidth: block.maxWidth,
              height: block.height,
              maxHeight: block.maxHeight,
              fontSize: block.fontSize,
              lineCount: block.lineCount,
              eraseRects: block.eraseRects,
              background: block.background,
              color: block.color,
              bold: block.bold,
              italic: block.italic,
              serif: block.serif,
              mono: block.mono,
              align: block.align,
            },
          ];
        });
        return {
          pageIndex: page.pageIndex,
          pageWidth: page.pageWidth,
          pageHeight: page.pageHeight,
          blocks,
        };
      };

      const translatedPages: TranslatedPdfPage[] = [];
      for (let i = 0; i < selected.length; i += CONCURRENT_PAGES) {
        const batch = selected.slice(i, i + CONCURRENT_PAGES);
        // eslint-disable-next-line no-await-in-loop
        const batchResults = await Promise.all(batch.map((p) => translatePage(p)));
        translatedPages.push(...batchResults);
        setMessage(`Traduciendo… ${Math.min(i + batch.length, selected.length)}/${selected.length} páginas`);
      }

      setMessage('Generando PDF vectorial (texto seleccionable)…');
      const blob = await generateVectorPdf(sourceBytes, translatedPages);
      const previews = await renderPdfPreviewImages(await blob.arrayBuffer(), 5);

      setResult({
        type: 'pdf',
        blobUrl: URL.createObjectURL(blob),
        downloadName: translatedPdfName(file.name),
        pageCount: selected.length,
        totalPages,
        scannedPages,
        outputBytes: blob.size,
        orientation:
          selected.length && selected[0].pageWidth >= selected[0].pageHeight ? 'landscape' : 'portrait',
        texts: translatedPages.map((p) => p.blocks.map((b) => b.str).join('\n\n')),
        pageImages: previews.map((p) => p.image),
      });
      setMessage('');
      setStatus('idle');
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function translateImage(
    fileToTranslate: File | null = file,
    targetLang: Lang = toLang,
    sourceLang: string = fromLang
  ) {
    if (!fileToTranslate) return;
    setStatus('busy');
    setWarning('');
    setMessage('Reconociendo y traduciendo el texto de la imagen…');
    try {
      const { canvasToBlob } = await import('./services/image-translate');
      let canvas: HTMLCanvasElement;
      let text: string;
      if (aiEnabled && apiKey.trim()) {
        setMessage('Traduciendo con IA…');
        if (aiProvider === 'cloudflare') {
          const { translateImageWithCloudflare } = await import('./services/cloudflare-image-edit');
          ({ canvas, text } = await translateImageWithCloudflare(
            fileToTranslate, sourceLang, targetLang, apiKey.trim(), accountId.trim()
          ));
        } else {
          const { translateImageWithGemini } = await import('./services/gemini-vision');
          ({ canvas, text } = await translateImageWithGemini(fileToTranslate, sourceLang, targetLang, apiKey.trim()));
        }
      } else {
        const { translateImageToCanvas } = await import('./services/image-translate');
        ({ canvas, text } = await translateImageToCanvas(fileToTranslate, targetLang, sourceLang));
      }
      if (!text.trim()) {
        setWarning('No se encontró texto que traducir en la imagen.');
        setStatus('idle');
        return;
      }
      const blob = await canvasToBlob(canvas, fileToTranslate.type || 'image/png');
      const downloadName = translatedImageName(fileToTranslate.name, blob.type);
      setResult({
        type: 'image',
        blobUrl: URL.createObjectURL(blob),
        downloadName,
        outputBytes: blob.size,
      });
      setMessage('');
      setStatus('idle');
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="page">
      <header className="header">
        <div className="brand">
          <span className="mark">
            <img src={`${process.env.PUBLIC_URL || ''}/icon.svg`} alt="" />
          </span>
          <div>
            <h1>
              PDF Image Translator <span className="version">{APP_VERSION}</span>
            </h1>
            <p className="sub">
              Traduce PDFs de hasta {MAX_PAGES} páginas (texto vectorial real) e imágenes conservando el formato original.
            </p>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="btn secondary icon-btn" onClick={toggleDarkMode}>
            <span aria-hidden="true">{dark ? '☀' : '☾'}</span> {dark ? 'Modo claro' : 'Modo oscuro'}
          </button>
        </div>
      </header>

      <main className="card">
        <section
          className={classNames('drop-zone', { dragging })}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          onPaste={onPaste}
        >
          <label className="drop-zone-label">
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,image/*"
              onChange={onFileChange}
            />
            {file ? (
              <span className="file-meta">
                <span className="thumb">
                  {isImageFile(file) && thumbUrl ? (
                    <img src={thumbUrl} alt="" className="thumb-img" />
                  ) : isPdfFile(file) ? (
                    <span className="thumb-icon">📄</span>
                  ) : (
                    <span className="thumb-icon">🖼</span>
                  )}
                </span>
                <span>
                  <strong>{file.name}</strong>
                  <span className="size">
                    {formatBytes(file.size)} · {detectKind(file) === 'pdf' ? 'PDF' : 'Imagen'}
                  </span>
                </span>
              </span>
            ) : (
              <span className="hint">
                <span className="upload-icon" aria-hidden="true">
                  ⇪
                </span>
                Arrastra un archivo aquí o haz clic para elegirlo
              </span>
            )}
          </label>
          <button type="button" className="btn secondary" onClick={browseFiles}>
            Examinar archivo…
          </button>
        </section>

        <div className="actions">
          {kind === 'pdf' && (
            <button type="button" className="btn primary" onClick={translatePdf} disabled={status === 'busy'}>
              {status === 'busy' ? 'Traduciendo…' : 'Traducir PDF'}
            </button>
          )}
          {kind === 'image' && (
            <button type="button" className="btn primary" onClick={() => translateImage()} disabled={status === 'busy'}>
              {status === 'busy' ? 'Traduciendo…' : 'Traducir imagen'}
            </button>
          )}
        </div>

        <div className="lang-row">
          <label className="lang-label" htmlFor="from-lang">
            Idioma del archivo
          </label>
          <select id="from-lang" value={fromLang} onChange={(e) => setFromLang(e.target.value)}>
            <option value="auto">Detectar idioma</option>
            {LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
          <label className="lang-label" htmlFor="to-lang">
            Traducir a
          </label>
          <select id="to-lang" value={toLang} onChange={(e) => setToLang(e.target.value as Lang)}>
            {LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>

        {kind === 'image' && (
          <div className="ai-row">
            <label className="ai-toggle">
              <input
                type="checkbox"
                checked={aiEnabled}
                onChange={(e) => {
                  setAiEnabled(e.target.checked);
                  localStorage.setItem('pdftranslator:geminiEnabled', e.target.checked ? '1' : '0');
                }}
              />
              Usar IA para pósters y texto estilizado
            </label>
            {aiEnabled && (
              <select
                className="api-key"
                value={aiProvider}
                onChange={(e) => {
                  setAiProvider(e.target.value);
                  localStorage.setItem('pdftranslator:aiProvider', e.target.value);
                }}
              >
                <option value="gemini">Google Gemini (puede agotar cuota gratuita)</option>
                <option value="cloudflare">Cloudflare Workers AI (cuota diaria gratuita)</option>
              </select>
            )}
            {aiEnabled && (
              <input
                className="api-key"
                type="password"
                placeholder={aiProvider === 'cloudflare' ? 'API token de Cloudflare' : 'API key de Gemini'}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  localStorage.setItem('pdftranslator:geminiKey', e.target.value);
                }}
              />
            )}
            {aiEnabled && aiProvider === 'cloudflare' && (
              <input
                className="api-key"
                type="text"
                placeholder="Account ID de Cloudflare"
                value={accountId}
                onChange={(e) => {
                  setAccountId(e.target.value);
                  localStorage.setItem('pdftranslator:cfAccount', e.target.value);
                }}
              />
            )}
            {aiEnabled && <span className="ai-note">Al traducir, la imagen se envía a {aiProvider === 'cloudflare' ? 'Cloudflare' : 'Google'}. Sin credenciales se usa el lector local.</span>}
          </div>
        )}

        {status === 'busy' && (
          <>
            <p className="msg busy-msg">{message}</p>
            <div className="progress" role="progressbar" aria-label="Traduciendo" />
          </>
        )}
        {status === 'error' && <p className="msg error">{message}</p>}
        {warning && <p className="msg warning">{warning}</p>}

        {result &&
          (result.type === 'pdf' ? (
            <section className="result">
              <div className="result-head">
                <h2>PDF traducido</h2>
                <a className="btn primary download" href={result.blobUrl} download={result.downloadName} onClick={saveWithPicker}>
                  Guardar PDF traducido ({result.pageCount}
                  {result.totalPages > result.pageCount ? ` de ${result.totalPages}` : ''})
                </a>
              </div>
              <p className="orientation">
                <strong>PDF vectorial (texto seleccionable)</strong> · {formatBytes(result.outputBytes)} · Orientación:{' '}
                <strong>{result.orientation === 'landscape' ? 'Horizontal / Apaisado' : 'Vertical'}</strong>
                {result.scannedPages > 0 ? ` · ${result.scannedPages} pág. con OCR` : ''}
              </p>
              {result.pageImages && result.pageImages.length > 0 && (
                <div className="preview-scroll">
                  <h3>Vista previa</h3>
                  {result.pageImages.map((src, i) => (
                    <img key={i} className="pdf-page-preview" src={src} alt={`Página ${i + 1}`} />
                  ))}
                </div>
              )}
              {result.texts.map((t, i) => (
                <details key={i} className="page-text">
                  <summary>Página {i + 1}</summary>
                  <p>{t}</p>
                </details>
              ))}
            </section>
          ) : (
            <section className="result">
              <div className="result-head">
                <h2>Imagen traducida</h2>
                <a className="btn primary download" href={result.blobUrl} download={result.downloadName} onClick={saveWithPicker}>
                  Guardar imagen traducida
                </a>
              </div>
              <p className="muted">
                El texto traducido se aplicó conservando el formato original ({formatBytes(result.outputBytes)}).
              </p>
              <img className="preview" src={result.blobUrl} alt="Imagen traducida" />
            </section>
          ))}
      </main>
      <footer className="footer">
        <span className="footer-text">
          PDF Image Translator {APP_VERSION} · Código abierto —{' '}
          <a href="https://github.com/rserrano285-svg/RS-PDF-Image-Translator-Windows" target="_blank" rel="noopener noreferrer">
            Repositorio en GitHub
          </a>
        </span>
        <span className="footer-text">
          ¿Te sirve?{' '}
          <a href="https://paypal.me/rene285serrano" target="_blank" rel="noopener noreferrer">
            Donar / Apoyar El Proyecto ♥
          </a>
        </span>
      </footer>
    </div>
  );
}
