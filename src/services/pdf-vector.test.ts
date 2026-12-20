import { PDFDocument } from 'pdf-lib';

jest.mock('pdfjs-dist', () => ({
  getDocument: jest.fn(),
  GlobalWorkerOptions: { workerSrc: '' },
}));
jest.mock('tesseract.js', () => ({ createWorker: jest.fn() }));

import { groupLinesIntoParagraphs } from './pdf-render';
import { fitVectorLines, generateVectorPdf } from './pdf-generate';

describe('groupLinesIntoParagraphs', () => {
  const mkLine = (str: string, top: number, left = 40, right = 420, fontSize = 12, bold = false) => ({
    str,
    left,
    right,
    top,
    bottom: top + fontSize + 2,
    baseline: top + fontSize,
    fontSize,
    background: '#ffffff',
    color: '#111111',
    bold,
    italic: false,
    serif: false,
    mono: false,
    maxWidth: 500,
  });

  it('une renglones consecutivos del mismo párrafo para traducir con contexto', () => {
    const blocks = groupLinesIntoParagraphs(
      [mkLine('This is the first line of a', 50), mkLine('longer paragraph in English.', 68)],
      612,
      792
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].str).toBe('This is the first line of a longer paragraph in English.');
    expect(blocks[0].eraseRects).toHaveLength(2);
  });

  it('mantiene separados encabezados en negrita y elementos de lista', () => {
    const blocks = groupLinesIntoParagraphs(
      [
        mkLine('Executive Summary', 50, 40, 220, 18, true),
        mkLine('- First bullet item', 82, 40, 260, 12, false),
        mkLine('- Second bullet item', 100, 40, 280, 12, false),
      ],
      612,
      792
    );
    expect(blocks).toHaveLength(3);
    expect(blocks[0].bold).toBe(true);
    expect(blocks[1].bold).toBe(false);
  });
});

describe('fitVectorLines', () => {
  it('ajusta el tamaño para que el texto quepa dentro del ancho y alto', () => {
    const measure = (s: string, size: number) => s.length * size * 0.55;
    const fitted = fitVectorLines(
      'Esta es una traducción bastante más larga que el texto original en inglés',
      measure,
      140,
      36,
      14
    );
    expect(fitted.lines.length).toBeGreaterThanOrEqual(2);
    expect(fitted.size).toBeLessThanOrEqual(14);
    expect(fitted.lines.length * fitted.size * 1.18).toBeLessThanOrEqual(36.5);
  });
});

describe('generateVectorPdf', () => {
  it('conserva el PDF original como documento vectorial del mismo tamaño sin rasterizar la página', async () => {
    const srcDoc = await PDFDocument.create();
    const page = srcDoc.addPage([612, 792]);
    page.drawText('Hello world from original PDF', { x: 50, y: 720, size: 12 });
    const srcBytes = await srcDoc.save();
    const srcBuffer = srcBytes.buffer.slice(srcBytes.byteOffset, srcBytes.byteOffset + srcBytes.byteLength) as ArrayBuffer;

    const blob = await generateVectorPdf(srcBuffer, [
      {
        pageIndex: 0,
        pageWidth: 612,
        pageHeight: 792,
        blocks: [
          {
            str: 'Hola mundo desde PDF vectorial',
            x: 50,
            yTop: 60,
            width: 180,
            maxWidth: 400,
            height: 14,
            maxHeight: 28,
            fontSize: 12,
            lineCount: 1,
            eraseRects: [{ x: 49, yTop: 59, width: 182, height: 16 }],
            background: '#ffffff',
            color: '#111111',
            bold: false,
          },
        ],
      },
    ]);

    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBeLessThan(20000);

    const readBlob = (b: Blob): Promise<ArrayBuffer> =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(b);
      });

    const outBytes = new Uint8Array(await readBlob(blob));
    const outDoc = await PDFDocument.load(outBytes);
    expect(outDoc.getPageCount()).toBe(1);
    const { width, height } = outDoc.getPage(0).getSize();
    expect(width).toBe(612);
    expect(height).toBe(792);
  });
});
