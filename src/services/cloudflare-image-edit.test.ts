import { extractCloudflareImage } from './cloudflare-image-edit';

describe('respuesta de Cloudflare Workers AI', () => {
  it('extrae la imagen de result.image', () => {
    expect(extractCloudflareImage({ success: true, result: { image: 'ABC123' } })).toBe('ABC123');
  });

  it('devuelve null si no hay imagen', () => {
    expect(extractCloudflareImage({ success: false, result: {} })).toBeNull();
  });
});
