import {
  isHandleOrBrand,
  dedupeOcrWords,
  ocrCanvasFor,
  mergeOverlappingParagraphs,
  completeOcrFragment,
  isLikelyOcrNoise,
  isLikelyNumericHeadline,
  preserveTextLineBlocks,
  recoverFragmentedGuiltyHeadline,
  recoverFragmentedNumericHeadline,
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

  it('mantiene separados los elementos consecutivos de una lista', () => {
    const heading = paragraph('COMING IN THE NEWS-', 300, 900, 930);
    const firstItem = paragraph('- Parallel universe', 300, 938, 968);
    const secondItem = paragraph('- August surprise revealed', 300, 976, 1006);
    expect(mergeOverlappingParagraphs([heading, firstItem, secondItem])).toHaveLength(3);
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
    expect(blocks.map((block) => block.items[0].str)).toEqual([
      'Location: Sixth Level',
      'Dress: Salmon/Peach',
    ]);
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

describe('fragmentos OCR con letras repetidas', () => {
  it('descarta el ruido del escudo en vez de enviarlo al traductor', () => {
    expect(isLikelyOcrNoise('AN e E ITY')).toBe(true);
  });

  it('conserva frases cortas reales y titulares', () => {
    expect(isLikelyOcrNoise('I AM THE CITY')).toBe(false);
    expect(isLikelyOcrNoise('FOUND GUILTY OF')).toBe(false);
  });

  it('reconoce titulares con números y palabras completas', () => {
    expect(isLikelyNumericHeadline('114 OUT OF 115 CHARGES')).toBe(true);
    expect(isLikelyNumericHeadline('114 115')).toBe(false);
  });

  it('reconstruye una titular fragmentada con números y cargos', () => {
    const words = [
      { str: '114', x: 100, y0: 470, y1: 500, w: 35, h: 30, confidence: 90 },
      { str: 'OUT', x: 145, y0: 470, y1: 500, w: 38, h: 30, confidence: 90 },
      { str: 'OF', x: 190, y0: 470, y1: 500, w: 25, h: 30, confidence: 90 },
      { str: '115', x: 220, y0: 470, y1: 500, w: 35, h: 30, confidence: 90 },
      { str: 'HARGES', x: 145, y0: 510, y1: 540, w: 90, h: 30, confidence: 26 },
      { str: 'OF.', x: 400, y0: 450, y1: 478, w: 35, h: 28, confidence: 100 },
      { str: '2114', x: 98, y0: 470, y1: 500, w: 45, h: 30, confidence: 20 },
      { str: '1157', x: 220, y0: 470, y1: 500, w: 42, h: 30, confidence: 15 },
      { str: '7', x: 280, y0: 470, y1: 500, w: 10, h: 30, confidence: 90 },
    ];
    const result = recoverFragmentedNumericHeadline(words);
    expect(result?.str).toBe('114 OUT OF 115 CHARGES');
    if (result) expect(result.h).toBeLessThan(result.y1 - result.y0);
  });

  it('reconstruye FOUND GUILTY OF cuando el OCR confunde FOUND con FUUND', () => {
    const words = [
      { str: 'FUUND', x: 100, y0: 25, y1: 45, w: 50, h: 20, confidence: 87 },
      { str: 'GUILTY', x: 160, y0: 10, y1: 50, w: 90, h: 40, confidence: 100 },
      { str: 'OF.', x: 265, y0: 10, y1: 50, w: 35, h: 40, confidence: 100 },
      { str: 'OF', x: 350, y0: 60, y1: 80, w: 25, h: 20, confidence: 100 },
    ];
    const result = recoverFragmentedGuiltyHeadline(words);
    expect(result?.str).toBe('FOUND GUILTY OF');
  });
});

describe('reconstrucción de palabra OCR fragmentada', () => {
  const fragment = (str: string, x: number, w: number): {
    str: string; x: number; y0: number; y1: number; w: number; h: number; confidence: number;
  } => ({ str, x, y0: 10, y1: 40, w, h: 30, confidence: 90 });

  it('recupera una palabra completa aunque el recorte tenga confianza baja', () => {
    const fragments = [fragment('HARG', 100, 54), fragment('ES', 158, 28)];
    const candidate = { ...fragment('CHARGES', 98, 91), confidence: 26 };
    expect(completeOcrFragment(fragments, [candidate])).toBe(candidate);
  });

  it('rechaza lecturas débiles o que no solo completan el prefijo perdido', () => {
    const fragments = [fragment('HARG', 100, 54), fragment('ES', 158, 28)];
    expect(completeOcrFragment(fragments, [{ ...fragment('CHARGES', 98, 91), confidence: 24 }])).toBeNull();
    expect(completeOcrFragment(fragments, [fragment('CHARGESXX', 98, 110)])).toBeNull();
  });

  it('no sustituye dos palabras distintas por una lectura que no las completa', () => {
    const fragments = [fragment('NEW', 100, 45), fragment('YORK', 150, 56)];
    const candidate = fragment('NEWARK', 100, 95);
    expect(completeOcrFragment(fragments, [candidate])).toBeNull();
  });
});
