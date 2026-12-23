/**
 * Traducción de imágenes con Google Lens (chrome-lens-py) a través del proceso
 * principal de Electron.
 */

import type { Lang } from './translate';

interface ElectronLensApi {
  lensTranslate: (payload: { bytes: Uint8Array; to: Lang }) => Promise<{ bytes: Uint8Array; text: string }>;
}

/**
 * Traduce la imagen completa y devuelve el PNG resultante con el texto dibujado.
 */
export async function translateImageWithLens(
  blob: Blob,
  to: Lang
): Promise<{ blob: Blob; text: string }> {
  const api = (window as unknown as { electronAPI?: ElectronLensApi }).electronAPI;
  if (!api) throw new Error('Google Lens solo está disponible en la aplicación de escritorio.');

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const result = await api.lensTranslate({ bytes, to });
  return {
    blob: new Blob([result.bytes], { type: 'image/png' }),
    text: result.text,
  };
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('No se pudo leer la imagen traducida'));
    reader.readAsDataURL(blob);
  });
}
