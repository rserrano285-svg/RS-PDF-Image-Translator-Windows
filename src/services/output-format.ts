export function translatedPdfName(originalName: string): string {
  const dot = originalName.lastIndexOf('.');
  const base = dot > 0 ? originalName.slice(0, dot) : originalName;
  return `${base}_traducido.pdf`;
}

export function translatedImageName(originalName: string, blobType: string): string {
  const dot = originalName.lastIndexOf('.');
  const base = dot > 0 ? originalName.slice(0, dot) : originalName;
  const extension =
    blobType === 'image/jpeg' ? 'jpg'
      : blobType === 'image/webp' ? 'webp'
        : 'png';
  return `${base}.${extension}`;
}
