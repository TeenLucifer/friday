import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import SidebarActivityRail from '@/modules/sidebar/SidebarActivityRail';

let chat = true;
vi.mock('@/modules/group-chat', () => ({
  useGroupChatOptional: () => chat ? { totalUnreadCount: 123 } : null,
}));
vi.mock('@/modules/sidebar/SidebarNodeSwitcherMenu', () => ({
  default: () => <button data-testid="node">节点</button>,
}));

const key = 'friday:sidebar:rail-order:v1';
const select = vi.fn();
const terminal = vi.fn();
const rail = () => (
  <SidebarActivityRail activeMode="chat" sidebarVisible activeTerminalCount={8}
    onSelectMode={select} onNewTerminal={terminal} onToggleSidebar={vi.fn()} />
);
const order = () => Array.from(document.querySelectorAll('[data-rail-item]'), (el) => el.getAttribute('data-rail-item'));
const initial = ['chat', 'tasks', 'files', 'quota', 'pokedex', 'terminal'];
const pointer = (slot: number, pointerId = 3) => ({ pointerId, button: 0, clientX: 22, clientY: 90 + slot * 51 });

function start(slot: number, hold = 350) {
  const slots = document.querySelectorAll<HTMLElement>('[data-rail-item]');
  slots.forEach((element, i) => {
    element.getBoundingClientRect = () => new DOMRect(2, 70 + i * 51, 40, 40);
  });
  const button = slots[slot];
  fireEvent.pointerDown(button, pointer(slot));
  act(() => vi.advanceTimersByTime(hold));
  return button;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    pointerId: number;
    constructor(name: string, init: PointerEventInit) {
      super(name, init);
      this.pointerId = init.pointerId ?? 0;
    }
  });
  chat = true;
  localStorage.removeItem(key);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.removeItem(key);
});

test('short click and keyboard activation keep the original actions', () => {
  render(rail());
  const button = start(1, 120);
  fireEvent.pointerUp(button, pointer(1));
  fireEvent.click(button, { detail: 1 });
  expect(select).toHaveBeenCalledWith('tasks');
  fireEvent.click(screen.getByTestId('rail-new-terminal'), { detail: 0 });
  expect(terminal).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(key)).toBeNull();
});

test('long press previews the destination and commits once without navigation, retaining badges and fixed controls', () => {
  const { unmount } = render(rail());
  const button = start(0);
  expect(button.closest('[data-rail-lifted]')).toBeTruthy();
  fireEvent.pointerMove(button, pointer(5));
  expect(document.querySelector('[data-rail-drop]')?.getAttribute('data-rail-drop')).toBe('terminal');
  expect(order()).toEqual(initial);
  expect(localStorage.getItem(key)).toBeNull();
  fireEvent.pointerUp(button, pointer(5));
  fireEvent.click(button, { detail: 1 });
  expect(select).not.toHaveBeenCalled();
  expect(order()).toEqual([...initial.slice(1), 'chat']);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(button.textContent).toContain('99+');
  expect(screen.getByTestId('rail-terminal-count-badge').textContent).toBe('8');
  expect(screen.getByTestId('node').closest('[data-rail-item]')).toBeNull();
  expect(screen.getByTestId('rail-open-settings').closest('[data-rail-item]')).toBeNull();
  // v3.5.21: rail omits horizontal divider hairlines and renders standard Lucide Settings icon (not crispEdges pixel gear).
  const railNav = screen.getByTestId('sidebar-activity-rail');
  expect(railNav.querySelectorAll('.h-px.w-5').length).toBe(0);
  const settingsSvg = screen.getByTestId('rail-open-settings').querySelector('svg');
  expect(settingsSvg).toBeTruthy();
  expect(settingsSvg?.getAttribute('shape-rendering')).toBeNull();
  expect(settingsSvg?.getAttribute('viewBox')).toBe('0 0 24 24');
  unmount();
  render(rail());
  expect(order()).toEqual([...initial.slice(1), 'chat']);
  const last = start(5);
  fireEvent.pointerUp(last, pointer(0));
  expect(order()).toEqual(initial);
});

test.each(['escape', 'cancel', 'blur', 'lost', 'outside', 'early', 'hold'])('%s cancels without changing order or navigating', (reason) => {
  render(rail());
  const button = start(1, reason === 'early' ? 10 : 350);
  if (reason !== 'hold') fireEvent.pointerMove(button, pointer(3));
  if (reason === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
  if (reason === 'cancel') fireEvent.pointerCancel(button, pointer(3));
  if (reason === 'blur') fireEvent.blur(window);
  if (reason === 'lost') fireEvent.lostPointerCapture(button, pointer(3));
  fireEvent.pointerUp(button, { ...pointer(reason === 'hold' ? 1 : 3), clientX: reason === 'outside' ? 200 : 22 });
  fireEvent.click(button, { detail: 1 });
  expect(select).not.toHaveBeenCalled();
  expect(order()).toEqual(initial);
  expect(document.querySelector('[data-rail-lifted]')).toBeNull();
  expect(localStorage.getItem(key)).toBeNull();
  fireEvent.click(button, { detail: 0 });
  expect(select).toHaveBeenCalledOnce();
});

test('a hidden entry retains its slot and damaged preferences never lose or duplicate entries', () => {
  chat = false;
  localStorage.setItem(key, JSON.stringify(['tasks', 'chat', 'tasks', 'deleted', 7]));
  const { rerender } = render(rail());
  expect(order()).toEqual(initial.slice(1));
  const button = start(4);
  fireEvent.pointerUp(button, pointer(0, 9));
  expect(document.querySelector('[data-rail-lifted]')).toBeTruthy();
  fireEvent.pointerUp(button, pointer(0));
  chat = true;
  rerender(rail());
  expect(order()).toEqual(['terminal', 'chat', 'tasks', 'files', 'quota', 'pokedex']);
});

test('a storage write failure keeps the current order usable', () => {
  localStorage.setItem(key, '{bad');
  render(rail());
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage disabled'); });
  const button = start(5);
  fireEvent.pointerUp(button, pointer(0));
  expect(order()).toEqual(['terminal', ...initial.slice(0, 5)]);
});

test('a second press during layout settling measures the final slot spacing', () => {
  render(rail());
  const first = start(0);
  fireEvent.pointerUp(first, pointer(1));
  const buttons = document.querySelectorAll<HTMLElement>('[data-rail-item]');
  const offsets = [-26, 26, 0, 0, 0, 0];
  buttons.forEach((button, i) => {
    button.getBoundingClientRect = () => new DOMRect(2, 70 + i * 51 + offsets[i], 40, 40);
  });
  fireEvent.pointerDown(buttons[5], pointer(5));
  offsets.fill(0);
  act(() => vi.advanceTimersByTime(350));
  fireEvent.pointerUp(buttons[5], pointer(2));
  expect(order()).toEqual(['tasks', 'chat', 'terminal', 'files', 'quota', 'pokedex']);
});
