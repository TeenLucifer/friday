import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { useTranslation } from 'react-i18next';

import { api, readApiErrorMessage } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';

type UseShellImagesOptions = {
  containerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  enabled: boolean;
  provider?: LLMProvider;
  nodeId?: string;
};

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_COUNT = 5;

function formatPastedPath(filePath: string, provider?: LLMProvider): string {
  // AGY CLI parses @path file mentions natively (Windows ConPTY strips bracketed paste for quoted image paths).
  if (provider === 'agy') {
    return /\s/.test(filePath) ? `@"${filePath.replace(/"/g, '\\"')}" ` : `@${filePath} `;
  }
  // Quote without JSON.stringify so Windows backslashes are never doubled.
  return `"${filePath.replace(/"/g, '\\"')}" `;
}

function extractImageFiles(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const fromFiles = Array.from(transfer.files || []).filter((file) => IMAGE_MIME_TYPES.has(file.type));
  if (fromFiles.length > 0) return fromFiles;

  // Some browsers/screenshot tools expose pasted PNGs only via DataTransferItemList.
  const fromItems: File[] = [];
  for (const item of Array.from(transfer.items || [])) {
    if (item.kind !== 'file' || !IMAGE_MIME_TYPES.has(item.type)) continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  return fromItems;
}

/** Used by Shell to upload browser clipboard/drop images and paste their remote paths into the native CLI. */
export function useShellImages({ containerRef, terminalRef, wsRef, enabled, provider, nodeId }: UseShellImagesOptions) {
  const { t } = useTranslation('chat');
  // Reports upload progress and actionable errors beside the live terminal.
  const [status, setStatus] = useState({ busy: false, message: '', error: false });
  const uploadingRef = useRef(false);
  const clearStatus = useCallback(() => setStatus({ busy: false, message: '', error: false }), []);

  const uploadImages = useCallback(async (files: File[]) => {
    if (!enabled || !files.length || uploadingRef.current) return;
    const fail = (message: string) => setStatus({ busy: false, message, error: true });
    if (files.length > MAX_IMAGE_COUNT || files.some((file) => file.size > MAX_IMAGE_BYTES)) {
      fail(t('shell.images.limits', { defaultValue: 'Add up to 5 images, no more than 5 MB each.' }));
      return;
    }
    if (files.some((file) => !IMAGE_MIME_TYPES.has(file.type))) {
      fail(t('shell.images.types', { defaultValue: 'Choose PNG, JPEG, GIF, or WebP images.' }));
      return;
    }
    const terminal = terminalRef.current;
    const socket = wsRef.current;
    if (!terminal || !socket || socket.readyState !== WebSocket.OPEN) {
      fail(t('shell.images.connect', { defaultValue: 'Connect the terminal before adding images.' }));
      return;
    }

    uploadingRef.current = true;
    setStatus({ busy: true, message: t('shell.images.uploading', { defaultValue: 'Uploading images…' }), error: false });
    try {
      const body = new FormData();
      files.forEach((file) => body.append('images', file));
      const response = await api.assets.uploadImages(body, nodeId);
      let result: unknown = null;
      try {
        result = await response.json();
      } catch {
        result = null;
      }
      if (!response.ok) throw new Error(readApiErrorMessage(result) || t('shell.images.failed', { defaultValue: 'Image upload failed. Try again.' }));
      const images = result && typeof result === 'object' && 'images' in result ? result.images : null;
      if (!Array.isArray(images) || images.length !== files.length || images.some((image) => !image || typeof image.path !== 'string' || !image.path || /[\r\n\x1b]/.test(image.path))) {
        throw new Error(t('shell.images.incomplete', { defaultValue: 'The upload returned incomplete image paths. Try again.' }));
      }
      // Never deliver an upload to another project/session after navigation.
      if (terminalRef.current !== terminal || wsRef.current !== socket || socket.readyState !== WebSocket.OPEN || terminal.options?.disableStdin) {
        throw new Error(t('shell.images.changed', { defaultValue: 'The terminal changed during upload. Add the images again.' }));
      }
      // xterm applies the CLI's bracketed-paste mode. Codex recognizes image
      // paths as attachments; AGY resolves @path file mentions natively.
      for (const image of images) terminal.paste(formatPastedPath(image.path, provider));
      terminal.focus();
      setStatus({ busy: false, message: t('shell.images.added', { defaultValue: '{{count}} image(s) added. Add your instructions, then press Enter to send.', count: images.length }), error: false });
    } catch (error) {
      fail(error instanceof Error ? error.message : t('shell.images.failed', { defaultValue: 'Image upload failed. Try again.' }));
    } finally {
      uploadingRef.current = false;
    }
  }, [enabled, nodeId, provider, t, terminalRef, wsRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;
    const paste = (event: ClipboardEvent) => {
      const files = extractImageFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void uploadImages(files);
    };
    const dragover = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    };
    const drop = (event: DragEvent) => {
      const files = extractImageFiles(event.dataTransfer);
      if (!files.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void uploadImages(files);
    };
    // Capture before xterm's text-only paste listener; ClipboardEvent also
    // supplies screenshots on HTTP LAN pages without navigator.clipboard.
    container.addEventListener('paste', paste, true);
    container.addEventListener('dragover', dragover);
    container.addEventListener('drop', drop, true);
    return () => {
      container.removeEventListener('paste', paste, true);
      container.removeEventListener('dragover', dragover);
      container.removeEventListener('drop', drop, true);
    };
  }, [containerRef, enabled, uploadImages]);

  return { status, clearStatus, uploadImages };
}
