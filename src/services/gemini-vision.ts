/** Edición opcional con Gemini: reemplaza el texto de la imagen conservando fondo, tipografía y colores. */

const MODEL = 'gemini-nano-banana-2.1';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1/models/${MODEL}:generateContent`;

const LANG_NAMES: Record<string, string> = {
  es: 'Spanish', en: 'English', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese',
  ru: 'Russian', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', ar: 'Arabic', hi: 'Hindi',
  nl: 'Dutch', pl: 'Polish', tr: 'Turkish', 'auto': 'Spanish',
};

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('No se pudo leer la imagen'));
    reader.readAsDataURL(blob);
  });
}

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo cargar la imagen')); };
    img.src = url;
  });
}

export function extractGeneratedImage(payload: unknown): string | null {
  const parts = (payload as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> })
    ?.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    const inline = (part.inlineData || part.inline_data) as { data?: string } | undefined;
    if (inline?.data) return inline.data;
  }
  return null;
}

export async function translateImageWithGemini(
  blob: Blob,
  from: string,
  to: string,
  apiKey: string
): Promise<{ canvas: HTMLCanvasElement; text: string }> {
  const data = await blobToBase64(blob);
  const language = LANG_NAMES[to] || to;
  const source = from === 'auto' ? 'the original language' : LANG_NAMES[from] || from;
  const prompt =
    `Edit this image: replace EVERY visible text with its translation into ${language}. ` +
    `The original text is in ${source}. Read large stylized, curved and outlined letters too. ` +
    `Keep the exact position, line breaks, font size, font style, colors, alignment and background of each text. ` +
    `Remove the original letters completely, leaving the original background (brush strokes, textures, logos and photos) untouched. ` +
    `Do not change anything that is not text. Do not add boxes, panels or watermarks. Return only the edited image.`;

  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: blob.type || 'image/jpeg', data } }] }],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Gemini respondió ${response.status}: ${detail.slice(0, 180)}`);
  }
  const base64 = extractGeneratedImage(await response.json());
  if (!base64) throw new Error('Gemini no devolvió una imagen editada. Puede que el modelo no esté disponible en tu cuenta.');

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
