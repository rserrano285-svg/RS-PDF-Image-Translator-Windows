import { translatedPdfName, translatedImageName } from './output-format';

describe('nombres de archivos traducidos', () => {
  it('siempre devuelve PDF para una entrada PDF', () => {
    expect(translatedPdfName('documento.pdf')).toBe('documento_traducido.pdf');
  });

  it('conserva PNG, JPEG y WebP', () => {
    expect(translatedImageName('grafico.png', 'image/png')).toBe('grafico.png');
    expect(translatedImageName('foto.jpeg', 'image/jpeg')).toBe('foto.jpg');
    expect(translatedImageName('banner.webp', 'image/webp')).toBe('banner.webp');
  });

  it('usa PNG como salida segura para otros formatos', () => {
    expect(translatedImageName('foto.gif', 'image/png')).toBe('foto.png');
  });
});
