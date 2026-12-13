import fs from 'node:fs';
import path from 'node:path';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { ConfirmDialog, Dialog, DialogContent } from '@/shared/ui';

afterEach(() => {
  cleanup();
});

describe('Dialog & ConfirmDialog viewport centering under normal and reduced motion', () => {
  test('centers via flex wrapper without relying on translate(-50%,-50%) and keeps GBA modal & step-enter classes', () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="删除消息"
        description="确认删除这条消息？"
        confirmLabel="确认删除"
        danger
        onConfirm={vi.fn()}
        testId="mobile-delete-confirm"
      />,
    );

    const dialog = screen.getByTestId('mobile-delete-confirm');
    const wrapper = dialog.parentElement;
    expect(wrapper).toBeTruthy();
    expect(wrapper?.className).toContain('fixed inset-0');
    expect(wrapper?.className).toContain('z-[9920]');
    expect(wrapper?.className).not.toContain('z-[1000]');
    expect(wrapper?.className).toContain('flex');
    expect(wrapper?.className).toContain('items-center');
    expect(wrapper?.className).toContain('justify-center');
    expect(wrapper?.className).toContain('p-4');

    // Dialog itself must not rely on fragile left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2
    expect(dialog.className).not.toContain('left-1/2');
    expect(dialog.className).not.toContain('-translate-x-1/2');
    expect(dialog.className).not.toContain('-translate-y-1/2');
    expect(dialog.className).toContain('friday-gba-modal');
    expect(dialog.className).toContain('friday-gba-step-enter');
  });

  test('DialogContent defaults to z-[9910] above companion terminal (z-[9450]) and ConfirmDialog sits at z-[9920]', () => {
    render(
      <Dialog open onOpenChange={vi.fn()}>
        <DialogContent data-testid="plain-dialog">
          <div>Command Palette</div>
        </DialogContent>
      </Dialog>,
    );

    const plainWrapper = screen.getByTestId('plain-dialog').parentElement;
    expect(plainWrapper?.className).toContain('z-[9910]');
    expect(plainWrapper?.className).not.toContain('z-50');
  });

  test('index.css reduced-motion and popin/cursor keyframes never clobber positioning transform', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');

    const mediaGbaReducedBlock = css.match(
      /html:not\(\[data-reduced-motion='false'\]\)\s+\.friday-gba-cursor[\s\S]*?\}/,
    )?.[0];
    expect(mediaGbaReducedBlock).toBeTruthy();
    expect(mediaGbaReducedBlock).toContain('animation: none !important');
    expect(mediaGbaReducedBlock).not.toContain('transform: none');

    const userReducedBlock = css.match(
      /html\.friday-reduced-motion\s+\.friday-gba-cursor[\s\S]*?\}/,
    )?.[0];
    expect(userReducedBlock).toBeTruthy();
    expect(userReducedBlock).toContain('animation: none !important');
    expect(userReducedBlock).not.toContain('transform: none');

    const popinBlock = css.match(/@keyframes friday-gba-popin\s*\{[\s\S]*?\n\s*\}/)?.[0];
    expect(popinBlock).toBeTruthy();
    expect(popinBlock).not.toContain('transform:');
    expect(popinBlock).toContain('scale:');

    const cursorTickBlock = css.match(/@keyframes friday-gba-cursor-tick\s*\{[\s\S]*?\n\s*\}/)?.[0];
    expect(cursorTickBlock).toBeTruthy();
    expect(cursorTickBlock).not.toContain('transform:');
    expect(cursorTickBlock).toContain('translate:');
  });
});
