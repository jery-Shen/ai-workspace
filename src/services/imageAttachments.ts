import type { ClipboardEvent } from 'react';

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const maxImages = 4;
const maxImageBytes = 4 * 1024 * 1024;

export interface ImageDraft { files: File[]; error?: string; }
export const emptyDraft: ImageDraft = { files: [] };

export function addFiles(draft: ImageDraft, incoming: File[]): ImageDraft {
  const files = [...draft.files, ...incoming];
  if (incoming.some((file) => !imageTypes.has(file.type))) return { ...draft, error: '仅支持 PNG、JPEG 或 WebP 图片。' };
  if (files.length > maxImages) return { ...draft, error: '每轮最多添加 4 张图片。' };
  if (files.reduce((sum, file) => sum + file.size, 0) > maxImageBytes) return { ...draft, error: '本轮图片合计不能超过 4 MiB。' };
  return { files };
}

export function pasteImages(event: ClipboardEvent<HTMLTextAreaElement>, add: (files: File[]) => void) {
  const { files: pasted, items } = event.clipboardData;
  const files = pasted?.length ? Array.from(pasted).filter((file) => file.type.startsWith('image/'))
    : Array.from(items ?? []).filter((item) => item.type.startsWith('image/')).map((item) => item.getAsFile()).filter((file): file is File => !!file);
  if (!files.length) return;
  event.preventDefault();
  add(files);
}

// Keep drafts as files; encode only the snapshot submitted with this message.
export async function attachments({ files }: ImageDraft) {
  if (!files.length) return {};
  const images = await Promise.all(files.map((file) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  })));
  return { images };
}
