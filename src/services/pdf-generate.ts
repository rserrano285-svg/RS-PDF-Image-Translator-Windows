import { PDFDocument, StandardFonts, rgb, type PDFFont, type RGB } from 'pdf-lib';
import type { PdfEraseRect } from './pdf-render';

export interface TranslatedPdfBlock {
  str: string;
  /** Coordenada X inicial desde la izquierda (puntos). */
  x: number;
  /** Coordenada Y superior desde arriba (puntos). */
  yTop: number;
  /** Ancho original. */
  width: number;
  /** Ancho máximo disponible antes de invadir otro elemento. */
  maxWidth: number;
  /** Altura original del bloque. */
  height: number;
  /** Altura máxima permitida sin pisar el bloque de abajo. */
  maxHeight: number;
  /** Tamaño de fuente original aproximado (puntos). */
  fontSize: number;
  /** Número de líneas originales. */
  lineCount: number;
  /** Rectángulos exactos de cada línea original a ocultar. */
  eraseRects: PdfEraseRect[];
  /** Color de fondo (hex). */
  background: string;
  /** Color del texto (hex). */
  color: string;
  bold?: boolean;
  italic?: boolean;
  serif?: boolean;
  mono?: boolean;
  align?: 'left' | 'center';
}

export interface TranslatedPdfPage {
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  blocks: TranslatedPdfBlock[];
}

function hexToRgb(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return rgb(0.07, 0.07, 0.07);
  const v = parseInt(m[1], 16);
  return rgb(((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255);
}

function luminanceHex(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return 1;
  const v = parseInt(m[1], 16);
  const r = (v >> 16) & 255;
  const g = (v >> 8) & 255;
  const b = v & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** Verifica si el texto puede codificarse en WinAnsi (fuentes estándar vectoriales). */
function canEncodeWithFont(font: PDFFont, text: string): boolean {
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Sanitiza caracteres invisibles o tipográficos raros para WinAnsi. */
function normalizeForPdf(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/—/g, '—')
    .replace(/–/g, '–')
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ajusta un párrafo traducido dentro del rectángulo (maxWidth × maxHeight). */
export function fitVectorLines(
  text: string,
  measureWidth: (s: string, size: number) => number,
  maxWidth: number,
  maxHeight: number,
  baseSize: number,
  lineHeightRatio = 1.18
): { lines: string[]; size: number } {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return { lines: [], size: baseSize };

  const wrap = (size: number): string[] => {
    const rows: string[] = [];
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (current && measureWidth(candidate, size) > maxWidth) {
        rows.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    if (current) rows.push(current);
    return rows;
  };

  let size = Math.max(5.5, baseSize);
  let lines = wrap(size);
  const fits = (s: number, ls: string[]) =>
    ls.length * s * lineHeightRatio <= maxHeight && ls.every((l) => measureWidth(l, s) <= maxWidth + 0.5);

  if (fits(size, lines)) return { lines, size };

  // Búsqueda binaria para encontrar el tamaño más grande legible que quepa sin desbordarse.
  let lo = 4.5;
  let hi = size;
  let bestSize = 4.5;
  let bestLines = wrap(4.5);
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate = wrap(mid);
    if (fits(mid, candidate)) {
      bestSize = mid;
      bestLines = candidate;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return { lines: bestLines, size: bestSize };
}

/**
 * Fallback solo para un bloque puntual con caracteres no-WinAnsi (chino, japonés,
 * coreano, árabe, ruso, polaco, turco). El resto de la página permanece 100 % vectorial.
 */
function renderUnicodeBlockImage(
  text: string,
  width: number,
  maxHeight: number,
  fontSize: number,
  colorHex: string,
  bold: boolean,
  italic: boolean,
  align: 'left' | 'center'
): { dataUrl: string; height: number } | null {
  if (typeof document === 'undefined') return null;
  const dpi = 3;
  const w = Math.max(12, Math.ceil(width));
  const h = Math.max(12, Math.ceil(maxHeight));
  const canvas = document.createElement('canvas');
  canvas.width = w * dpi;
  canvas.height = h * dpi;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(dpi, dpi);

  const fontStyle = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}`;
  const measure = (s: string, size: number) => {
    ctx.font = `${fontStyle}${size}px "Segoe UI", Arial, sans-serif`;
    return ctx.measureText(s).width;
  };
  const { lines, size } = fitVectorLines(text, measure, w, h, fontSize, 1.18);
  ctx.font = `${fontStyle}${size}px "Segoe UI", Arial, sans-serif`;
  ctx.fillStyle = colorHex;
  ctx.textBaseline = 'top';
  lines.forEach((line, idx) => {
    const lw = ctx.measureText(line).width;
    const x = align === 'center' ? Math.max(0, (w - lw) / 2) : 0;
    ctx.fillText(line, x, idx * size * 1.18);
  });

  const usedHeight = Math.min(h, Math.max(size * 1.2, lines.length * size * 1.22));
  const dataUrl = canvas.toDataURL('image/png');
  canvas.width = 0;
  canvas.height = 0;
  return { dataUrl, height: usedHeight };
}

interface FontBundle {
  sans: PDFFont;
  sansBold: PDFFont;
  sansItalic: PDFFont;
  sansBoldItalic: PDFFont;
  serif: PDFFont;
  serifBold: PDFFont;
  serifItalic: PDFFont;
  serifBoldItalic: PDFFont;
  mono: PDFFont;
  monoBold: PDFFont;
}

function pickFont(bundle: FontBundle, block: TranslatedPdfBlock): PDFFont {
  if (block.mono) return block.bold ? bundle.monoBold : bundle.mono;
  if (block.serif) {
    if (block.bold && block.italic) return bundle.serifBoldItalic;
    if (block.bold) return bundle.serifBold;
    if (block.italic) return bundle.serifItalic;
    return bundle.serif;
  }
  if (block.bold && block.italic) return bundle.sansBoldItalic;
  if (block.bold) return bundle.sansBold;
  if (block.italic) return bundle.sansItalic;
  return bundle.sans;
}

/**
 * Genera un PDF REAL (vectorial, texto seleccionable/buscable y liviano):
 * modifica el PDF original conservando intactos vectores, tablas, imágenes y enlaces,
 * ocultando solo las líneas traducidas con su color de fondo real y dibujando encima
 * texto vectorial con el peso (normal/negrita), inclinación y tamaño adecuados.
 */
export async function generateVectorPdf(
  sourcePdfBytes: ArrayBuffer,
  pages: TranslatedPdfPage[]
): Promise<Blob> {
  const doc = await PDFDocument.load(sourcePdfBytes.slice(0), { ignoreEncryption: true });

  const bundle: FontBundle = {
    sans: await doc.embedFont(StandardFonts.Helvetica),
    sansBold: await doc.embedFont(StandardFonts.HelveticaBold),
    sansItalic: await doc.embedFont(StandardFonts.HelveticaOblique),
    sansBoldItalic: await doc.embedFont(StandardFonts.HelveticaBoldOblique),
    serif: await doc.embedFont(StandardFonts.TimesRoman),
    serifBold: await doc.embedFont(StandardFonts.TimesRomanBold),
    serifItalic: await doc.embedFont(StandardFonts.TimesRomanItalic),
    serifBoldItalic: await doc.embedFont(StandardFonts.TimesRomanBoldItalic),
    mono: await doc.embedFont(StandardFonts.Courier),
    monoBold: await doc.embedFont(StandardFonts.CourierBold),
  };

  const pdfPages = doc.getPages();

  for (const pageData of pages) {
    const page = pdfPages[pageData.pageIndex];
    if (!page || !pageData.blocks.length) continue;

    // Respetar el origen real del cuadro visible (CropBox / MediaBox).
    const box = page.getCropBox() ?? page.getMediaBox();
    const ox = box.x;
    const oy = box.y;
    const pageH = box.height;

    // 1) Tapar primero todas las líneas originales de los bloques que sí cambiaron.
    for (const block of pageData.blocks) {
      const bg = hexToRgb(block.background || '#ffffff');
      const rects = block.eraseRects.length
        ? block.eraseRects
        : [{ x: block.x - 1, yTop: block.yTop - 1, width: block.width + 2, height: block.height + 2 }];
      for (const r of rects) {
        page.drawRectangle({
          x: ox + r.x,
          y: oy + pageH - (r.yTop + r.height),
          width: r.width,
          height: r.height,
          color: bg,
          borderWidth: 0,
        });
      }
    }

    // 2) Dibujar cada traducción en texto vectorial real (o tira PNG solo si no cabe en WinAnsi).
    for (const block of pageData.blocks) {
      const text = normalizeForPdf(block.str);
      if (!text) continue;

      const font = pickFont(bundle, block);
      const colorHex = block.color || (luminanceHex(block.background) < 0.5 ? '#ffffff' : '#111111');
      const color = hexToRgb(colorHex);
      const maxWidth = Math.max(12, block.maxWidth);
      const maxHeight = Math.max(block.fontSize * 1.25, block.maxHeight);

      if (canEncodeWithFont(font, text)) {
        const lineHeightRatio = 1.18;
        const { lines, size } = fitVectorLines(
          text,
          (s, sz) => font.widthOfTextAtSize(s, sz),
          maxWidth,
          maxHeight,
          Math.max(5.5, block.fontSize),
          lineHeightRatio
        );
        const lineH = size * lineHeightRatio;
        lines.forEach((line, index) => {
          const lineW = font.widthOfTextAtSize(line, size);
          const x = block.align === 'center' ? ox + block.x + Math.max(0, (maxWidth - lineW) / 2) : ox + block.x;
          // En pdf-lib y es la línea base desde abajo.
          const yBaseline = oy + pageH - block.yTop - size * 0.88 - index * lineH;
          if (yBaseline < oy + 1) return;
          page.drawText(line, { x, y: yBaseline, size, font, color });
        });
      } else {
        const rendered = renderUnicodeBlockImage(
          text,
          maxWidth,
          maxHeight,
          Math.max(5.5, block.fontSize),
          colorHex,
          !!block.bold,
          !!block.italic,
          block.align ?? 'left'
        );
        if (rendered) {
          const png = await doc.embedPng(rendered.dataUrl);
          page.drawImage(png, {
            x: ox + block.x,
            y: oy + pageH - block.yTop - maxHeight,
            width: maxWidth,
            height: maxHeight,
          });
        }
      }
    }
  }

  const bytes = await doc.save();
  return new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
}
