import fs from 'node:fs';
import path from 'node:path';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import Settings from '@/modules/settings/Settings';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { Dialog, DialogContent, FridaySelect, PixelExpBar } from '@/shared/ui';
import { readUserPreference, resetUserPreferences } from '@/shared/userSettings';

vi.mock('@/modules/nodes', () => ({
  NodeManagerContent: () => <div data-testid="mock-node-manager" />,
}));

vi.mock('@/modules/settings/tabs/ImBridgeSettingsTab', () => ({
  default: () => <div data-testid="mock-im-bridge" />,
}));

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: async () =>
        new Response(JSON.stringify({ preferences: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      savePreferences: async () => new Response('{}', { status: 200 }),
    },
  },
}));

const originalMatchMedia = window.matchMedia;
let reducedMotionListeners: Array<(event: MediaQueryListEvent) => void> = [];

function mockMatchMedia(opts: { dark?: boolean; reducedMotion?: boolean } = {}) {
  reducedMotionListeners = [];
  window.matchMedia = ((query: string) => {
    const isReducedQuery = query.includes('prefers-reduced-motion: reduce');
    return {
      matches: isReducedQuery
        ? Boolean(opts.reducedMotion)
        : query.includes('prefers-color-scheme: dark')
          ? Boolean(opts.dark)
          : false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (isReducedQuery) reducedMotionListeners.push(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (isReducedQuery) {
          reducedMotionListeners = reducedMotionListeners.filter((entry) => entry !== listener);
        }
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  }) as typeof window.matchMedia;
}

function emitOsReducedMotionChange(matches: boolean) {
  for (const listener of [...reducedMotionListeners]) {
    listener({ matches } as MediaQueryListEvent);
  }
}

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  document.documentElement.classList.remove('dark', 'friday-reduced-motion');
  delete document.documentElement.dataset.reducedMotion;
  mockMatchMedia({ dark: false, reducedMotion: false });
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  document.documentElement.classList.remove('dark', 'friday-reduced-motion');
  delete document.documentElement.dataset.reducedMotion;
});

describe('v3.4.3 Track C1 Visual Audit (P0-1, C01, C02, C13)', () => {
  test('P0-1: FridaySelect portal z-index sits above owning modal (9999 & higher) and Escape closes menu before modal', () => {
    const onChange = vi.fn();
    const onModalClose = vi.fn();

    function ModalHost({ modalZ }: { modalZ: number }) {
      React.useEffect(() => {
        const handleKey = (e: KeyboardEvent) => {
          if (e.key === 'Escape' && !document.querySelector('[data-escape-layer="friday-select"]')) {
            onModalClose();
          }
        };
        window.addEventListener('keydown', handleKey);
        return () => window.removeEventListener('keydown', handleKey);
      }, []);

      return (
        <div style={{ zIndex: modalZ }}>
          <FridaySelect
            data-testid="nested-select"
            value="a"
            onChange={onChange}
            ariaLabel="测试选择"
            options={[
              { value: 'a', label: '选项 A' },
              { value: 'b', label: '选项 B' },
            ]}
          />
        </div>
      );
    }

    const { rerender } = render(<ModalHost modalZ={9999} />);
    fireEvent.click(screen.getByTestId('nested-select'));

    const menu = screen.getByTestId('nested-select-menu');
    expect(Number(menu.style.zIndex)).toBeGreaterThanOrEqual(10050);
    expect(menu.getAttribute('data-escape-layer')).toBe('friday-select');

    // Escape closes the select menu first, NOT the owning modal.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('nested-select-menu')).toBeNull();
    expect(onModalClose).not.toHaveBeenCalled();

    // Second Escape (no select menu open) closes the modal.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onModalClose).toHaveBeenCalledTimes(1);

    // Works dynamically for even higher z-index ancestor modals (e.g. 10200 -> >= 10250).
    rerender(<ModalHost modalZ={10200} />);
    fireEvent.click(screen.getByTestId('nested-select'));
    const highMenu = screen.getByTestId('nested-select-menu');
    expect(Number(highMenu.style.zIndex)).toBeGreaterThanOrEqual(10250);

    // Mouse click commits option cleanly.
    fireEvent.click(screen.getByTestId('nested-select-option-b'));
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.queryByTestId('nested-select-menu')).toBeNull();
  });

  test('C02: PixelExpBar renders 18px GBA shell, 12px EXP pixel label, 8px double-cut track, and growth/MAX colors', () => {
    const { container, rerender } = render(<PixelExpBar progress={0} />);
    const zeroBar = container.querySelector('[data-pixel-exp-bar="true"]') as HTMLElement;
    const label = container.querySelector('[data-pixel-exp-label="true"]') as HTMLElement;
    const track = container.querySelector('[data-pixel-exp-track="true"]') as HTMLElement;
    const fill = container.querySelector('[data-pixel-exp-fill="true"]') as HTMLElement;
    expect(zeroBar).toBeTruthy();
    expect(zeroBar.className).toContain('h-[18px]');
    expect(zeroBar.getAttribute('data-max-level')).toBe('false');
    expect(label.textContent).toBe('EXP');
    expect(label.className).toContain('text-[12px]');
    expect(track.className).toContain('h-[8px]');
    expect(fill.style.width).toBe('0%');
    expect(fill.style.backgroundColor).toBe('var(--gba-brand)');

    rerender(<PixelExpBar progress={62} />);
    expect((container.querySelector('[data-pixel-exp-fill="true"]') as HTMLElement).style.width).toBe('62%');

    rerender(<PixelExpBar progress={100} isMaxLevel />);
    const maxBar = container.querySelector('[data-pixel-exp-bar="true"]') as HTMLElement;
    const maxFill = container.querySelector('[data-pixel-exp-fill="true"]') as HTMLElement;
    expect(maxBar.getAttribute('data-max-level')).toBe('true');
    expect(container.querySelector('[data-pixel-exp-label="true"]')?.textContent).toBe('EXP');
    expect(maxFill.style.width).toBe('100%');
    expect(maxFill.style.backgroundColor).toBe('var(--gba-gold-fill)');
    expect((container.querySelector('[data-pixel-exp-label="true"]') as HTMLElement).className).toContain(
      'text-[var(--gba-gold-text)]',
    );
  });

  test('v3.4.4 Track 1: shared light CSS tokens, @layer components migration, Settings chrome/Toggle, and nested Dialog scrim', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const css = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8');
    expect(css).toContain('--surface-chat: #F3F6FA;');
    expect(css).toContain('--surface-sidebar: #FAFCFF;');
    expect(css).toContain('--surface-rail: #EAF0F7;');
    expect(css).toContain('--surface-card: #FFFFFF;');
    expect(css).toContain('--surface-peer-bubble: #FFFFFF;');
    expect(css).toContain('--surface-self-bubble: #DDEBFF;');
    expect(css).toContain('--surface-hairline: #D1DCE9;');
    expect(css).toContain('--surface-divider: #D4DEEB;');
    expect(css).toContain('--surface-scrim: rgba(15, 23, 42, 0.32);');
    expect(css).toContain('--surface-scrim-media: rgba(0, 0, 0, 0.85);');
    expect(css).toContain('--gba-gold-text: #975800;');
    expect(css).toContain('--gba-gold-fill: #F0AE25;');
    expect(css).toContain('--gba-gold-cursor: #B87000;');
    expect(css).toContain('--gba-border-idle: #B6CCE6;');
    expect(css).toContain('--gba-border-focus: #2465D5;');
    expect(css).toContain('--gba-green: #007A52;');
    expect(css).toContain('--gba-stage-base: #EAF4FF;');
    expect(css).toContain('--gba-stage-stripe: #DAEBFC;');
    expect(css).toContain('--gba-band-bg: #EAF4FF;');

    // .friday-gba-* classes migrated into @layer components and dark overrides use :where(.dark) (0,1,0) so Tailwind utilities win.
    const componentsIdx = css.lastIndexOf('@layer components {');
    expect(componentsIdx).toBeGreaterThan(-1);
    const componentsSlice = css.slice(componentsIdx);
    expect(componentsSlice).toContain('.friday-gba-dialogue {');
    expect(componentsSlice).toContain('.friday-gba-menu {');
    expect(componentsSlice).toContain('.friday-gba-card {');
    expect(componentsSlice).toContain('.friday-gba-modal {');
    expect(componentsSlice).toContain('.friday-gba-input[aria-expanded=\'true\']');
    expect(componentsSlice).toContain(':where(.dark) .friday-gba-btn-secondary');
    expect(componentsSlice).toContain(".friday-gba-btn-secondary:where(:hover:not(:disabled):not([aria-pressed='true']))");
    expect(componentsSlice).toContain(":where(.dark) .friday-gba-btn-secondary:where(:hover:not(:disabled):not([aria-pressed='true']))");
    expect(componentsSlice).not.toMatch(/\.dark\s+\.friday-gba-/);
    // Touch media query must never wipe button backgrounds via `button:hover { background-color: inherit !important }`.
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toMatch(/button:hover[\s\S]*?background-color:\s*inherit\s*!important/);

    // Unified nested/stacked modal scrim rule suppresses second-layer background & backdrop blur across all portals.
    expect(componentsSlice).toContain("[data-friday-scrim='true'] ~ [data-friday-scrim='true']");
    expect(componentsSlice).toContain("[data-friday-scrim='true'] [data-friday-scrim='true']");
    expect(componentsSlice).toContain('backdrop-filter: none !important;');

    // Settings header/footer use semantic --surface-sidebar token (no hardcoded #F6F9FC), OFF toggle uses #B7C4D6 + white thumb.
    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="appearance" />
      </ThemeProvider>,
    );
    const footer = screen.getByTestId('settings-footer-version');
    expect(footer.className).toContain('bg-[var(--surface-sidebar)]');
    expect(footer.className).not.toContain('bg-[#F6F9FC]');
    const tabBarLight = screen.getByTestId('settings-tab-bar');
    expect(tabBarLight.className).toContain('bg-[var(--surface-sidebar)]');
    expect(tabBarLight.className).not.toContain('bg-[#F6F9FC]');
    const motionToggle = screen.getByTestId('settings-reduced-motion-toggle');
    expect(motionToggle.className).toContain('bg-[#B7C4D6]');
    expect((motionToggle.querySelector('span') as HTMLElement).className).toContain('bg-white');

    // Nested Dialog opened while Settings is mounted carries unified data-friday-scrim="true" so CSS suppresses double-darkening.
    render(
      <Dialog open onOpenChange={vi.fn()}>
        <DialogContent data-testid="nested-dialog-over-settings">
          <div>Nested</div>
        </DialogContent>
      </Dialog>,
    );
    const scrims = document.querySelectorAll('[data-friday-scrim="true"]');
    expect(scrims.length).toBe(2);
  });

  test('C13 + P0-1: Settings modal uses 820x640, horizontal 51px tabs, FridaySelect dropdowns above modal, and reduced-motion switch', () => {
    const onClose = vi.fn();
    render(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="appearance" />
      </ThemeProvider>,
    );

    const dialog = screen.getByTestId('settings-modal-dialog');
    expect(dialog.className).toContain('md:w-[820px]');
    expect(dialog.className).toContain('md:h-[640px]');

    // Horizontal 51px top tab bar, no legacy 208px (w-52) left sidebar.
    const tabBar = screen.getByTestId('settings-tab-bar');
    expect(tabBar.className).toContain('h-[51px]');
    expect(dialog.querySelector('aside')).toBeNull();
    expect(screen.getByTestId('settings-tab-appearance')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-nodes')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-im')).toBeTruthy();

    // No raw native <select> inside Appearance tab; fake code-editor & unfinished language controls are removed.
    expect(dialog.querySelectorAll('select').length).toBe(0);
    expect(screen.getByTestId('settings-theme-select')).toBeTruthy();
    expect(screen.queryByTestId('settings-language-select')).toBeNull();
    expect(screen.queryByTestId('settings-font-size-select')).toBeNull();

    // Opening Theme dropdown renders portal above Settings z-[9999] and pressing Escape closes menu first without closing Settings.
    fireEvent.click(screen.getByTestId('settings-theme-select'));
    const themeMenu = screen.getByTestId('settings-theme-select-menu');
    expect(Number(themeMenu.style.zIndex)).toBeGreaterThan(9999);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('settings-theme-select-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Re-opening Theme dropdown commits selection via click.
    fireEvent.click(screen.getByTestId('settings-theme-select'));
    fireEvent.click(screen.getByTestId('settings-theme-select-option-dark'));
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    // Reduced-motion toggle switches document class, data-reduced-motion, and persists preference.
    const motionToggle = screen.getByTestId('settings-reduced-motion-toggle');
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(motionToggle);
    expect(motionToggle.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(true);
    expect(document.documentElement.dataset.reducedMotion).toBe('true');
    expect(readUserPreference('reducedMotion', null)).toBe(true);

    fireEvent.click(motionToggle);
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(false);
    expect(document.documentElement.dataset.reducedMotion).toBe('false');
    expect(readUserPreference('reducedMotion', null)).toBe(false);

    // Real version + license footer preserved.
    expect(screen.getByTestId('settings-footer-version').textContent).toContain('AGPL-3.0-or-later');
  });

  test('C13: Reduced-motion follows OS prefers-reduced-motion: reduce by default without overwriting storage', () => {
    mockMatchMedia({ dark: false, reducedMotion: true });
    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="appearance" />
      </ThemeProvider>,
    );

    const motionToggle = screen.getByTestId('settings-reduced-motion-toggle');
    expect(motionToggle.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(true);
    expect(document.documentElement.dataset.reducedMotion).toBe('system');
    expect(readUserPreference('reducedMotion', null)).toBeNull();
  });

  test('C13: Reduced-motion switch syncs live when OS preference changes while Settings is open, and respects user override', () => {
    mockMatchMedia({ dark: false, reducedMotion: false });
    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="appearance" />
      </ThemeProvider>,
    );

    const motionToggle = screen.getByTestId('settings-reduced-motion-toggle');
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(false);

    // 1. OS flips from normal -> reduce while Settings is already open (no user override yet).
    act(() => {
      emitOsReducedMotionChange(true);
    });
    expect(motionToggle.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(true);
    expect(document.documentElement.dataset.reducedMotion).toBe('system');
    expect(readUserPreference('reducedMotion', null)).toBeNull();

    // 2. OS flips back reduce -> normal while still following system.
    act(() => {
      emitOsReducedMotionChange(false);
    });
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(false);

    // 3. User explicitly turns reduced-motion OFF (after toggling ON -> OFF) -> OS flip to reduce must NOT override user choice.
    fireEvent.click(motionToggle);
    expect(motionToggle.getAttribute('aria-checked')).toBe('true');
    expect(readUserPreference('reducedMotion', null)).toBe(true);

    act(() => {
      emitOsReducedMotionChange(false);
    });
    expect(motionToggle.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(true);
    expect(document.documentElement.dataset.reducedMotion).toBe('true');

    fireEvent.click(motionToggle);
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    expect(readUserPreference('reducedMotion', null)).toBe(false);

    act(() => {
      emitOsReducedMotionChange(true);
    });
    expect(motionToggle.getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.classList.contains('friday-reduced-motion')).toBe(false);
    expect(document.documentElement.dataset.reducedMotion).toBe('false');
  });

  test('P1: FridaySelect inside Dialog intercepts Escape on window capture before Dialog closes, and bare data-escape-layer drawers never block Settings or Dialog Escape', () => {
    const onDialogOpenChange = vi.fn();
    render(
      <>
        <div data-escape-layer="" data-testid="mock-underlying-drawer" />
        <Dialog open onOpenChange={onDialogOpenChange}>
          <DialogContent>
            <FridaySelect
              data-testid="dialog-nested-select"
              value="x"
              onChange={vi.fn()}
              ariaLabel="弹窗内下拉"
              options={[
                { value: 'x', label: '选项 X' },
                { value: 'y', label: '选项 Y' },
              ]}
            />
          </DialogContent>
        </Dialog>
      </>,
    );

    fireEvent.click(screen.getByTestId('dialog-nested-select'));
    expect(screen.getByTestId('dialog-nested-select-menu')).toBeTruthy();

    // First Escape closes only the FridaySelect portal, leaving Dialog open.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('dialog-nested-select-menu')).toBeNull();
    expect(onDialogOpenChange).not.toHaveBeenCalled();

    // Second Escape closes the Dialog itself even though a bare data-escape-layer drawer exists underneath.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialogOpenChange).toHaveBeenCalledWith(false);

    cleanup();

    // Settings must also close on Escape when a bare data-escape-layer drawer is mounted underneath,
    // while still yielding to an open FridaySelect menu first.
    const onSettingsClose = vi.fn();
    render(
      <ThemeProvider>
        <div data-escape-layer="" data-testid="mock-underlying-agent-drawer" />
        <Settings isOpen onClose={onSettingsClose} initialTab="appearance" />
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByTestId('settings-theme-select'));
    expect(screen.getByTestId('settings-theme-select-menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('settings-theme-select-menu')).toBeNull();
    expect(onSettingsClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
  });

  test('P2-2 + 089/090: Settings locales cover all Appearance keys and Appearance selects render spacious 42px/14px lg menus', () => {
    const enLocale = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'src/modules/i18n/locales/en/settings.json'), 'utf8'),
    ) as {
      appearanceSettings: {
        general?: string;
        reducedMotion?: { label?: string; description?: string };
      };
      terminalSettings: { skipPermissions?: { description?: string } };
    };
    const zhLocale = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'src/modules/i18n/locales/zh-CN/settings.json'), 'utf8'),
    ) as typeof enLocale;

    expect(enLocale.appearanceSettings.general).toBe('General');
    expect(enLocale.appearanceSettings.reducedMotion?.label).toBe('Reduce Motion');
    expect(enLocale.appearanceSettings.reducedMotion?.description).toBeTruthy();
    expect(enLocale.terminalSettings.skipPermissions?.description).toBeTruthy();
    expect(zhLocale.appearanceSettings.general).toBe('常规');
    expect(zhLocale.appearanceSettings.reducedMotion?.label).toBe('减少动态效果');
    expect(zhLocale.appearanceSettings.reducedMotion?.description).toBeTruthy();

    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="appearance" />
      </ThemeProvider>,
    );

    const themeTrigger = screen.getByTestId('settings-theme-select');
    expect(themeTrigger.className).toContain('w-[245px]');
    // v3.5.21: Claude CLI skip-permissions toggle & terminal section are removed from Appearance settings.
    expect(screen.queryByText('Claude CLI 跳过权限确认')).toBeNull();
    expect(screen.queryByText('终端')).toBeNull();
    fireEvent.click(themeTrigger);
    const option = screen.getByTestId('settings-theme-select-option-dark');
    expect(option.className).toContain('min-h-[42px]');
    expect(option.className).toContain('text-[14px]');
  });

  test('P1: FridaySelect menuMaxHeight flips upward and clamps maxHeight cleanly inside 1280x720 and 1280x600 viewports', () => {
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const sevenOptions = [
      { value: '', label: '未指派' },
      { value: 'a1', label: '阿尔宙斯', group: 'MacBook Air' },
      { value: 'a2', label: '梦幻', group: 'MacBook Air' },
      { value: 'a3', label: '代欧奇希斯', group: 'MacBook Air' },
      { value: 'a4', label: '工程 1 号', group: 'MacBook Air' },
      { value: 'a5', label: '工程 2 号', group: 'MacBook Air' },
      { value: 'a6', label: '工程 3 号', group: 'MacBook Air' },
    ];

    try {
      // 1. 1280x720, trigger near row 4 (top=374, bottom=406), menuMaxHeight=420:
      // availableBelow=302 < desiredHeight(~356) and availableAbove=362 > availableBelow -> flips UP with maxHeight=362 (<= 420, fits fully inside viewport!).
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 720 });
      const { unmount } = render(
        <FridaySelect
          data-testid="vp-select"
          value="a1"
          onChange={vi.fn()}
          ariaLabel="负责人"
          size="lg"
          menuMaxHeight={420}
          options={sevenOptions}
        />,
      );
      const trigger = screen.getByTestId('vp-select');
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 374,
        bottom: 406,
        left: 640,
        right: 840,
        width: 200,
        height: 32,
        x: 640,
        y: 374,
        toJSON: () => ({}),
      });
      fireEvent.click(trigger);
      const menu720 = screen.getByTestId('vp-select-menu');
      expect(menu720.getAttribute('data-placement')).toBe('top');
      expect(Number.parseInt(menu720.style.maxHeight, 10)).toBeLessThanOrEqual(362);
      expect(Number.parseInt(menu720.style.bottom, 10)).toBe(720 - 374 + 4);
      unmount();

      // 2. 1280x600, trigger at top=280, bottom=312 -> availableAbove=268, availableBelow=276 -> drops DOWN with maxHeight=276 (never overflows 600!).
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
      const { unmount: unmount600 } = render(
        <FridaySelect
          data-testid="vp-select-600"
          value="a1"
          onChange={vi.fn()}
          ariaLabel="负责人"
          size="lg"
          menuMaxHeight={420}
          options={sevenOptions}
        />,
      );
      const trigger600 = screen.getByTestId('vp-select-600');
      vi.spyOn(trigger600, 'getBoundingClientRect').mockReturnValue({
        top: 280,
        bottom: 312,
        left: 640,
        right: 840,
        width: 200,
        height: 32,
        x: 640,
        y: 280,
        toJSON: () => ({}),
      });
      fireEvent.click(trigger600);
      const menu600 = screen.getByTestId('vp-select-600-menu');
      expect(menu600.getAttribute('data-placement')).toBe('bottom');
      const top600 = Number.parseInt(menu600.style.top, 10);
      const maxH600 = Number.parseInt(menu600.style.maxHeight, 10);
      expect(top600).toBe(316);
      expect(top600 + maxH600).toBeLessThanOrEqual(600 - 8);
      unmount600();

      // 3. 1280x600, trigger lower at top=330, bottom=362 -> flips UP, top edge = 600 - bottom - maxHeight >= 8 (never negative y!).
      const { unmount: unmount600Up } = render(
        <FridaySelect
          data-testid="vp-select-600-up"
          value="a1"
          onChange={vi.fn()}
          ariaLabel="负责人"
          size="lg"
          menuMaxHeight={420}
          options={sevenOptions}
        />,
      );
      const trigger600Up = screen.getByTestId('vp-select-600-up');
      vi.spyOn(trigger600Up, 'getBoundingClientRect').mockReturnValue({
        top: 330,
        bottom: 362,
        left: 640,
        right: 840,
        width: 200,
        height: 32,
        x: 640,
        y: 330,
        toJSON: () => ({}),
      });
      fireEvent.click(trigger600Up);
      const menu600Up = screen.getByTestId('vp-select-600-up-menu');
      expect(menu600Up.getAttribute('data-placement')).toBe('top');
      const bottom600Up = Number.parseInt(menu600Up.style.bottom, 10);
      const maxH600Up = Number.parseInt(menu600Up.style.maxHeight, 10);
      expect(600 - bottom600Up - maxH600Up).toBeGreaterThanOrEqual(8);
      unmount600Up();

      // 4. 1440x900, trigger at top=374, bottom=406 -> drops DOWN with full 420px cap (all 7 rows visible, zero clipping!).
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
      const { unmount: unmount900 } = render(
        <FridaySelect
          data-testid="vp-select-900"
          value="a1"
          onChange={vi.fn()}
          ariaLabel="负责人"
          size="lg"
          menuMaxHeight={420}
          options={sevenOptions}
        />,
      );
      const trigger900 = screen.getByTestId('vp-select-900');
      vi.spyOn(trigger900, 'getBoundingClientRect').mockReturnValue({
        top: 374,
        bottom: 406,
        left: 640,
        right: 840,
        width: 200,
        height: 32,
        x: 640,
        y: 374,
        toJSON: () => ({}),
      });
      fireEvent.click(trigger900);
      const menu900 = screen.getByTestId('vp-select-900-menu');
      expect(menu900.getAttribute('data-placement')).toBe('bottom');
      expect(Number.parseInt(menu900.style.maxHeight, 10)).toBe(420);
      unmount900();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
    }
  });

  test('P1: FridaySelect Home/End keyboard navigation scrolls only menu.scrollTop without calling scrollIntoView', () => {
    const elevenOptions = [
      { value: '', label: '未指派' },
      ...Array.from({ length: 10 }, (_, idx) => ({
        value: `member-${idx + 1}`,
        label: `成员 ${idx + 1}`,
        group: 'MacBook Air',
      })),
    ];

    render(
      <FridaySelect
        data-testid="long-select"
        value=""
        onChange={vi.fn()}
        ariaLabel="长列表负责人"
        menuMaxHeight={200}
        options={elevenOptions}
      />,
    );

    fireEvent.click(screen.getByTestId('long-select'));
    const menu = screen.getByTestId('long-select-menu');
    const firstOpt = screen.getByTestId('long-select-option-');
    const lastOpt = screen.getByTestId('long-select-option-member-10');

    const scrollIntoViewSpy = vi.fn();
    firstOpt.scrollIntoView = scrollIntoViewSpy;
    lastOpt.scrollIntoView = scrollIntoViewSpy;

    Object.defineProperty(menu, 'clientHeight', { configurable: true, value: 200 });
    Object.defineProperty(firstOpt, 'offsetTop', { configurable: true, value: 8 });
    Object.defineProperty(firstOpt, 'offsetHeight', { configurable: true, value: 42 });
    Object.defineProperty(lastOpt, 'offsetTop', { configurable: true, value: 460 });
    Object.defineProperty(lastOpt, 'offsetHeight', { configurable: true, value: 42 });
    menu.scrollTop = 0;

    // Pressing End highlights the 11th option and scrolls menu.scrollTop so it enters the visible viewport.
    fireEvent.keyDown(window, { key: 'End' });
    expect(lastOpt.getAttribute('data-highlighted')).toBe('true');
    expect(menu.scrollTop).toBe(302); // 460 + 42 - 200
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // Pressing Home highlights the 1st option and scrolls menu.scrollTop back up.
    fireEvent.keyDown(window, { key: 'Home' });
    expect(firstOpt.getAttribute('data-highlighted')).toBe('true');
    expect(menu.scrollTop).toBe(8);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  test('P1: FridaySelect clamps right-edge trigger + long option label horizontally inside 1280px viewport (left >= 8, right <= 1272)', () => {
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const longOptions = [
      { value: '', label: '未指派' },
      {
        value: 'long-agent',
        label: '超级无敌非常长跨节点名称的工程全栈资深架构师精灵名称测试超长溢出边界',
        group: 'MacBook Air · 远程开发节点',
      },
    ];

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 720 });

      render(
        <FridaySelect
          data-testid="right-edge-select"
          value=""
          onChange={vi.fn()}
          ariaLabel="右侧长姓名负责人"
          size="lg"
          menuMaxHeight={420}
          options={longOptions}
        />,
      );

      const trigger = screen.getByTestId('right-edge-select');
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 180,
        bottom: 212,
        left: 1080,
        right: 1240,
        width: 160,
        height: 32,
        x: 1080,
        y: 180,
        toJSON: () => ({}),
      });

      fireEvent.click(trigger);
      const menu = screen.getByTestId('right-edge-select-menu');
      expect(menu.className).toContain('overflow-x-hidden');

      // Initial open: even before scrollWidth reflow, left + maxWidth is strictly clamped inside [8, 1272].
      const initialLeft = Number.parseInt(menu.style.left, 10);
      const initialMaxW = Number.parseInt(menu.style.maxWidth, 10);
      expect(initialLeft).toBeGreaterThanOrEqual(8);
      expect(initialLeft + initialMaxW).toBeLessThanOrEqual(1280 - 8);

      // Simulate measured wide content (560px) -> menu shifts left cleanly so right edge stays <= 1272.
      Object.defineProperty(menu, 'scrollWidth', { configurable: true, value: 560 });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      const shiftedLeft = Number.parseInt(menu.style.left, 10);
      const shiftedMaxW = Number.parseInt(menu.style.maxWidth, 10);
      expect(shiftedLeft).toBe(1280 - 8 - 560); // 712
      expect(shiftedLeft).toBeGreaterThanOrEqual(8);
      expect(shiftedLeft + shiftedMaxW).toBeLessThanOrEqual(1280 - 8);

      // Extreme overflow content (2000px > 1264px viewport inner width) -> clamps to left=8, maxWidth=1264.
      Object.defineProperty(menu, 'scrollWidth', { configurable: true, value: 2000 });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(Number.parseInt(menu.style.left, 10)).toBe(8);
      expect(Number.parseInt(menu.style.maxWidth, 10)).toBe(1280 - 16);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
    }
  });
});
