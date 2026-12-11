import assert from 'node:assert/strict';

import { cleanup, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, test, vi } from 'vitest';

import { PixelDinoMark, PixelPokeBallBrandMark } from '@/modules/sidebar/FridayBrandLogo';
import SidebarHeader from '@/modules/sidebar/SidebarHeader';
import { buildNodeShellWebSocketUrl, setCurrentSelfPeerId } from '@/shared/nodeRouting';

afterEach(() => {
  cleanup();
});

const stubT = ((key: string) => key) as unknown as TFunction;

test('SidebarHeader renders crisp pixel FRIDAY brand logo instead of Workbench text', () => {
  const { container } = render(
    <SidebarHeader
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projectsCount={1}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      onRefresh={vi.fn()}
      isRefreshing={false}
      onCreateProject={vi.fn()}
      onCollapseSidebar={vi.fn()}
      t={stubT}
    />,
  );

  // Unified responsive header renders the accessible FRIDAY pixel logo SVG once.
  const logos = screen.getAllByRole('img', { name: 'FRIDAY' });
  assert.equal(logos.length, 1);
  for (const logo of logos) {
    assert.equal(logo.getAttribute('shape-rendering'), 'crispEdges');
    assert.equal(logo.getAttribute('viewBox'), '0 0 174 38');
    // Color pixel Poké Ball + currentColor FRIDAY wordmark + emerald online dot.
    const pokeballGroup = logo.querySelector('[data-testid="friday-brand-pokeball"]');
    assert.ok(pokeballGroup);
    assert.ok(pokeballGroup?.querySelector('path[fill="#dc2626"]'));
    assert.ok(pokeballGroup?.querySelector('path[fill="#f8fafc"]'));
    const wordmark = logo.querySelector('[data-testid="friday-brand-wordmark"]');
    assert.equal(wordmark?.getAttribute('fill'), 'currentColor');
    const dot = logo.querySelector('[data-testid="friday-online-dot"]');
    assert.ok(dot);
    assert.ok((dot.getAttribute('class') ?? '').includes('fill-[#16A34A]'));
    assert.ok((dot.getAttribute('class') ?? '').includes('dark:fill-[#34D399]'));
  }

  assert.equal(screen.queryByText('Workbench'), null);
  // Manual refresh icon and top collapse button are removed from SidebarHeader (collapse lives in the bottom-right footer).
  assert.equal(container.querySelector('button[title="tooltips.refresh"]'), null);
  assert.equal(container.querySelector('button[title="tooltips.hideSidebar"]'), null);
});

test('buildNodeShellWebSocketUrl preserves friday.localhost:3001 origin for local and remote shell streams', () => {
  const fridayLocation = { protocol: 'http:', host: 'friday.localhost:3001' };
  setCurrentSelfPeerId('peer-mac-local');
  try {
    assert.equal(
      buildNodeShellWebSocketUrl('peer-mac-local', { location: fridayLocation, token: 'jwt-123', isPlatform: false }),
      'ws://friday.localhost:3001/shell?token=jwt-123',
    );
    assert.equal(
      buildNodeShellWebSocketUrl('node-win', { location: fridayLocation, token: 'jwt-123', isPlatform: false }),
      'ws://friday.localhost:3001/ws/nodes/node-win/shell?token=jwt-123',
    );
  } finally {
    setCurrentSelfPeerId('');
  }
});

test('PixelDinoMark / PixelPokeBallBrandMark renders 16x16 mono silhouette by default and red-white color variant on demand', () => {
  const { container, rerender } = render(<PixelDinoMark />);
  const monoSvg = container.querySelector('[data-testid="pixel-dino-mark"]');
  assert.ok(monoSvg);
  assert.equal(monoSvg?.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(monoSvg?.getAttribute('shape-rendering'), 'crispEdges');
  assert.equal(monoSvg?.getAttribute('data-brand-variant'), 'mono');
  assert.equal(monoSvg?.querySelector('path')?.getAttribute('fill'), 'currentColor');

  rerender(<PixelPokeBallBrandMark variant="color" />);
  const colorSvg = container.querySelector('[data-testid="pixel-dino-mark"]');
  assert.ok(colorSvg);
  assert.equal(colorSvg?.getAttribute('data-brand-variant'), 'color');
  assert.ok(colorSvg?.querySelector('path[fill="#dc2626"]'));
  assert.ok(colorSvg?.querySelector('path[fill="#f8fafc"]'));
});

test('SidebarHeader renders minimalist desktop drawer title and pixel node badge when drawerTitle is set', () => {
  render(
    <SidebarHeader
      isPWA={false}
      isMobile={false}
      isLoading={false}
      projectsCount={1}
      searchFilter=""
      onSearchFilterChange={vi.fn()}
      onClearSearchFilter={vi.fn()}
      drawerTitle="任务"
      drawerNodeBadge="MAC"
      showSearchToggleButton={false}
      onSearchExpandedChange={vi.fn()}
      t={stubT}
    />,
  );

  assert.equal(screen.getByTestId('sidebar-drawer-title').textContent?.includes('任务'), true);
  assert.equal(screen.getByTestId('sidebar-drawer-node-badge').textContent, 'MAC');
  assert.equal(Boolean(screen.queryByRole('img', { name: 'FRIDAY' })), false);
  assert.equal(Boolean(screen.queryByTestId('sidebar-search-toggle')), false);
});
