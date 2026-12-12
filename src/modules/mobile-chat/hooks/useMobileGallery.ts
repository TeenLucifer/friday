import { useCallback, useState } from 'react';

import type { LightboxImageItem } from '@/shared/ui';

type MobileGallery = {
  items: LightboxImageItem[];
  initialIndex: number;
};

/**
 * Conversation and search previews share the displayed order and already authenticated
 * thumbnail URLs. Freeze the list on tap so live inserts cannot move the selected image.
 */
export function useMobileGallery() {
  // A single snapshot owns the active viewer until Back or close dismisses it.
  const [gallery, setGallery] = useState<MobileGallery | null>(null);

  const openGallery = useCallback((button: HTMLButtonElement) => {
    const root = button.closest('[data-mobile-gallery]');
    if (!root) return;
    const channel = button.closest<HTMLElement>('[data-media-channel]')?.dataset.mediaChannel;
    if (!channel) return;

    const items: LightboxImageItem[] = [];
    let initialIndex = -1;
    for (const el of Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-gallery-thumb]'))) {
      if (el.closest<HTMLElement>('[data-media-channel]')?.dataset.mediaChannel !== channel) continue;
      const image = el.querySelector('img');
      if (!image?.getAttribute('src')) continue;
      // Identity, not filename or URL, distinguishes repeated posts of the same image.
      if (el === button) initialIndex = items.length;
      items.push({ src: image.src, filename: image.alt || '图片' });
    }
    if (initialIndex >= 0) setGallery({ items, initialIndex });
  }, []);

  const closeGallery = useCallback(() => setGallery(null), []);
  return { gallery, openGallery, closeGallery };
}
