import { clearTranslationCache, detectLanguage, translateLines } from './translate';

describe('translate service', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearTranslationCache();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('detecta español e inglés localmente', () => {
    expect(detectLanguage('This is a report summary with results')).toBe('en');
    expect(detectLanguage('Este es un informe con los resultados')).toBe('es');
  });

  it('no llama a la red cuando origen y destino explícitos coinciden', async () => {
    const out = await translateLines(['Hello world'], 'en', 'en');
    expect(out).toEqual(['Hello world']);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('deduplica líneas repetidas y usa caché en la siguiente llamada', async () => {
    const mockFetch = global.fetch as jest.Mock;
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => [['Hola mundo\nAdiós', 'en']],
    });

    const first = await translateLines(['Hello world', 'Hello world', 'Goodbye'], 'es', 'en');
    expect(first).toEqual(['Hola mundo', 'Hola mundo', 'Adiós']);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const second = await translateLines(['Hello world'], 'es', 'en');
    expect(second).toEqual(['Hola mundo']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('conserva URLs y usuarios intactos dentro de una oración', async () => {
    const mockFetch = global.fetch as jest.Mock;
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => [['Sigue a [[TK0]] en [[TK1]]', 'en']],
    });

    const out = await translateLines(['Follow @openai on example.com'], 'es', 'en');
    expect(out).toEqual(['Sigue a @openai en example.com']);
  });
});
