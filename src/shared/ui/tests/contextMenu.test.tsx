import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  AppContextMenu,
  useContextMenu,
  type ContextMenuItem,
} from '@/shared/ui';

function TestHarness({
  itemsFactory,
  testId = 'test-context-menu',
}: {
  itemsFactory: (data: string) => ContextMenuItem[];
  testId?: string;
}) {
  const menu = useContextMenu<string>();
  return (
    <div>
      <div
        data-testid="target-a"
        onContextMenu={(event) => menu.open(event, 'item-a')}
      >
        Target A
      </div>
      <div data-testid="outside">Outside Area</div>
      <AppContextMenu
        anchor={menu.state?.anchor ?? null}
        items={menu.state ? itemsFactory(menu.state.data) : []}
        onClose={menu.close}
        ariaLabel="测试菜单"
        testId={testId}
      />
    </div>
  );
}

describe('AppContextMenu & useContextMenu', () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
    vi.restoreAllMocks();
  });

  test('opens via right-click in a document.body portal and allows Shift+Right-Click native escape hatch', () => {
    const onCopy = vi.fn();
    render(
      <TestHarness
        itemsFactory={() => [
          { id: 'copy', label: '复制', shortcut: '⌘C', onSelect: onCopy },
        ]}
      />,
    );

    const target = screen.getByTestId('target-a');

    // Shift+Right-Click must NOT preventDefault and must NOT open the custom menu.
    const shiftEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 100,
      clientY: 120,
      shiftKey: true,
    });
    act(() => {
      target.dispatchEvent(shiftEvent);
    });
    expect(shiftEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('test-context-menu')).toBeNull();

    // Normal right-click prevents default and opens menu in document.body portal.
    const normalEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 100,
      clientY: 120,
      shiftKey: false,
    });
    act(() => {
      target.dispatchEvent(normalEvent);
    });
    expect(normalEvent.defaultPrevented).toBe(true);

    const menuEl = screen.getByTestId('test-context-menu');
    expect(menuEl.parentElement).toBe(document.body);
    expect(menuEl.getAttribute('role')).toBe('menu');
    expect(menuEl.getAttribute('aria-label')).toBe('测试菜单');

    // Right-clicking inside the menu itself suppresses native browser context menu.
    const insideContextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      menuEl.dispatchEvent(insideContextEvent);
    });
    expect(insideContextEvent.defaultPrevented).toBe(true);
    expect(screen.getByTestId('test-context-menu')).toBeTruthy();

    fireEvent.click(within(menuEl).getByRole('menuitem', { name: /复制/ }));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('test-context-menu')).toBeNull();
  });

  test('clamps and flips coordinates inside viewport boundaries near bottom-right corner', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'menu') {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 200,
          bottom: 140,
          width: 200,
          height: 140,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    });

    render(
      <AppContextMenu
        anchor={{ x: 380, y: 280 }}
        items={[
          { id: 'a', label: '操作 A', onSelect: vi.fn() },
          { id: 'b', label: '操作 B', onSelect: vi.fn() },
        ]}
        onClose={vi.fn()}
        testId="clamped-menu"
      />,
    );

    const menuEl = screen.getByTestId('clamped-menu');
    const left = parseFloat(menuEl.style.left);
    const top = parseFloat(menuEl.style.top);
    expect(left).toBe(180);
    expect(top).toBe(140);
    expect(left + 200).toBeLessThanOrEqual(400 - 8);
    expect(top + 140).toBeLessThanOrEqual(300 - 8);
  });

  test('supports ArrowDown/ArrowUp/Home/End/Enter skipping separators, labels, and disabled items, and renders danger items with text-destructive', () => {
    const onFirst = vi.fn();
    const onDisabled = vi.fn();
    const onDanger = vi.fn();
    const onClose = vi.fn();

    render(
      <AppContextMenu
        anchor={{ x: 40, y: 40 }}
        items={[
          { type: 'label', id: 'hdr', label: '操作分组' },
          { id: 'first', label: '第一项', onSelect: onFirst },
          { id: 'disabled', label: '禁用项', disabled: true, onSelect: onDisabled },
          { type: 'separator', id: 'sep-1' },
          { id: 'danger', label: '删除项目', danger: true, onSelect: onDanger },
        ]}
        onClose={onClose}
        testId="kbd-menu"
      />,
    );

    const menuEl = screen.getByTestId('kbd-menu');
    const firstBtn = within(menuEl).getByRole('menuitem', { name: '第一项' });
    const disabledBtn = within(menuEl).getByRole('menuitem', { name: '禁用项' });
    const dangerBtn = within(menuEl).getByRole('menuitem', { name: '删除项目' });

    expect((disabledBtn as HTMLButtonElement).disabled).toBe(true);
    expect(dangerBtn.className).toContain('text-destructive');
    expect(dangerBtn.getAttribute('data-danger')).toBe('true');

    // ArrowDown -> first enabled item
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(firstBtn);

    // ArrowDown again -> skips disabled + separator -> lands on danger item
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dangerBtn);

    // ArrowDown wraps back to first enabled item
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(firstBtn);

    // End jumps to last enabled item; Home jumps back to first
    fireEvent.keyDown(window, { key: 'End' });
    expect(document.activeElement).toBe(dangerBtn);
    fireEvent.keyDown(window, { key: 'Home' });
    expect(document.activeElement).toBe(firstBtn);

    // ArrowUp wraps to last enabled item (danger), then Enter triggers it and closes menu
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(dangerBtn);

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onDanger).toHaveBeenCalledTimes(1);
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('closes on Escape, outside click, outside right-click, resize, blur, and scroll', () => {
    const dismissTriggers: Array<{ name: string; trigger: () => void }> = [
      {
        name: 'Escape key',
        trigger: () => fireEvent.keyDown(window, { key: 'Escape' }),
      },
      {
        name: 'outside pointerdown',
        trigger: () => fireEvent.pointerDown(screen.getByTestId('outside')),
      },
      {
        name: 'outside contextmenu',
        trigger: () => fireEvent.contextMenu(screen.getByTestId('outside')),
      },
      {
        name: 'window resize',
        trigger: () => fireEvent(window, new Event('resize')),
      },
      {
        name: 'window blur',
        trigger: () => fireEvent(window, new Event('blur')),
      },
      {
        name: 'window scroll',
        trigger: () => fireEvent.scroll(window),
      },
    ];

    for (const { trigger } of dismissTriggers) {
      const { unmount } = render(
        <TestHarness
          itemsFactory={() => [{ id: 'x', label: '测试动作', onSelect: vi.fn() }]}
        />,
      );
      fireEvent.contextMenu(screen.getByTestId('target-a'), { clientX: 60, clientY: 60 });
      expect(screen.getByTestId('test-context-menu')).toBeTruthy();

      trigger();
      expect(screen.queryByTestId('test-context-menu')).toBeNull();
      unmount();
    }
  });

  test('ignores stale 0px-delta scroll events on ancestors beneath the right-click anchor while still closing on real scroll movement (B14)', () => {
    const scrollContainer = document.createElement('div');
    Object.defineProperty(scrollContainer, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 120,
    });
    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      writable: true,
      value: 0,
    });
    document.body.appendChild(scrollContainer);

    const originalElementsFromPoint = document.elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [scrollContainer]),
    });

    try {
      render(
        <TestHarness
          itemsFactory={() => [{ id: 'copy', label: '复制全文', onSelect: vi.fn() }]}
        />,
      );

      // Right-click opens menu; snapshot records scrollContainer.scrollTop === 120.
      fireEvent.contextMenu(screen.getByTestId('target-a'), { clientX: 80, clientY: 90 });
      expect(screen.getByTestId('test-context-menu')).toBeTruthy();

      // Queued browser scroll event fires 1 frame later with 0px movement -> MUST NOT dismiss menu.
      fireEvent.scroll(scrollContainer);
      expect(screen.getByTestId('test-context-menu')).toBeTruthy();

      // Real user scroll changes scrollTop by 40px -> MUST dismiss menu.
      (scrollContainer as unknown as { scrollTop: number }).scrollTop = 160;
      fireEvent.scroll(scrollContainer);
      expect(screen.queryByTestId('test-context-menu')).toBeNull();
    } finally {
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: originalElementsFromPoint,
      });
      scrollContainer.remove();
    }
  });
});
