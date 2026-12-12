import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { useMobileGallery } from '@/modules/mobile-chat/hooks/useMobileGallery';

afterEach(cleanup);

it('opens the tapped occurrence, omits other channels, and freezes the gallery during live inserts', () => {
  const { result } = renderHook(useMobileGallery);
  render(
    <section data-mobile-gallery="">
      <div data-media-channel="a">
        <button data-gallery-thumb=""><img src="blob:first" alt="图片 1" /></button>
        <button data-gallery-thumb="">加载中</button>
      </div>
      <div data-media-channel="b">
        <button data-gallery-thumb=""><img src="blob:other" alt="图片 2" /></button>
      </div>
      <div data-media-channel="a">
        <button data-gallery-thumb=""><img src="blob:first" alt="图片 3" /></button>
      </div>
    </section>,
  );
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '图片 3' });
  act(() => result.current.openGallery(button));
  button.remove();
  expect(result.current.gallery).toEqual({
    items: [{ src: 'blob:first', filename: '图片 1' }, { src: 'blob:first', filename: '图片 3' }],
    initialIndex: 1,
  });
  act(() => result.current.closeGallery());
  expect(result.current.gallery).toBeNull();
});
