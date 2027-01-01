export type Attachment = { name: string; text: string } | { name: string; mimeType: string; data: string };

export async function readAttachment(file: File): Promise<Attachment> {
  const name = file.name;
  if (!file.size) throw new Error('This file is empty.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Choose a file up to 8 MB.');
  if (/^text\/(plain|markdown|csv)$/.test(file.type) || /\.(txt|md|csv)$/i.test(name)) {
    if (file.size > 128 * 1024) throw new Error('Choose a text file up to 128 KB.');
    const text = await file.text();
    if (!text.trim() || text.includes('\0')) throw new Error('Choose a readable text file.');
    return { name, text };
  }
  if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(file.type))
    throw new Error('Choose a photo (JPG, PNG, WebP), PDF, text, Markdown or CSV file.');
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
  return { name, mimeType: file.type, data };
}
