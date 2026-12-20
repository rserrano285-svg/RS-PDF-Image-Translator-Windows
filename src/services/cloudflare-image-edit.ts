/** Edición de imágenes gratuita con Cloudflare Workers AI (FLUX.2 klein 4B). */

const MODEL = '@cf/black-forest-labs/flux-2-klein-4b';

const LANG_NAMES: Record<string, string> = {
  es: 'Spanish', en: 'English', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
  ru: 'Russian', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', ar: 'Arabic', hi: 'Hindi',
  nl: 'Dutch', pl: 'Polish', tr: 'Turkish', 'auto': 'Spanish',
};

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo cargar la imagen')); };
    img.src = url;
  });
}

/** El modelo exige imágenes de entrada menores de 512 px. */
async function smallInput(blob: Blob): Promise<Blob> {
  const img = await loadImage(blob);
  const side = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height);
  if (side <= 512) return blob;
  const scale = 512 / side;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round((img.naturalWidth || img.width) * scale);
  canvas.height = Math.round((img.naturalHeight || img.height) * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return blob;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo reducir la imagen'))), 'image/png')
  );
}

export function extractCloudflareImage(payload: unknown): string | null {
  const image = (payload as { result?: { image?: string }; success?: boolean })?.result?.image;
  return typeof image === 'string' && image ? image : null;
}

export async function translateImageWithCloudflare(
  blob: Blob,
  from: string,
  to: string,
  token: string,
  accountId: string
): Promise<{ canvas: HTMLCanvasElement; text: string }> {
  const language = LANG_NAMES[to] || to;
  const source = from === 'auto' ? 'the original language' : LANG_NAMES[from] || from;
  const prompt =
    `Edit the provided image (image 0): replace EVERY visible text with its translation into ${language}. ` +
    `Original text language: ${source}. Keep the exact layout, line positions, font style, colors, ` +
    `background, logos and photos unchanged. Only change the words. No boxes or watermarks.`;

  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', await smallInput(blob), 'input.png');
  form.append('width', '1024');
  form.append('height', '1024');

  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${MODEL}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }
  );

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Cloudflare respondió ${response.status}: ${detail.slice(0, 180)}`);
  }
  const base64 = extractCloudflareImage(await response.json());
  if (!base64) throw new Error('Cloudflare no devolvió una imagen editada.');

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const img = await loadImage(new Blob([bytes], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width || 800;
  canvas.height = img.naturalHeight || img.height || 600;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas no disponible');
  ctx.drawImage(img, 0, 0);
  return { canvas, text: `Imagen traducida al ${language}` };
}
