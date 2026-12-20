import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import { hasDualMegaForms, hasPokemonShinyForm } from '@shared/pokemonMega';
import { AgentHeroCard } from '@/modules/agents/components/AgentHeroCard';
import { AgentRuntimeControlCard } from '@/modules/agents/components/AgentRuntimeControlCard';
import {
  normalizeProviderProbeList,
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  resolveDefaultEffortForModel,
  resolveDefaultModelForProvider,
  resolveEffectiveAgentRuntime,
  type AgentHeroMegaForm,
  type AgentRecord,
  type AvailableProviderInfo,
} from '@/modules/agents/types';
import {
  buildAgentAvatarIndex,
  getPokemonAvatarById,
  getPokemonEasterEggTitle,
  hydrateMembersWithAgentAvatarIndex,
  lookupAuthoritativeAvatarPokemonId,
  PokemonAvatar,
  readAvatarPokemonId,
} from '@/modules/group-chat';
import {
  __resetMegaVariantStoreForTests,
  getMegaVariantKey,
  resolveActiveAgentDisplayAvatarId,
  resolveActiveAgentMegaForm,
  setPreferredMegaVariant,
  setPreferredShinyVariant,
  togglePreferredMegaVariant,
  useMegaVariantMap,
  useShinyVariantMap,
} from '@/shared/megaVariantStore';
import {
  clearAvailableProvidersCache,
  setNodeProviderProbes,
} from '@/shared/providerProbesStore';
import { readUserPreference } from '@/shared/userSettings';

afterEach(() => {
  cleanup();
  __resetMegaVariantStoreForTests();
  clearAvailableProvidersCache();
});

const SAMPLE_PROBES: AvailableProviderInfo[] = [
  {
    provider: 'codex',
    installed: true,
    binaryPath: '/usr/local/bin/codex',
    version: '0.118.0',
    supportsManagedAgent: true,
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'high',
    models: [
      {
        id: 'gpt-5.4',
        label: 'GPT-5.4',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ],
  },
  {
    provider: 'claude',
    installed: true,
    binaryPath: '/usr/local/bin/claude',
    version: '2.1.0',
    supportsManagedAgent: true,
    defaultModel: 'deepseek-flash',
    defaultReasoningEffort: 'high',
    models: [
      {
        id: 'claude-opus-4-6',
        label: 'Claude Opus 4.6',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
      },
    ],
  },
  {
    provider: 'opencode',
    installed: true,
    binaryPath: '/usr/local/bin/opencode',
    version: '0.8.0',
    supportsManagedAgent: true,
    defaultModel: null,
    defaultReasoningEffort: null,
    models: [],
  },
];

describe('Track B: provider defaults normalization & hero card runtime bar + Mega UI slots', () => {
  test('normalizeProviderProbeList exposes defaultModel and defaultReasoningEffort and resolves model/effort priority cleanly', () => {
    const { probes } = normalizeProviderProbeList({
      success: true,
      data: {
        providers: [
          {
            provider: 'codex',
            installed: true,
            binaryPath: '/usr/local/bin/codex',
            version: '0.118.0',
            supportsManagedAgent: true,
            defaultModel: 'gpt-6.3-astra',
            defaultReasoningEffort: 'high',
            models: [
              {
                id: 'gpt-5.4',
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
              },
              {
                id: 'gpt-6.3-astra',
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
              },
            ],
          },
          {
            provider: 'claude',
            installed: true,
            binaryPath: '/usr/local/bin/claude',
            version: '2.1.0',
            supportsManagedAgent: true,
            defaultModel: 'deepseek-flash',
            defaultReasoningEffort: null,
            models: [],
          },
        ],
      },
    });

    const codex = probes.find((entry) => entry.provider === 'codex');
    const claude = probes.find((entry) => entry.provider === 'claude');
    expect(codex?.defaultModel).toBe('gpt-6.3-astra');
    expect(codex?.defaultReasoningEffort).toBe('high');
    expect(claude?.defaultModel).toBe('deepseek-flash');
    expect(claude?.defaultReasoningEffort).toBeNull();

    // Priority: provider.defaultModel -> first model -> ''.
    expect(resolveDefaultModelForProvider(codex)).toBe('gpt-6.3-astra');
    expect(resolveDefaultModelForProvider(claude)).toBe('deepseek-flash');
    expect(resolveDefaultModelForProvider(SAMPLE_PROBES[2])).toBe('');

    // Priority: provider.defaultReasoningEffort (if supported) -> model.defaultReasoningEffort -> supported[0] -> ''.
    expect(resolveDefaultEffortForModel(codex, 'gpt-6.3-astra')).toBe('high');
    expect(
      resolveDefaultEffortForModel(
        {
          ...codex!,
          defaultReasoningEffort: 'unsupported-tier',
        },
        'gpt-6.3-astra',
      ),
    ).toBe('medium');
    expect(
      resolveDefaultEffortForModel(
        {
          ...codex!,
          defaultReasoningEffort: null,
          models: [{ id: 'bare', supportedReasoningEfforts: ['low', 'high'] }],
        },
        'bare',
      ),
    ).toBe('low');
    expect(resolveDefaultEffortForModel(claude, 'deepseek-flash')).toBe('');

    // Effective runtime resolution for legacy null records: fills real defaults and never fabricates supported[0].
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: null, reasoningEffort: null },
        codex,
      ),
    ).toEqual({
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      isMaxTier: false,
      effectiveServiceTier: null,
      serviceTierSource: 'unsupported',
    });
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
        codex,
      ),
    ).toEqual({
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      isMaxTier: true,
      effectiveServiceTier: null,
      serviceTierSource: 'unsupported',
    });
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: null, reasoningEffort: null },
        {
          ...codex!,
          defaultModel: 'bare',
          defaultReasoningEffort: null,
          models: [{ id: 'bare', supportedReasoningEfforts: ['none', 'low', 'high'] }],
        },
      ),
    ).toEqual({
      provider: 'codex',
      model: 'bare',
      reasoningEffort: null,
      isMaxTier: false,
      effectiveServiceTier: null,
      serviceTierSource: 'unsupported',
    });
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'opencode', model: null, reasoningEffort: null },
        SAMPLE_PROBES[2],
      ),
    ).toEqual({
      provider: 'opencode',
      model: null,
      reasoningEffort: null,
      isMaxTier: false,
      effectiveServiceTier: null,
      serviceTierSource: 'unsupported',
    });
  });

  test('AgentHeroCard keeps 3 clean actions (单聊/目录/编辑, no 换引擎) and AgentRuntimeControlCard renders two rows (Engine→Model→Effort + History) with strict order and always-visible effort dropdown', () => {
    const onUpdateRuntime = vi.fn();
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard',
      nodeId: 'local',
      name: '工程 2 号',
      avatarPokemonId: 6,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 6,
      expTokens: 46_662_000,
    });
    const baseAgent: AgentRecord = {
      id: 'agent-charizard',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '工程 2 号',
      isCoordinator: true,
      provider: 'codex',
      model: null,
      reasoningEffort: null,
      sessionId: 'sess-abcdef123456',
      avatarPokemonId: 6,
      workspaceDir: '/tmp/charizard',
      launchCwd: '/tmp/charizard',
      status: 'active',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };

    const { rerender } = render(
      <div>
        <AgentHeroCard
          agent={baseAgent}
          pokemonSpec={charizardSpec}
          partnerName="喷火龙"
          partnerDexMeta={getPokemonDexMeta(6)}
          progression={progression}
          liveStatus="idle"
          isNodeOffline={false}
          availableProviders={SAMPLE_PROBES}
          testIdPrefix="agent-drawer"
          onOpenDm={vi.fn()}
          onOpenWorkspace={vi.fn()}
          onEditAgent={vi.fn()}
        />
        <AgentRuntimeControlCard
          agent={baseAgent}
          availableProviders={SAMPLE_PROBES}
          liveStatus="idle"
          isNodeOffline={false}
          testIdPrefix="agent-drawer"
          onUpdateRuntime={onUpdateRuntime}
        />
      </div>,
    );

    // Coordinator badge stays visible inside hero card; redundant 换引擎 button is removed (only 单聊/目录/编辑 remain).
    expect(screen.getByTestId('agent-drawer-coordinator-badge').textContent).toBe('总控');
    const heroCard = screen.getByTestId('agent-drawer-progression');
    expect(within(heroCard).queryByText('引擎')).toBeNull();
    expect(screen.queryByTestId('agent-drawer-switch-provider-btn')).toBeNull();
    expect(screen.getByTestId('agent-drawer-action-dm')).toBeTruthy();
    expect(screen.getByTestId('agent-drawer-action-workspace')).toBeTruthy();
    expect(screen.getByTestId('agent-drawer-action-edit')).toBeTruthy();

    // Two-row AgentRuntimeControlCard sits outside/below hero card and strictly orders Engine -> Model -> Effort on Row 1.
    const controlCard = screen.getByTestId('agent-drawer-runtime-control-card');
    expect(heroCard.contains(controlCard)).toBe(false);
    expect(controlCard.getAttribute('data-runtime-locked')).toBe('false');
    expect(screen.getByTestId('agent-drawer-provider-badge').textContent).toBe('codex');

    const engineTrigger = screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement;
    const modelTrigger = screen.getByTestId('agent-drawer-runtime-model') as HTMLButtonElement;
    const effortTrigger = screen.getByTestId('agent-drawer-runtime-effort') as HTMLButtonElement;
    const historyTrigger = screen.getByTestId('agent-drawer-runtime-history') as HTMLButtonElement;

    // Strict DOM order: Engine precedes Model, Model precedes Effort.
    expect(engineTrigger.compareDocumentPosition(modelTrigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modelTrigger.compareDocumentPosition(effortTrigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(modelTrigger.getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(modelTrigger.textContent).toBe('GPT-6.3 Astra');
    expect(effortTrigger.textContent).toBe('high');
    expect(controlCard.textContent).not.toContain('默认');
    // v3.5.22: History & + 新建会话 live on Row 1 header; current session label displays `当前会话 <shortId>`.
    expect(historyTrigger.disabled).toBe(false);
    expect(historyTrigger.textContent).toContain('历史会话');
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toContain('当前会话 123456');

    // Archived agent locks the whole card, shows clear lock copy, and hides dangling model/effort/speed when unavailable.
    const archivedAgent: AgentRecord = {
      ...baseAgent,
      isCoordinator: false,
      provider: 'opencode',
      model: null,
      reasoningEffort: null,
      sessionId: null,
      status: 'archived',
    };
    rerender(
      <AgentRuntimeControlCard
        agent={archivedAgent}
        availableProviders={SAMPLE_PROBES}
        liveStatus="offline"
        isNodeOffline={false}
        testIdPrefix="agent-drawer"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );

    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-runtime-locked')).toBe('true');
    expect((screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('agent-drawer-runtime-model')).toBeNull();
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('当前会话 未绑定');
    expect((screen.getByTestId('agent-drawer-runtime-history') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-drawer-runtime-lock-hint').textContent).toBe('已归档不可切换');

    // v3.5.20: Model without independent reasoning efforts hides dangling `· —`, and duplicate MEGA badge is omitted from control card.
    rerender(
      <AgentRuntimeControlCard
        agent={{
          ...baseAgent,
          provider: 'agy',
          model: 'gemini-4-neon-xhigh',
          reasoningEffort: null,
        }}
        availableProviders={[
          {
            provider: 'agy',
            installed: true,
            binaryPath: '/usr/local/bin/agy',
            version: '1.0.0',
            supportsManagedAgent: true,
            defaultModel: 'gemini-4-neon-xhigh',
            defaultReasoningEffort: null,
            models: [{ id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon' }],
          },
        ]}
        liveStatus="idle"
        isNodeOffline={false}
        megaForm={{
          basePokemonId: 6,
          formId: 10034,
          variant: 'x',
          kind: 'mega',
          chineseName: '超级喷火龙 X',
          types: ['火', '龙'],
          ability: '硬爪',
        }}
        testIdPrefix="agent-drawer"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );
    expect(screen.getByTestId('agent-drawer-runtime-model').textContent).toBe('Gemini 4 Neon');
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();
  });

  test('AgentHeroCard Mega UI slots render MEGA/PRIMAL badges, swap sprite/types/ability, and support dual-Mega X/Y variant toggling', () => {
    const onToggleMegaVariant = vi.fn();
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard',
      nodeId: 'local',
      name: '工程 2 号',
      avatarPokemonId: 6,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 6,
      expTokens: 46_662_000,
    });
    const megaX: AgentHeroMegaForm = {
      basePokemonId: 6,
      formId: 10034,
      variant: 'x',
      kind: 'mega',
      chineseName: '超级喷火龙X',
      englishName: 'Mega Charizard X',
      types: ['火', '龙'],
      ability: '硬爪',
    };

    const { rerender } = render(
      <AgentHeroCard
        agent={{
          id: 'agent-charizard',
          name: '工程 2 号',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          avatarPokemonId: 6,
          status: 'active',
        }}
        pokemonSpec={charizardSpec}
        partnerName="喷火龙"
        partnerDexMeta={getPokemonDexMeta(6)}
        progression={progression}
        liveStatus="busy"
        isNodeOffline={false}
        megaForm={megaX}
        hasDualMega
        onToggleMegaVariant={onToggleMegaVariant}
        testIdPrefix="agent-drawer"
      />,
    );

    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA X');
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('超级喷火龙X');
    expect(screen.getByTestId('agent-drawer-pokemon-types').textContent).toBe('火 / 龙');
    expect(screen.getByTestId('agent-drawer-pokemon-abilities').textContent).toBe('硬爪');

    const spriteImg = screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement;
    expect(spriteImg.getAttribute('src')).toBe('/avatars/pokemon/10034.png');

    const btnX = screen.getByTestId('agent-drawer-mega-variant-x');
    const btnY = screen.getByTestId('agent-drawer-mega-variant-y');
    expect(btnX.getAttribute('aria-pressed')).toBe('true');
    expect(btnY.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(btnY);
    expect(onToggleMegaVariant).toHaveBeenCalledWith('y');

    // Primal reversion variant hides dual toggle and renders 原始回归 stage pill.
    const primalGroudon: AgentHeroMegaForm = {
      basePokemonId: 383,
      formId: 10078,
      variant: 'default',
      kind: 'primal',
      chineseName: '原始固拉多',
      types: ['地面', '火'],
      ability: '终结之地',
    };
    rerender(
      <AgentHeroCard
        agent={{
          id: 'agent-groudon',
          name: '固拉多',
          isCoordinator: false,
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          avatarPokemonId: 383,
          status: 'active',
        }}
        pokemonSpec={charizardSpec}
        partnerName="固拉多"
        partnerDexMeta={getPokemonDexMeta(383)}
        progression={progression}
        liveStatus="idle"
        isNodeOffline={false}
        megaForm={primalGroudon}
        hasDualMega={false}
        testIdPrefix="agent-drawer"
      />,
    );

    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('原始回归');
    expect(screen.queryByTestId('agent-drawer-mega-variant-toggle')).toBeNull();
  });
});

describe('Mega Evolution full-site wiring (store, Hero Card auto-switch, Group Chat & Lakeside Home)', () => {
  test('megaVariantStore persists X/Y preferences in localStorage and drives end-to-end Mega X -> Mega Y -> normal reversion on AgentHeroCard', () => {
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard',
      nodeId: 'local',
      name: '工程 2 号',
      avatarPokemonId: 6,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 6,
      expTokens: 46_662_000,
    });

    function LiveMegaHeroHarness({ effort }: { effort: string }) {
      const variantMap = useMegaVariantMap();
      const key = getMegaVariantKey('local', 'agent-charizard');
      const agent = {
        id: 'agent-charizard',
        name: '工程 2 号',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: effort,
        avatarPokemonId: 6,
        status: 'active' as const,
      };
      const activeMega = resolveActiveAgentMegaForm(agent, SAMPLE_PROBES, variantMap[key]);
      return (
        <AgentHeroCard
          agent={agent}
          pokemonSpec={charizardSpec}
          partnerName="喷火龙"
          partnerDexMeta={getPokemonDexMeta(6)}
          progression={progression}
          liveStatus="idle"
          isNodeOffline={false}
          availableProviders={SAMPLE_PROBES}
          megaForm={activeMega}
          hasDualMega={hasDualMegaForms(6)}
          onToggleMegaVariant={(variant) =>
            setPreferredMegaVariant('local', 'agent-charizard', variant)
          }
          testIdPrefix="agent-drawer"
        />
      );
    }

    // 1. Highest tier (`xhigh`) auto-transforms Charizard into Mega Charizard X (default variant).
    const { rerender } = render(<LiveMegaHeroHarness effort="xhigh" />);
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA X');
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('超级喷火龙 X');
    expect(screen.getByTestId('agent-drawer-pokemon-types').textContent).toBe('火 / 龙');
    expect(screen.getByTestId('agent-drawer-pokemon-abilities').textContent).toBe('硬爪');
    const stageImgX = screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement;
    expect(stageImgX.getAttribute('src')).toBe('/avatars/pokemon/10034.png');

    // 2. Click Y button -> flips live to Mega Charizard Y & persists to localStorage.
    fireEvent.click(screen.getByTestId('agent-drawer-mega-variant-y'));
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA Y');
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('超级喷火龙 Y');
    expect(screen.getByTestId('agent-drawer-pokemon-types').textContent).toBe('火 / 飞行');
    expect(screen.getByTestId('agent-drawer-pokemon-abilities').textContent).toBe('日照');
    const stageImgY = screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement;
    expect(stageImgY.getAttribute('src')).toBe('/avatars/pokemon/10035.png');

    const persistedMega = readUserPreference<Record<string, string>>('agentMegaVariants', {});
    expect(persistedMega).toEqual({
      'local:agent-charizard': 'y',
    });
    const mirrorRaw = window.localStorage.getItem('user-preferences');
    expect(mirrorRaw).toBeTruthy();
    expect((JSON.parse(mirrorRaw!) as { agentMegaVariants?: Record<string, string> }).agentMegaVariants).toEqual({
      'local:agent-charizard': 'y',
    });

    // 3. Lower reasoning tier (`high`) -> reverts cleanly to normal Charizard.
    rerender(<LiveMegaHeroHarness effort="high" />);
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active')).toBe('false');
    expect(screen.queryByTestId('agent-drawer-stage-mega-pill')).toBeNull();
    expect(screen.queryByTestId('agent-drawer-mega-variant-toggle')).toBeNull();
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('喷火龙');
    const stageImgBase = screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement;
    expect(stageImgBase.getAttribute('src')).toBe('/avatars/pokemon/6.png');

    // 4. Primal Groudon (#383) resolves cleanly at max tier (`max` on claude-opus-4-6), ineligible #25 returns null.
    const primalForm = resolveActiveAgentMegaForm(
      {
        provider: 'claude',
        model: 'claude-opus-4-6',
        reasoningEffort: 'max',
        avatarPokemonId: 383,
      },
      SAMPLE_PROBES,
    );
    expect(primalForm?.formId).toBe(10078);
    expect(primalForm?.kind).toBe('primal');
    expect(primalForm?.chineseName).toBe('原始固拉多');

    expect(
      resolveActiveAgentMegaForm(
        {
          provider: 'claude',
          model: 'claude-opus-4-6',
          reasoningEffort: 'max',
          avatarPokemonId: 25,
        },
        SAMPLE_PROBES,
      ),
    ).toBeNull();

    // 5. togglePreferredMegaVariant cycles cleanly between x and y (Mewtwo defaults to y -> flips to x).
    expect(togglePreferredMegaVariant('local', 'agent-mewtwo', { basePokemonId: 150 })).toBe('x');
    expect(togglePreferredMegaVariant('local', 'agent-mewtwo', { basePokemonId: 150 })).toBe('y');
  });

  test('pokemonAvatars, Group Chat agentAvatarIndex, and Lakeside Home render active Mega/Primal sprites seamlessly', () => {
    // 1. getPokemonAvatarById & readAvatarPokemonId accept Mega/Primal IDs and reject invalid IDs.
    const megaCharizardX = getPokemonAvatarById(10034);
    expect(megaCharizardX?.id).toBe(10034);
    expect(megaCharizardX?.name).toBe('超级喷火龙 X');
    expect(megaCharizardX?.src).toBe('/avatars/pokemon/10034.png');
    expect(getPokemonEasterEggTitle(10034)).toBe('老喷');
    expect(readAvatarPokemonId({ avatarPokemonId: 10034 })).toBe(10034);

    const primalGroudonSpec = getPokemonAvatarById(10078);
    expect(primalGroudonSpec?.id).toBe(10078);
    expect(primalGroudonSpec?.name).toBe('原始固拉多');
    expect(primalGroudonSpec?.src).toBe('/avatars/pokemon/10078.png');

    expect(getPokemonAvatarById(99999)).toBeNull();
    expect(readAvatarPokemonId({ avatarPokemonId: 99999 })).toBeNull();

    // Render PokemonAvatar with Mega spec directly.
    render(<PokemonAvatar spec={megaCharizardX!} label="工程 2 号" size="md" />);
    const renderedImg = screen.getByAltText('超级喷火龙 X') as HTMLImageElement;
    expect(renderedImg.getAttribute('src')).toBe('/avatars/pokemon/10034.png');

    // 2. buildAgentAvatarIndex({ resolveMega: true }) propagates active Mega formId into Group Chat & Lakeside Home.
    setNodeProviderProbes('local', SAMPLE_PROBES);
    const sampleAgents = [
      {
        id: 'agent-charizard',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '工程 2 号',
        sessionId: 'sess-charizard',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        status: 'active',
        alive: true,
        busy: false,
        avatarPokemonId: 6,
      },
      {
        id: 'agent-gengar',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '幽灵工程师',
        sessionId: 'sess-gengar',
        isCoordinator: false,
        provider: 'claude',
        model: 'claude-opus-4-6',
        reasoningEffort: 'max',
        status: 'active',
        alive: true,
        busy: true,
        avatarPokemonId: 94,
      },
      {
        id: 'agent-normal',
        nodeId: 'local',
        nodeName: 'MacBook',
        name: '普通喷火龙',
        sessionId: 'sess-normal',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        status: 'active',
        alive: true,
        busy: false,
        avatarPokemonId: 6,
      },
    ];

    // Default (resolveMega omitted) preserves raw base IDs for legacy callers.
    const baseIndex = buildAgentAvatarIndex(sampleAgents);
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-charizard' }, baseIndex),
    ).toBe(6);

    // With resolveMega: true -> Mega Charizard X (10034), Mega Gengar (10038), normal stays 6.
    const megaIndexX = buildAgentAvatarIndex(sampleAgents, { resolveMega: true });
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-charizard' }, megaIndexX),
    ).toBe(10034);
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-gengar' }, megaIndexX),
    ).toBe(10038);
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-normal' }, megaIndexX),
    ).toBe(6);

    // Group Chat member hydration picks up Mega formId 10034.
    const hydratedMembers = hydrateMembersWithAgentAvatarIndex(
      [
        {
          memberId: 'session:local:agent-charizard:sess-charizard',
          agentId: 'agent-charizard',
          taskId: 'agent-charizard',
          taskTitle: '工程 2 号',
          taskStatus: 'in_progress',
          repos: [],
          sessionId: 'sess-charizard',
          sessionLabel: '工程 2 号',
          nodeId: 'local',
          nodeName: 'MacBook',
          provider: 'codex',
          mentionHandle: '@工程 2 号',
          alive: true,
          busy: false,
          role: 'member',
          state: 'idle',
          lastMessageAt: null,
          messageCount: 0,
        },
      ],
      megaIndexX,
    );
    expect((hydratedMembers[0] as { avatarPokemonId?: number | null }).avatarPokemonId).toBe(10034);

    // Toggle Charizard preference to Y -> rebuilt index flips immediately to 10035.
    setPreferredMegaVariant('local', 'agent-charizard', 'y');
    const megaIndexY = buildAgentAvatarIndex(sampleAgents, { resolveMega: true });
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-charizard' }, megaIndexY),
    ).toBe(10035);
    expect(
      lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-gengar' }, megaIndexY),
    ).toBe(10038);
  });

  test('AgentHeroCard + AgentRuntimeControlCard Mega/Primal visual themes (Mega X sky, Mega Y rose, Primal Groudon lava amber, Primal Kyogre deep-sea), inline model/effort dropdowns, and busy lock', async () => {
    const onUpdateRuntime = vi.fn();
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard',
      nodeId: 'local',
      name: '工程 2 号',
      avatarPokemonId: 6,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 6,
      expTokens: 46_662_000,
    });
    const makeAgent = (overrides: Partial<AgentRecord> = {}): AgentRecord => ({
      id: 'agent-charizard',
      nodeId: 'local',
      nodeName: 'MacBook',
      name: '工程 2 号',
      isCoordinator: false,
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      sessionId: 'sess-char-001',
      avatarPokemonId: 6,
      workspaceDir: '/tmp/charizard',
      launchCwd: '/tmp/charizard',
      status: 'active',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      ...overrides,
    });

    const renderPair = (
      agentOverrides: Partial<AgentRecord> = {},
      options: {
        liveStatus?: 'busy' | 'idle' | 'offline';
        megaForm?: AgentHeroMegaForm | null;
        hasDualMega?: boolean;
      } = {},
    ) => {
      const ag = makeAgent(agentOverrides);
      const resolvedMega =
        options.megaForm !== undefined
          ? options.megaForm
          : resolveActiveAgentMegaForm(ag, SAMPLE_PROBES);
      return (
        <div>
          <AgentHeroCard
            agent={ag}
            pokemonSpec={charizardSpec}
            partnerName="喷火龙"
            partnerDexMeta={getPokemonDexMeta(ag.avatarPokemonId ?? 6)}
            progression={progression}
            liveStatus={options.liveStatus ?? 'idle'}
            isNodeOffline={false}
            availableProviders={SAMPLE_PROBES}
            megaForm={resolvedMega}
            hasDualMega={options.hasDualMega}
            testIdPrefix="agent-drawer"
          />
          <AgentRuntimeControlCard
            agent={ag}
            availableProviders={SAMPLE_PROBES}
            liveStatus={options.liveStatus ?? 'idle'}
            isNodeOffline={false}
            megaForm={resolvedMega}
            testIdPrefix="agent-drawer"
            onUpdateRuntime={onUpdateRuntime}
          />
        </div>
      );
    };

    const { rerender } = render(renderPair());

    // 1. Normal tier: normal theme, enabled inline dropdowns, selecting model & effort calls onUpdateRuntime immediately.
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('normal');
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-mega-theme')).toBe('normal');
    expect(screen.getByTestId('agent-drawer-pokemon-types').className).not.toContain('text-fuchsia');

    // Open model dropdown -> switch to GPT-5.4 (draft only, 0 eager calls) -> Apply calls onUpdateRuntime with model & kept effort.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('GPT-5.4'));
    expect(onUpdateRuntime).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    expect(onUpdateRuntime).toHaveBeenCalledWith({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
    await waitFor(() => {
      expect(screen.queryByTestId('agent-drawer-runtime-confirm-strip')).toBeNull();
    });

    // Open reasoning effort dropdown -> switch to 'xhigh' (draft only) -> Apply calls onUpdateRuntime.
    onUpdateRuntime.mockClear();
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));
    expect(onUpdateRuntime).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    expect(onUpdateRuntime).toHaveBeenCalledWith({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
    });
    await waitFor(() => {
      expect(screen.queryByTestId('agent-drawer-runtime-confirm-strip')).toBeNull();
    });

    // 2. Mega X visual theme: electric blue shell/control-card + neon fuchsia types & abilities.
    rerender(renderPair({ reasoningEffort: 'xhigh' }));
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-x');
    expect(screen.getByTestId('agent-drawer-progression').className).toContain('bg-sky-400');
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-mega-theme')).toBe('mega-x');
    expect(screen.getByTestId('agent-drawer-pokemon-types').className).toContain('text-fuchsia-600');
    expect(screen.getByTestId('agent-drawer-pokemon-abilities').className).toContain('text-fuchsia-600');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA X');
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();

    // 3. Mega Y visual theme: rose shell/control-card.
    rerender(
      renderPair(
        { reasoningEffort: 'xhigh' },
        {
          megaForm: {
            basePokemonId: 6,
            formId: 10035,
            variant: 'y',
            kind: 'mega',
            chineseName: '超级喷火龙 Y',
            types: ['火', '飞行'],
            ability: '日照',
          },
          hasDualMega: true,
        },
      ),
    );
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-y');
    expect(screen.getByTestId('agent-drawer-progression').className).toContain('bg-rose-500');
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-mega-theme')).toBe('mega-y');

    // 4. Primal Groudon (10078): amber gold border + lava dark-red stage; Primal Kyogre (10077): deep-sea theme.
    rerender(
      renderPair({
        id: 'agent-groudon',
        name: '固拉多',
        provider: 'claude',
        model: 'claude-opus-4-6',
        reasoningEffort: 'max',
        avatarPokemonId: 383,
      }),
    );
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('primal-groudon');
    expect(screen.getByTestId('agent-drawer-progression').className).toContain('bg-amber-400');
    expect(screen.getByTestId('agent-drawer-sprite-stage').className).toContain('#4A1818');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('原始回归');
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();

    rerender(
      renderPair({
        id: 'agent-kyogre',
        name: '盖欧卡',
        provider: 'claude',
        model: 'claude-opus-4-6',
        reasoningEffort: 'max',
        avatarPokemonId: 382,
      }),
    );
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('primal-kyogre');
    expect(screen.getByTestId('agent-drawer-sprite-stage').className).toContain('#0C2D4D');

    // 5. Busy lock: liveStatus === 'busy' disables ALL two-row runtime control card controls with busy tooltip.
    rerender(renderPair({ reasoningEffort: 'xhigh' }, { liveStatus: 'busy' }));

    const busyEngineSelect = screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement;
    const busyModelSelect = screen.getByTestId('agent-drawer-runtime-model') as HTMLButtonElement;
    const busyEffortSelect = screen.getByTestId('agent-drawer-runtime-effort') as HTMLButtonElement;
    const busyHistorySelect = screen.getByTestId('agent-drawer-runtime-history') as HTMLButtonElement;
    const busyRefreshBtn = screen.getByTestId('agent-drawer-runtime-refresh-btn') as HTMLButtonElement;

    for (const control of [busyEngineSelect, busyModelSelect, busyEffortSelect, busyHistorySelect, busyRefreshBtn]) {
      expect(control.disabled).toBe(true);
      expect(control.title).toBe('正在处理任务，完成后可切换');
    }
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-runtime-locked')).toBe('true');
  });

  test('Shiny Black Rayquaza (#384) toggles cleanly in BOTH normal and Mega forms with obsidian-gold themes and full-site avatar propagation', () => {
    const rayquazaSpec = resolveAgentPokemonSpec({
      id: 'agent-rayquaza',
      nodeId: 'local',
      name: '裂空座',
      avatarPokemonId: 384,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 384,
      expTokens: 52_000_000,
    });

    function LiveRayquazaHarness({ effort }: { effort: string }) {
      const shinyMap = useShinyVariantMap();
      const key = getMegaVariantKey('local', 'agent-rayquaza');
      const agent: AgentRecord = {
        id: 'agent-rayquaza',
        nodeId: 'local',
        name: '裂空座',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: effort,
        avatarPokemonId: 384,
        sessionId: 'sess-rayquaza',
        workspaceDir: '/tmp/rayquaza',
        launchCwd: '/tmp/rayquaza',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'active',
        alive: true,
        busy: false,
      };
      const activeMega = resolveActiveAgentMegaForm(agent, SAMPLE_PROBES);
      const isShiny = shinyMap[key] === 'shiny';
      return (
        <div>
          <AgentHeroCard
            agent={agent}
            pokemonSpec={rayquazaSpec}
            partnerName="烈空坐"
            partnerDexMeta={getPokemonDexMeta(384)}
            progression={progression}
            liveStatus="idle"
            isNodeOffline={false}
            availableProviders={SAMPLE_PROBES}
            megaForm={activeMega}
            isShiny={isShiny}
            hasShinyVariant={hasPokemonShinyForm(384)}
            onToggleShinyVariant={(variant) =>
              setPreferredShinyVariant('local', 'agent-rayquaza', variant)
            }
            testIdPrefix="agent-drawer"
          />
          <AgentRuntimeControlCard
            agent={agent}
            availableProviders={SAMPLE_PROBES}
            liveStatus="idle"
            isNodeOffline={false}
            megaForm={activeMega}
            isShiny={isShiny}
            testIdPrefix="agent-drawer"
          />
        </div>
      );
    }

    // 1. Normal tier (high): starts green Rayquaza with bottom-left 通常 | 黑色 ★ capsule
    const { rerender } = render(<LiveRayquazaHarness effort="high" />);
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active')).toBe('false');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-shiny-active')).toBe('false');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('normal');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/384.png');
    expect(screen.getByTestId('agent-drawer-shiny-variant-normal').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('agent-drawer-shiny-variant-shiny').getAttribute('aria-pressed')).toBe('false');

    // 2. Click 黑色 ★ -> transforms live into Black Rayquaza (384-shiny.png) + shiny-obsidian theme + localStorage persistence
    fireEvent.click(screen.getByTestId('agent-drawer-shiny-variant-shiny'));
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-shiny-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('shiny-obsidian');
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-mega-theme')).toBe('shiny-obsidian');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('闪光 ★');
    expect(screen.queryByTestId('agent-drawer-shiny-badge')).toBeNull();
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('黑色烈空坐');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/384-shiny.png');
    expect(readUserPreference<Record<string, string>>('agentShinyVariants', {})).toEqual({
      'local:agent-rayquaza': 'shiny',
    });

    // 3. Upgrade effort to max tier (xhigh) -> auto-transforms into Shiny Black Mega Rayquaza (10079-shiny.png) + mega-shiny-obsidian gold theme
    rerender(<LiveRayquazaHarness effort="xhigh" />);
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-shiny-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA ★');
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('黑色超级烈空坐');
    expect(screen.getByTestId('agent-drawer-pokemon-abilities').textContent).toBe('德尔塔气流');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/10079-shiny.png');

    // 4. Full-site avatar index propagation (Group Chat, Sidebar, Lakeside Home)
    setNodeProviderProbes('local', SAMPLE_PROBES);
    const shinyMegaAgent = {
      id: 'agent-rayquaza',
      nodeId: 'local',
      name: '裂空座',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      avatarPokemonId: 384,
      status: 'active',
    };
    const shinyNormalAgent = { ...shinyMegaAgent, reasoningEffort: 'high' };
    expect(resolveActiveAgentDisplayAvatarId(shinyNormalAgent)).toBe(20384);
    expect(resolveActiveAgentDisplayAvatarId(shinyMegaAgent)).toBe(30079);

    const megaIndex = buildAgentAvatarIndex([shinyMegaAgent], { resolveMega: true });
    const megaAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId: 'local', agentId: 'agent-rayquaza' },
      megaIndex,
    );
    expect(megaAvatarId).toBe(30079);
    expect(getPokemonAvatarById(megaAvatarId)?.src).toBe('/avatars/pokemon/10079-shiny.png');
    expect(getPokemonEasterEggTitle(megaAvatarId)).toBe('天空之龙');

    const normalIndex = buildAgentAvatarIndex([shinyNormalAgent], { resolveMega: true });
    const normalAvatarId = lookupAuthoritativeAvatarPokemonId(
      { nodeId: 'local', agentId: 'agent-rayquaza' },
      normalIndex,
    );
    expect(normalAvatarId).toBe(20384);
    expect(getPokemonAvatarById(normalAvatarId)?.src).toBe('/avatars/pokemon/384-shiny.png');
    expect(getPokemonEasterEggTitle(normalAvatarId)).toBe('天空之龙');

    // 5. Switch back to 通常 -> reverts cleanly to green Mega Rayquaza (10079.png) and clears localStorage key
    fireEvent.click(screen.getByTestId('agent-drawer-shiny-variant-normal'));
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-shiny-active')).toBe('false');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-x');
    expect(screen.getByTestId('agent-drawer-partner-name').textContent).toBe('超级烈空坐');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/10079.png');
    expect(readUserPreference<Record<string, string>>('agentShinyVariants', {})).toEqual({});
  });

  test('Universal Shiny works for Dual-Mega Charizard (X/Y + Shiny coexist), Starlight Mew (#151), and Obsidian Primal Groudon (#383/#10078)', () => {
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard',
      nodeId: 'local',
      name: '工程 2 号',
      avatarPokemonId: 6,
    });
    const progression = resolveAgentProgression({
      avatarPokemonId: 6,
      expTokens: 52_000_000,
    });

    function DualMegaAndShinyHarness() {
      const megaMap = useMegaVariantMap();
      const shinyMap = useShinyVariantMap();
      const key = getMegaVariantKey('local', 'agent-charizard');
      const agent: AgentRecord = {
        id: 'agent-charizard',
        nodeId: 'local',
        name: '工程 2 号',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        avatarPokemonId: 6,
        sessionId: 'sess-charizard',
        workspaceDir: '/tmp/charizard',
        launchCwd: '/tmp/charizard',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'active',
        alive: true,
        busy: false,
      };
      const activeMega = resolveActiveAgentMegaForm(agent, SAMPLE_PROBES, megaMap[key]);
      const isShiny = shinyMap[key] === 'shiny';
      return (
        <AgentHeroCard
          agent={agent}
          pokemonSpec={charizardSpec}
          partnerName="喷火龙"
          partnerDexMeta={getPokemonDexMeta(6)}
          progression={progression}
          liveStatus="idle"
          isNodeOffline={false}
          availableProviders={SAMPLE_PROBES}
          megaForm={activeMega}
          hasDualMega={hasDualMegaForms(6)}
          onToggleMegaVariant={(variant) => setPreferredMegaVariant('local', 'agent-charizard', variant)}
          isShiny={isShiny}
          hasShinyVariant={hasPokemonShinyForm(6)}
          onToggleShinyVariant={(variant) => setPreferredShinyVariant('local', 'agent-charizard', variant)}
          testIdPrefix="agent-drawer"
        />
      );
    }

    const { unmount } = render(<DualMegaAndShinyHarness />);
    // Both X/Y toggle AND 通常/闪光 ★ toggle are simultaneously present for Dual-Mega Charizard!
    expect(screen.getByTestId('agent-drawer-mega-variant-toggle')).toBeTruthy();
    expect(screen.getByTestId('agent-drawer-shiny-variant-toggle')).toBeTruthy();

    // Flip Shiny ON while in Mega X -> 10034-shiny.png + MEGA X ★ + starlight mega theme
    fireEvent.click(screen.getByTestId('agent-drawer-shiny-variant-shiny'));
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA X ★');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-shiny-starlight');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/10034-shiny.png');

    // Flip Mega X -> Mega Y while staying Shiny -> 10035-shiny.png + MEGA Y ★ + obsidian mega theme
    fireEvent.click(screen.getByTestId('agent-drawer-mega-variant-y'));
    expect(screen.getByTestId('agent-drawer-stage-mega-pill').textContent).toBe('MEGA Y ★');
    expect(screen.getByTestId('agent-drawer-progression').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');
    expect(
      (screen.getByTestId('agent-drawer-sprite-stage').querySelector('img') as HTMLImageElement).getAttribute('src'),
    ).toBe('/avatars/pokemon/10035-shiny.png');
    unmount();

    // Verify Starlight Mew (#151) & Obsidian Primal Groudon (#383/#10078) avatar propagation
    setPreferredShinyVariant('local', 'agent-mew', 'shiny');
    setPreferredShinyVariant('local', 'agent-groudon', 'shiny');
    setNodeProviderProbes('local', SAMPLE_PROBES);
    const index = buildAgentAvatarIndex(
      [
        {
          id: 'agent-mew',
          nodeId: 'local',
          name: '梦幻',
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          avatarPokemonId: 151,
          status: 'active',
        },
        {
          id: 'agent-groudon',
          nodeId: 'local',
          name: '固拉多',
          provider: 'codex',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          avatarPokemonId: 383,
          status: 'active',
        },
      ],
      { resolveMega: true },
    );
    const mewId = lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-mew' }, index);
    const groudonId = lookupAuthoritativeAvatarPokemonId({ nodeId: 'local', agentId: 'agent-groudon' }, index);
    expect(mewId).toBe(20151);
    expect(getPokemonAvatarById(mewId)?.src).toBe('/avatars/pokemon/151-shiny.png');
    expect(getPokemonAvatarById(mewId)?.englishName).toBe('Shiny MEW');
    expect(groudonId).toBe(30078);
    expect(getPokemonAvatarById(groudonId)?.src).toBe('/avatars/pokemon/10078-shiny.png');
  });

  test('AgentHeroCard keeps Dual-Mega (X/Y) + Shiny pills and 立即进化 in a single flex-wrap bottom bar without overlap on ultra-compact viewports, and preserves light-mode contrast on Obsidian Shiny MAX level', () => {
    const charizardSpec = resolveAgentPokemonSpec({
      id: 'agent-charizard-compact',
      nodeId: 'local',
      name: '老喷紧缩测试',
      avatarPokemonId: 6,
    });
    const progressionWithEvolve = {
      ...resolveAgentProgression({
        avatarPokemonId: 6,
        expTokens: 52_000_000,
      }),
      isMaxLevel: true,
      level: 100,
      availableEvolutions: [
        {
          to: 6,
          trigger: 'level-up' as const,
          minLevel: 36,
        },
      ],
    };
    const agent: AgentRecord = {
      id: 'agent-charizard-compact',
      nodeId: 'local',
      name: '老喷紧缩测试',
      isCoordinator: false,
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      avatarPokemonId: 6,
      sessionId: 'sess-charizard-compact',
      workspaceDir: '/tmp/charizard',
      launchCwd: '/tmp/charizard',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'active',
      alive: true,
      busy: false,
    };
    const megaYForm: AgentHeroMegaForm = {
      basePokemonId: 6,
      formId: 10035,
      variant: 'y',
      kind: 'mega',
      chineseName: '超级喷火龙Y',
      englishName: 'Mega Charizard Y',
      types: ['火', '飞行'],
      ability: '日照',
    };

    const { rerender } = render(
      <div>
        <AgentHeroCard
          agent={agent}
          pokemonSpec={charizardSpec}
          partnerName="喷火龙"
          partnerDexMeta={getPokemonDexMeta(6)}
          progression={progressionWithEvolve}
          liveStatus="idle"
          isNodeOffline={false}
          availableProviders={SAMPLE_PROBES}
          megaForm={megaYForm}
          hasDualMega
          onToggleMegaVariant={vi.fn()}
          isShiny
          hasShinyVariant
          onToggleShinyVariant={vi.fn()}
          maxCardHeight={520}
          testIdPrefix="agent-drawer"
          onOpenProfile={vi.fn()}
          onEvolve={vi.fn()}
        />
        <AgentRuntimeControlCard
          agent={agent}
          availableProviders={SAMPLE_PROBES}
          liveStatus="idle"
          isNodeOffline={false}
          megaForm={megaYForm}
          isShiny
          testIdPrefix="agent-drawer"
        />
      </div>,
    );

    const bottomBar = screen.getByTestId('agent-drawer-stage-bottom-bar');
    const variantControls = screen.getByTestId('agent-drawer-stage-variant-controls');
    const actionControls = screen.getByTestId('agent-drawer-stage-action-controls');
    const megaToggle = screen.getByTestId('agent-drawer-mega-variant-toggle');
    const shinyToggle = screen.getByTestId('agent-drawer-shiny-variant-toggle');
    const evolveBtn = screen.getByTestId('agent-drawer-evolve-btn');

    // Unified flex-wrap bottom bar prevents absolute-positioned pill collisions on compact/narrow cards.
    expect(bottomBar.getAttribute('data-compact-pills')).toBe('true');
    expect(bottomBar.className).toContain('flex-wrap');
    expect(bottomBar.contains(variantControls)).toBe(true);
    expect(bottomBar.contains(actionControls)).toBe(true);
    expect(variantControls.contains(megaToggle)).toBe(true);
    expect(variantControls.contains(shinyToggle)).toBe(true);
    expect(actionControls.contains(evolveBtn)).toBe(true);
    expect(actionControls.className).toContain('ml-auto');
    // Hover-only profile badge is suppressed when right-side stage action (立即进化) is present.
    expect(screen.queryByText('查看档案 ›')).toBeNull();

    // Obsidian Shiny stage (dark background even in light mode) uses luminous gold for LV.100 MAX (never dark brown --gba-gold-text).
    const levelEl = screen.getByTestId('agent-drawer-level');
    expect(levelEl.getAttribute('data-max-level')).toBe('true');
    expect(levelEl.className).toContain('text-[#FDE047]');
    expect(levelEl.className).not.toContain('--gba-gold-text');

    // Runtime control card exposes data-shiny-active and accessible amber-700 light contrast.
    const runtimeCard = screen.getByTestId('agent-drawer-runtime-control-card');
    expect(runtimeCard.getAttribute('data-shiny-active')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-effort').className).toContain('text-amber-700');

    // Inactive shiny button star uses light-safe amber-600 contrast (not washed-out amber-400 on white).
    rerender(
      <AgentHeroCard
        agent={agent}
        pokemonSpec={charizardSpec}
        partnerName="喷火龙"
        partnerDexMeta={getPokemonDexMeta(6)}
        progression={progressionWithEvolve}
        liveStatus="idle"
        isNodeOffline={false}
        availableProviders={SAMPLE_PROBES}
        megaForm={megaYForm}
        hasDualMega
        onToggleMegaVariant={vi.fn()}
        isShiny={false}
        hasShinyVariant
        onToggleShinyVariant={vi.fn()}
        maxCardHeight={520}
        testIdPrefix="agent-drawer"
        onEvolve={vi.fn()}
      />,
    );
    const inactiveStar = screen.getByTestId('agent-drawer-shiny-variant-shiny').querySelector('span[aria-hidden="true"]');
    expect(inactiveStar?.className).toContain('text-amber-600');
    // Variant pill shells use valid Tailwind v3 color-mix translucent surface (never dropped bg-[var(--hex)]/95).
    expect(screen.getByTestId('agent-drawer-mega-variant-toggle').className).toContain('color-mix(in_srgb,var(--surface-card)_95%,transparent)');
    expect(screen.getByTestId('agent-drawer-shiny-variant-toggle').className).toContain('color-mix(in_srgb,var(--surface-card)_95%,transparent)');
  });

  test('v3.5.19: Codex API quota lock shows read-only locked model, disables model/effort overrides, and suppresses false official Mega', () => {
    const codexApiProbes: AvailableProviderInfo[] = [
      {
        provider: 'codex',
        installed: true,
        binaryPath: '/usr/local/bin/codex',
        version: '0.177.4',
        supportsManagedAgent: true,
        defaultModel: 'deepseek-chat',
        defaultReasoningEffort: null,
        quotaAccountKind: 'api',
        quotaLockedModel: 'deepseek-chat',
        models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }],
      },
      {
        provider: 'claude',
        installed: true,
        binaryPath: '/usr/local/bin/claude',
        version: '2.1.300',
        supportsManagedAgent: true,
        defaultModel: 'claude-opus-4-6',
        defaultReasoningEffort: 'high',
        models: [
          {
            id: 'claude-opus-4-6',
            label: 'Claude Opus 4.6',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
          },
        ],
      },
    ];

    const codexAgent: AgentRecord = {
      id: 'agent-codex-api',
      nodeId: 'local',
      name: '裂空座',
      isCoordinator: false,
      provider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      sessionId: 'sess-codex-api',
      avatarPokemonId: 384,
      workspaceDir: '/tmp/agent-codex-api',
      launchCwd: '/tmp/agent-codex-api',
      status: 'active',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      expTokens: 50_000_000,
    };

    // Even though agent record still remembers old official model/effort, API lock suppresses official Mega.
    expect(resolveActiveAgentMegaForm(codexAgent, codexApiProbes)).toBeNull();

    const onUpdateRuntime = vi.fn();
    render(
      <AgentRuntimeControlCard
        agent={codexAgent}
        availableProviders={codexApiProbes}
        liveStatus="idle"
        isNodeOffline={false}
        megaForm={{
          basePokemonId: 384,
          formId: 10079,
          variant: 'default',
          kind: 'mega',
          chineseName: '超级烈空坐',
          englishName: 'Mega Rayquaza',
          types: ['龙', '飞行'],
          ability: '德尔塔气流',
        }}
        onUpdateRuntime={onUpdateRuntime}
        testIdPrefix="agent-drawer"
      />,
    );

    const card = screen.getByTestId('agent-drawer-runtime-control-card');
    expect(card.getAttribute('data-quota-api-locked')).toBe('true');
    expect(card.getAttribute('data-mega-theme')).toBe('normal');
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();

    const lockBanner = screen.getByTestId('agent-drawer-runtime-quota-lock');
    expect(lockBanner.textContent).toContain('由额度池 API 账号锁定为 deepseek-chat');

    const modelBtn = screen.getByTestId('agent-drawer-runtime-model') as HTMLButtonElement;
    expect(modelBtn.disabled).toBe(true);
    expect(modelBtn.textContent).toContain('deepseek-chat');
    // v3.5.20: When quota API lock disables reasoning tiers, dangling `· —` effort selector is hidden.
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();
    expect(onUpdateRuntime).not.toHaveBeenCalled();
  });
});
