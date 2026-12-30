import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  AppContextMenu,
  ConfirmDialog,
  Dialog,
  DialogContent,
  FridaySelect,
  acquireScrollLock,
  getActiveScrollLockCount,
  getOverlayStackSnapshot,
  restoreFocusSafely,
  useContextMenu,
} from '@/shared/ui';
import { __resetImeGuardForTests } from '@/shared/ui/imeGuard';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

beforeEach(() => {
  __resetImeGuardForTests();
  __resetOverlayStackForTests();
  document.body.style.overflow = '';
});

afterEach(() => {
  cleanup();
  __resetImeGuardForTests();
  __resetOverlayStackForTests();
  document.body.style.overflow = '';
  vi.restoreAllMocks();
});

describe('overlayStack + Dialog / ContextMenu / FridaySelect integration', () => {
  test('LIFO Escape closes ConfirmDialog before parent Dialog, and ref-counted body scroll lock persists until the last dialog closes', () => {
    document.body.style.overflow = 'auto';

    function NestedDialogsHarness() {
      const [outerOpen, setOuterOpen] = useState(true);
      const [innerOpen, setInnerOpen] = useState(true);
      return (
        <div>
          <Dialog open={outerOpen} onOpenChange={setOuterOpen}>
            <DialogContent data-testid="outer-dialog">
              <button type="button">Outer Action</button>
            </DialogContent>
          </Dialog>
          <ConfirmDialog
            open={innerOpen}
            onOpenChange={setInnerOpen}
            title="确认操作"
            onConfirm={vi.fn()}
            testId="inner-confirm"
          />
        </div>
      );
    }

    render(<NestedDialogsHarness />);
    expect(screen.getByTestId('outer-dialog')).toBeTruthy();
    expect(screen.getByTestId('inner-confirm')).toBeTruthy();
    expect(getActiveScrollLockCount()).toBe(2);
    expect(document.body.style.overflow).toBe('hidden');

    // First Escape closes ONLY the topmost ConfirmDialog.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('inner-confirm')).toBeNull();
    expect(screen.getByTestId('outer-dialog')).toBeTruthy();
    expect(getActiveScrollLockCount()).toBe(1);
    expect(document.body.style.overflow).toBe('hidden');

    // Second Escape closes the outer Dialog and restores original body overflow ('auto').
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('outer-dialog')).toBeNull();
    expect(getActiveScrollLockCount()).toBe(0);
    expect(document.body.style.overflow).toBe('auto');
  });

  test('out-of-order scroll lock release and double-release never leak or prematurely unlock body overflow', () => {
    document.body.style.overflow = 'scroll';
    const releaseA = acquireScrollLock('lock-a');
    const releaseB = acquireScrollLock('lock-b');
    expect(getActiveScrollLockCount()).toBe(2);
    expect(document.body.style.overflow).toBe('hidden');

    // Out-of-order: release A first, then double-release A -> still locked by B.
    releaseA();
    releaseA();
    expect(getActiveScrollLockCount()).toBe(1);
    expect(document.body.style.overflow).toBe('hidden');

    // Release B -> restores original 'scroll'.
    releaseB();
    expect(getActiveScrollLockCount()).toBe(0);
    expect(document.body.style.overflow).toBe('scroll');
  });

  test('Dialog + FridaySelect closes FridaySelect on first Escape (returning focus with preventScroll) and Dialog on second Escape', () => {
    function DialogWithSelect() {
      const [dialogOpen, setDialogOpen] = useState(true);
      const [val, setVal] = useState('a');
      return (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent data-testid="select-dialog">
            <FridaySelect
              value={val}
              onChange={setVal}
              options={[
                { value: 'a', label: '选项 A' },
                { value: 'b', label: '选项 B' },
              ]}
              data-testid="nested-select"
            />
          </DialogContent>
        </Dialog>
      );
    }

    render(<DialogWithSelect />);
    const trigger = screen.getByTestId('nested-select');
    const focusSpy = vi.spyOn(trigger, 'focus');

    fireEvent.click(trigger);
    expect(screen.getByTestId('nested-select-menu')).toBeTruthy();
    expect(getOverlayStackSnapshot().map((entry) => entry.kind)).toEqual(['dialog', 'select']);

    // First Escape closes ONLY FridaySelect and restores focus with preventScroll: true.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('nested-select-menu')).toBeNull();
    expect(screen.getByTestId('select-dialog')).toBeTruthy();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Second Escape closes the Dialog.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('select-dialog')).toBeNull();
  });

  test('ConfirmDialog while loading absorbs Escape and does not leak to parent Dialog underneath', () => {
    const outerChange = vi.fn();
    const innerChange = vi.fn();

    render(
      <div>
        <Dialog open onOpenChange={outerChange}>
          <DialogContent data-testid="parent-dialog">
            <button type="button">Parent</button>
          </DialogContent>
        </Dialog>
        <ConfirmDialog
          open
          loading
          onOpenChange={innerChange}
          title="提交中"
          onConfirm={vi.fn()}
          testId="loading-confirm"
        />
      </div>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(innerChange).not.toHaveBeenCalled();
    expect(outerChange).not.toHaveBeenCalled();
  });

  test('opening a second context menu mutually excludes the first without self-closing on reposition', () => {
    function DualMenusHarness() {
      const menuA = useContextMenu<string>();
      const menuB = useContextMenu<string>();
      return (
        <div>
          <div data-testid="area-a" onContextMenu={(e) => menuA.open(e, 'a')}>A</div>
          <div data-testid="area-b" onContextMenu={(e) => menuB.open(e, 'b')}>B</div>
          <AppContextMenu
            anchor={menuA.state?.anchor ?? null}
            items={menuA.state ? [{ id: 'a1', label: '菜单 A', onSelect: vi.fn() }] : []}
            onClose={menuA.close}
            testId="menu-a"
          />
          <AppContextMenu
            anchor={menuB.state?.anchor ?? null}
            items={menuB.state ? [{ id: 'b1', label: '菜单 B', onSelect: vi.fn() }] : []}
            onClose={menuB.close}
            testId="menu-b"
          />
        </div>
      );
    }

    render(<DualMenusHarness />);

    // Open menu A.
    fireEvent.contextMenu(screen.getByTestId('area-a'), { clientX: 20, clientY: 20 });
    expect(screen.getByTestId('menu-a')).toBeTruthy();
    expect(screen.queryByTestId('menu-b')).toBeNull();

    // Re-open menu A at a new position -> stays open without self-closing.
    fireEvent.contextMenu(screen.getByTestId('area-a'), { clientX: 80, clientY: 80 });
    expect(screen.getByTestId('menu-a')).toBeTruthy();

    // Open menu B -> menu A closes immediately, only menu B stays open.
    fireEvent.contextMenu(screen.getByTestId('area-b'), { clientX: 120, clientY: 120 });
    expect(screen.queryByTestId('menu-a')).toBeNull();
    expect(screen.getByTestId('menu-b')).toBeTruthy();
  });

  test('Escape during active IME composition does NOT close the topmost Dialog', () => {
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent data-testid="ime-dialog">
          <input data-testid="ime-input" />
        </DialogContent>
      </Dialog>,
    );

    const input = screen.getByTestId('ime-input');
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('restoreFocusSafely checks isConnected, passes preventScroll: true, and skips detached elements', () => {
    const connectedBtn = document.createElement('button');
    const detachedBtn = document.createElement('button');
    document.body.appendChild(connectedBtn);

    const detachedFocusSpy = vi.spyOn(detachedBtn, 'focus');
    const connectedFocusSpy = vi.spyOn(connectedBtn, 'focus');

    // Primary is detached -> skips detached and focuses connected fallback with preventScroll: true.
    const restored = restoreFocusSafely(detachedBtn, connectedBtn);
    expect(restored).toBe(true);
    expect(detachedFocusSpy).not.toHaveBeenCalled();
    expect(connectedFocusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Both detached -> returns false safely without throwing.
    connectedBtn.remove();
    expect(restoreFocusSafely(detachedBtn, connectedBtn)).toBe(false);
  });

  test('bare data-escape-layer underlying drawer never blocks Dialog Escape, while unmanaged friday-select still yields first', () => {
    const onDialogOpenChange = vi.fn();
    render(
      <>
        <div data-escape-layer="" data-testid="underlying-drawer" />
        <Dialog open onOpenChange={onDialogOpenChange}>
          <DialogContent data-testid="top-dialog">
            <button type="button">Close me</button>
          </DialogContent>
        </Dialog>
      </>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialogOpenChange).toHaveBeenCalledWith(false);

    cleanup();

    // Unmanaged inline friday-select popover inside Dialog still receives Escape before Dialog.
    const onDialogWithPopoverChange = vi.fn();
    render(
      <Dialog open onOpenChange={onDialogWithPopoverChange}>
        <DialogContent data-testid="dialog-with-legacy-popover">
          <div data-escape-layer="friday-select" data-testid="legacy-popover" />
        </DialogContent>
      </Dialog>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialogWithPopoverChange).not.toHaveBeenCalled();
  });

  test('controlled AppContextMenu superseded by another AppContextMenu does not steal focus away from the new menu', () => {
    function ControlledDualMenusHarness() {
      const [anchorA, setAnchorA] = useState<{ x: number; y: number } | null>(null);
      const [anchorB, setAnchorB] = useState<{ x: number; y: number } | null>(null);
      return (
        <div>
          <button type="button" data-testid="trigger-a" onClick={() => setAnchorA({ x: 20, y: 20 })}>
            Open A
          </button>
          <button type="button" data-testid="trigger-b" onClick={() => setAnchorB({ x: 80, y: 80 })}>
            Open B
          </button>
          <AppContextMenu
            anchor={anchorA}
            items={[{ id: 'a1', label: 'A1', onSelect: vi.fn() }]}
            onClose={() => setAnchorA(null)}
            testId="controlled-menu-a"
          />
          <AppContextMenu
            anchor={anchorB}
            items={[{ id: 'b1', label: 'B1', onSelect: vi.fn() }]}
            onClose={() => setAnchorB(null)}
            testId="controlled-menu-b"
          />
        </div>
      );
    }

    render(<ControlledDualMenusHarness />);
    const triggerA = screen.getByTestId('trigger-a');
    triggerA.focus();
    fireEvent.click(triggerA);
    expect(screen.getByTestId('controlled-menu-a')).toBeTruthy();

    // Opening controlled menu B supersedes menu A -> menu A closes WITHOUT stealing focus back to triggerA!
    fireEvent.click(screen.getByTestId('trigger-b'));
    expect(screen.queryByTestId('controlled-menu-a')).toBeNull();
    const menuB = screen.getByTestId('controlled-menu-b');
    expect(document.activeElement).toBe(menuB);
  });
});
