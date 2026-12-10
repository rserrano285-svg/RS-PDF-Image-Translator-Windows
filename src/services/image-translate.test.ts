import {
  isHandleOrBrand,
  dedupeOcrWords,
  ocrCanvasFor,
  mergeOverlappingParagraphs,
  normalizeImageOutputType,
} from './image-translate';

jest.mock('tesseract.js', () => ({ createWorker: jest.fn() }));

describe('deduplicación de detecciones', () => {
  it('elimina palabras repetidas de distintas pasadas de OCR', () => {
    const words = [
      { str: 'Your', x: 10, y0: 10, y1: 30, w: 40, h: 20, confidence: 90 },
      { str: 'Your', x: 11, y0: 11, y1: 30, w: 40, h: 20, confidence: 80 },
      { str: 'consciousness', x: 60, y0: 10, y1: 30, w: 150, h: 20, confidence: 92 },
    ];
    const result = dedupeOcrWords(words);
    expect(result).toHaveLength(2);
    expect(result.map((w) => w.str)).toEqual(['Your', 'consciousness']);
  });
});

describe('bloques que se solapan', () => {
  const paragraph = (str: string, x: number, y0: number, y1: number) => {
    const word = { str, x, y0, y1, w: 200, h: y1 - y0 };
    return {
      items: [word], x, x1: x + word.w, y0, y1, h: word.h, maxH: word.h,
      lines: [{ x, x1: x + word.w }],
    };
  };

  it('une en un solo párrafo dos detecciones encimadas (la frase no se dibuja dos veces)', () => {
    const first = paragraph('you couldve done better', 200, 900, 950);
    const second = paragraph('or taken a different route', 210, 940, 990);
    const result = mergeOverlappingParagraphs([first, second]);
    expect(result).toHaveLength(1);
    expect(result[0].items).toHaveLength(2);
    expect(result[0].y0).toBe(900);
    expect(result[0].y1).toBe(990);
  });

  it('une la frase partida por el OCR entre dos líneas (misma idea, una sola composición)', () => {
    const first = paragraph('You see where', 300, 900, 950);
    const second = paragraph('done better or taken a different', 260, 965, 1015);
    const result = mergeOverlappingParagraphs([first, second]);
    expect(result).toHaveLength(1);
    expect(result[0].items.map((w) => w.str)).toEqual(['You see where', 'done better or taken a different']);
  });

  it('no une dos bloques cuando el primero termina frase', () => {
    const first = paragraph('Ves el crecimiento.', 300, 900, 950);
    const second = paragraph('otra idea', 260, 965, 1015);
    expect(mergeOverlappingParagraphs([first, second])).toHaveLength(2);
  });

  it('no une bloques separados en columnas distintas', () => {
    const left = paragraph('izquierda', 20, 900, 950);
    const right = paragraph('derecha', 700, 900, 950);
    expect(mergeOverlappingParagraphs([left, right])).toHaveLength(2);
  });
});

describe('fuente del OCR secundario', () => {
  it('usa siempre la imagen original inmutable, nunca el canvas ya dibujado', () => {
    const working = { id: 'working' } as never;
    const source = { id: 'source' } as never;
    expect(ocrCanvasFor('secondary', working, source)).toBe(source);
    expect(ocrCanvasFor('primary', working, source)).toBe(working);
  });
});

describe('isHandleOrBrand', () => {
  it('detecta la marca SourceMessages y no la envía al traductor', () => {
    expect(isHandleOrBrand('SourceMessages')).toBe(true);
  });

  it('detecta usuarios y sitios web', () => {
    expect(isHandleOrBrand('@usuario')).toBe(true);
    expect(isHandleOrBrand('sitio.com')).toBe(true);
  });

  it('no marca frases normales como marcas', () => {
    expect(isHandleOrBrand('Your consciousness is expanding')).toBe(false);
  });
});

describe('formato de salida de imágenes', () => {
  it('conserva JPEG y WebP soportados', () => {
    expect(normalizeImageOutputType('image/jpeg')).toBe('image/jpeg');
    expect(normalizeImageOutputType('image/jpg')).toBe('image/jpeg');
    expect(normalizeImageOutputType('image/webp')).toBe('image/webp');
  });

  it('usa PNG para GIF, BMP u otros formatos que el canvas no puede codificar', () => {
    expect(normalizeImageOutputType('image/gif')).toBe('image/png');
    expect(normalizeImageOutputType('image/bmp')).toBe('image/png');
  });
});
