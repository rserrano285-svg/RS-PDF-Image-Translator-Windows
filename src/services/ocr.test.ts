import { createWorker } from 'tesseract.js';
import { ocrImage, ocrLanguages, terminateOcrWorkers } from './ocr';

jest.mock('tesseract.js', () => ({
  createWorker: jest.fn(),
}));

const mockedCreateWorker = createWorker as jest.MockedFunction<typeof createWorker>;

function fakeWorker() {
  return {
    setParameters: jest.fn().mockResolvedValue(undefined),
    recognize: jest.fn().mockResolvedValue({
      data: { text: 'Hola mundo', blocks: [] },
    }),
    terminate: jest.fn().mockResolvedValue(undefined),
  };
}

describe('ocrLanguages', () => {
  it('usa el idioma de origen indicado en vez de inglés fijo', () => {
    expect(ocrLanguages('es')).toEqual(['spa']);
    expect(ocrLanguages('fr')).toEqual(['fra']);
  });

  it('detecta varios idiomas cuando el origen es automático', () => {
    const langs = ocrLanguages('auto');
    expect(langs.length).toBeGreaterThan(1);
    expect(langs).toContain('eng');
    expect(langs).toContain('spa');
  });
});

describe('ocrImage con pool de workers', () => {
  beforeEach(async () => {
    await terminateOcrWorkers();
    mockedCreateWorker.mockReset();
    mockedCreateWorker.mockImplementation(async () => fakeWorker() as never);
  });

  afterAll(async () => {
    await terminateOcrWorkers();
  });

  it('reutiliza el mismo worker para llamadas consecutivas del mismo idioma', async () => {
    await ocrImage(new Blob(['a'], { type: 'image/png' }), { source: 'es' });
    await ocrImage(new Blob(['b'], { type: 'image/png' }), { source: 'es', psm: '6' });
    expect(mockedCreateWorker).toHaveBeenCalledTimes(1);
    expect(mockedCreateWorker).toHaveBeenCalledWith(['spa']);
  });

  it('crea un worker separado cuando cambia el idioma', async () => {
    await ocrImage(new Blob(['a'], { type: 'image/png' }), { source: 'es' });
    await ocrImage(new Blob(['b'], { type: 'image/png' }), { source: 'auto' });
    expect(mockedCreateWorker).toHaveBeenCalledTimes(2);
    const secondLangs = mockedCreateWorker.mock.calls[1][0] as string[];
    expect(secondLangs.length).toBeGreaterThan(1);
  });
});
