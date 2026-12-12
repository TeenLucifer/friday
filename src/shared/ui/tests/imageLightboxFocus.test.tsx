import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test } from 'vitest';

import { ImageLightboxModal, type LightboxImageItem } from '@/shared/ui';

const GALLERY: LightboxImageItem[] = [
  { src: 'blob:img-40', filename: 'img-40.png' },
  { src: 'blob:img-41', filename: 'img-41.png' },
  { src: 'blob:img-42', filename: 'img-42.png' },
];

function TerminalWithLightboxHarness({
  onTerminalKeyDown,
  onTerminalPaste,
}: {
  onTerminalKeyDown: (key: string) => void;
  onTerminalPaste: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div>
      <textarea
        data-testid="xterm-helper-textarea"
        className="xterm-helper-textarea"
        aria-label="Terminal input"
        onKeyDown={(e) => onTerminalKeyDown(e.key)}
        onPaste={(e) => onTerminalPaste(e.clipboardData?.getData('text/plain') ?? '')}
      />
      <button type="button" data-testid="open-lightbox-btn" onClick={() => setOpen(true)}>
        Open
      </button>
      {open && (
        <ImageLightboxModal
          items={GALLERY}
          initialIndex={1}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe('ImageLightboxModal focus management, Tab trap & terminal input isolation', () => {
  test('claims focus from xterm-helper-textarea, blocks Arrow/Escape/Ctrl/paste leaks, traps Tab, and restores focus on close', () => {
    const leakedKeys: string[] = [];
    const leakedPastes: string[] = [];

    render(
      <TerminalWithLightboxHarness
        onTerminalKeyDown={(key) => leakedKeys.push(key)}
        onTerminalPaste={(text) => leakedPastes.push(text)}
      />,
    );

    const xtermInput = screen.getByTestId('xterm-helper-textarea') as HTMLTextAreaElement;
    xtermInput.focus();
    expect(document.activeElement).toBe(xtermInput);

    // 1. Open lightbox while xterm-helper-textarea holds focus -> lightbox claims focus immediately.
    fireEvent.click(screen.getByTestId('open-lightbox-btn'));
    const lightbox = screen.getByTestId('group-chat-image-lightbox');
    expect(lightbox.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(xtermInput);
    expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('2 / 3');

    // 2. Stray focus attempt back to xterm-helper-textarea is pulled back into the lightbox.
    act(() => {
      xtermInput.focus();
    });
    expect(lightbox.contains(document.activeElement)).toBe(true);

    // 3. ArrowRight / ArrowLeft navigate images and NEVER leak to xterm-helper-textarea.
    act(() => {
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('3 / 3');
    expect(screen.getByTestId('image-lightbox-img').getAttribute('alt')).toBe('img-42.png');
    expect(leakedKeys).toEqual([]);

    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
      );
    });
    expect(screen.getByTestId('image-lightbox-counter').textContent).toBe('2 / 3');
    expect(leakedKeys).toEqual([]);

    // 4. Tab and Shift+Tab cycle strictly inside the lightbox and never escape.
    for (let i = 0; i < 15; i += 1) {
      act(() => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
        );
      });
      expect(lightbox.contains(document.activeElement)).toBe(true);
    }
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(lightbox.contains(document.activeElement)).toBe(true);

    // 5. Ctrl+C, plain typing, Cmd+V, and native paste events NEVER leak into xterm.
    act(() => {
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true, cancelable: true }));
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { getData: () => 'rm -rf /tmp/nope\n' },
      });
      xtermInput.dispatchEvent(pasteEvent);
    });
    expect(leakedKeys).toEqual([]);
    expect(leakedPastes).toEqual([]);

    // 6. Escape closes lightbox with ZERO leak to xterm and restores focus to xterm-helper-textarea.
    act(() => {
      xtermInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(screen.queryByTestId('group-chat-image-lightbox')).toBeNull();
    expect(leakedKeys).toEqual([]);
    expect(document.activeElement).toBe(xtermInput);
  });
});
