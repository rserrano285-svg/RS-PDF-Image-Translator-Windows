import {
  isHandleOrBrand,
  dedupeOcrWords,
  ocrCanvasFor,
  mergeOverlappingParagraphs,
  isLikelyOcrNoise,
  preserveTextLineBlocks,
  normalizeOcrLines,
  shouldUseLineBlocks,
  normalizeImageOutputType,
  distributeTranslationAcrossSegments,
  recoverFragmentedNumericHeadline,
  recoverFragmentedGuiltyHeadline,
} from './image-translate';

jest.mock('tesseract.js', () => ({ createWorker: jest.fn() }));

describe('recuperación de titulares fragmentados', () => {
  it('reconstruye 114 OUT OF 115 CHARGES', () => {
    const mk = (str: string, x: number) => ({ str, x, y0: 100, y1: 140, w: 40, h: 40, confidence: 80 });
    const result = recoverFragmentedNumericHeadline([
      mk('114', 10), mk('OUT', 60), mk('OF', 120), mk('115', 170), mk('CHARGES', 230),
    ]);
    expect(result?.str).toBe('114 OUT OF 115 CHARGES');
  });

  it('reconstruye FOUND GUILTY OF', () => {
    const mk = (str: string, x: number) => ({ str, x, y0: 50, y1: 80, w: 50, h: 30, confidence: 80 });
    const result = recoverFragmentedGuiltyHeadline([mk('FOUND', 10), mk('GUILTY', 80), mk('OF', 160)]);
    expect(result?.str).toBe('FOUND GUILTY OF');
  });
});

describe('deduplicación de detecciones', () => {
  it('elimina palabras repetidas conservando la de mayor confianza', () => {
    const words = [
      { str: 'Your', x: 10, y0: 10, y1: 30, w: 40, h: 20, confidence: 70 },
      { str: 'Your', x: 11, y0: 11, y1: 30, w: 40, h: 20, confidence: 95 },
      { str: 'consciousness', x: 60, y0: 10, y1: 30, w: 150, h: 20, confidence: 92 },
    ];
    const result = dedupeOcrWords(words);
    expect(result).toHaveLength(2);
    expect(result[0].confidence).toBe(95);
    expect(result.map((w) => w.str)).toEqual(['Your', 'consciousness']);
  });
});

describe('distribución de traducción completa en segmentos de color', () => {
  it('conserva una sola corrida cuando toda la frase tiene un mismo color', () => {
    const white = { r: 255, g: 255, b: 255 };
    const result = distributeTranslationAcrossSegments('Sigue el dinero y la verdad', [{ wordCount: 5, color: white }]);
    expect(result).toHaveLength(1);
    expect(result[0].text).toBe('Sigue el dinero y la verdad');
    expect(result[0].color).toEqual(white);
  });

  it('reparte la frase ya traducida entre amarillo y blanco sin perder contexto', () => {
    const yellow = { r: 255, g: 215, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    const result = distributeTranslationAcrossSegments(
      'EX JUGADOR DE LA NFL AFIRMA QUE LA LIGA ESTÁ AMAÑADA',
      [
        { wordCount: 1, color: yellow },
        { wordCount: 7, color: white },
      ]
    );
    expect(result).toHaveLength(2);
    expect(result[0].color).toEqual(yellow);
    expect(result[1].color).toEqual(white);
    expect(result.map((r) => r.text).join(' ')).toBe('EX JUGADOR DE LA NFL AFIRMA QUE LA LIGA ESTÁ AMAÑADA');
  });
});

describe('bloques que se solapan', () => {
  const paragraph = (str: string, x: number, y0: number, y1: number) => {
    const word = { str, x, y0, y1, w: 200, h: y1 - y0 };
    return {
      items: [word],
      x,
      x1: x + word.w,
      y0,
      y1,
      h: word.h,
      maxH: word.h,
      lines: [{ x, x1: x + word.w }],
    };
  };

  it('une en un solo párrafo dos detecciones encimadas', () => {
    const first = paragraph('you couldve done better', 200, 900, 950);
    const second = paragraph('or taken a different route', 210, 940, 990);
    const result = mergeOverlappingParagraphs([first, second]);
    expect(result).toHaveLength(1);
    expect(result[0].y0).toBe(900);
    expect(result[0].y1).toBe(990);
  });

  it('une frase partida sin puntuación final', () => {
    const first = paragraph('You see where', 300, 900, 950);
    const second = paragraph('done better or taken a different', 260, 965, 1015);
    expect(mergeOverlappingParagraphs([first, second])).toHaveLength(1);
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

  it('conserva el límite entre renglones al preparar texto de un documento', () => {
    const words = [
      { str: 'Location: Sixth Level', x: 20, y0: 100, y1: 120, w: 200, h: 20 },
      { str: 'Dress: Salmon/Peach', x: 20, y0: 124, y1: 144, w: 180, h: 20 },
    ];
    const blocks = preserveTextLineBlocks(words);
    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => block.items[0].str)).toEqual(['Location: Sixth Level', 'Dress: Salmon/Peach']);
  });
});

describe('normalización de líneas de capturas', () => {
  it('detecta capturas con texto denso', () => {
    const lines = Array.from({ length: 15 }, (_, index) => ({
      str: `Text row ${index}`,
      x: 140,
      y0: 50 + index * 58,
      y1: 92 + index * 58,
      w: 500,
      h: 42,
    }));
    expect(shouldUseLineBlocks(lines, 1136)).toBe(true);
    expect(shouldUseLineBlocks(lines.slice(0, 11), 1136)).toBe(false);
    expect(shouldUseLineBlocks(lines.slice(0, 8), 1136, 6)).toBe(true);
  });

  it('ignora ruido del OCR antes del texto para no borrar el logo', () => {
    const [line] = normalizeOcrLines(
      [{ str: '| The FDIC Board of Directors', x: 24, y: 58, w: 667, h: 41 }],
      [
        { str: '|', x: 24, y0: 58, y1: 91, w: 96, h: 33, confidence: 95 },
        { str: 'The', x: 145, y0: 58, y1: 91, w: 71, h: 33, confidence: 95 },
        { str: 'FDIC', x: 232, y0: 60, y1: 91, w: 91, h: 31, confidence: 97 },
        { str: 'Board', x: 338, y0: 58, y1: 91, w: 111, h: 33, confidence: 96 },
        { str: 'of', x: 464, y0: 58, y1: 91, w: 38, h: 33, confidence: 97 },
        { str: 'Directors', x: 516, y0: 59, y1: 91, w: 175, h: 32, confidence: 96 },
      ]
    );
    expect(line.str).toBe('The FDIC Board of Directors');
    expect(line.x).toBe(145);
    expect(line.drawX).toBe(145);
  });
});

describe('fuente del OCR secundario', () => {
  it('usa siempre la imagen original inmutable', () => {
    const working = { id: 'working' } as never;
    const source = { id: 'source' } as never;
    expect(ocrCanvasFor('secondary', working, source)).toBe(source);
    expect(ocrCanvasFor('primary', working, source)).toBe(working);
  });
});

describe('isHandleOrBrand y filtros de ruido', () => {
  it('detecta usuarios, hashtags y sitios web', () => {
    expect(isHandleOrBrand('@usuario')).toBe(true);
    expect(isHandleOrBrand('#noticias')).toBe(true);
    expect(isHandleOrBrand('sitio.com')).toBe(true);
    expect(isHandleOrBrand('https://ejemplo.org')).toBe(true);
  });

  it('no descarta palabras normales o unidas por OCR como si fueran marcas', () => {
    expect(isHandleOrBrand('Your consciousness is expanding')).toBe(false);
    expect(isHandleOrBrand('RuleImplementing')).toBe(false);
  });

  it('descarta fragmentos con letras sueltas repetidas', () => {
    expect(isLikelyOcrNoise('AN e E ITY')).toBe(true);
    expect(isLikelyOcrNoise('U N Y E')).toBe(true);
    expect(isLikelyOcrNoise('Follow the money')).toBe(false);
  });
});

describe('formato de salida de imágenes', () => {
  it('conserva JPEG y WebP soportados', () => {
    expect(normalizeImageOutputType('image/jpeg')).toBe('image/jpeg');
    expect(normalizeImageOutputType('image/jpg')).toBe('image/jpeg');
    expect(normalizeImageOutputType('image/webp')).toBe('image/webp');
  });

  it('usa PNG para GIF, BMP u otros formatos no exportables', () => {
    expect(normalizeImageOutputType('image/gif')).toBe('image/png');
    expect(normalizeImageOutputType('image/bmp')).toBe('image/png');
  });
});
