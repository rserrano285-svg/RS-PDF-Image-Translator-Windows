import { extractGeneratedImage } from './gemini-vision';

describe('respuesta de edición de imagen de Gemini', () => {
  it('extrae la imagen devuelta en inlineData', () => {
    const img = extractGeneratedImage({
      candidates: [{ content: { parts: [{ inlineData: { data: 'ABC123' } }] } }],
    });
    expect(img).toBe('ABC123');
  });

  it('acepta el formato inline_data', () => {
    expect(extractGeneratedImage({ candidates: [{ content: { parts: [{ inline_data: { data: 'XYZ' } }] } }] })).toBe('XYZ');
  });

  it('devuelve null si no hay imagen', () => {
    expect(extractGeneratedImage({ candidates: [{ content: { parts: [{ text: 'sin imagen' }] } }] })).toBeNull();
  });
});
