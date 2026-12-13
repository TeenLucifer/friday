import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { FastForward, Volume2, VolumeX } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  getEvolutionTriggerLabel,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type EvolveAgentResult,
  type PokemonEvolutionEdge,
} from '@/modules/agents/types';
import { getPokemonChineseName } from '@/modules/group-chat';
import { authenticatedFetch, readApiJson } from '@/shared/api';
import { isLocalNode, normalizePeerId, withNodeApiPrefix } from '@/shared/nodeRouting';
import { readEffectiveReducedMotion } from '@/shared/reducedMotion';
import { PixelCloseIcon } from '@/shared/ui';

export type EvolutionCutsceneStage = 'select' | 'stage1' | 'stage2' | 'stage3' | 'stage4' | 'error';

export type PokemonEvolutionModalProps = {
  open: boolean;
  agent: AgentRecord;
  evolutions: readonly PokemonEvolutionEdge[];
  /** When true, plays the full 4-stage GBA animation without calling the backend evolve API. */
  previewOnly?: boolean;
  /**
   * When true (global auto-evolution popup), allows pressing B or clicking "暂不进化" during
   * Stage 1/2 to cancel evolution, and commits the real evolution API only upon entering Stage 3.
   */
  autoTrigger?: boolean;
  /** Optional target Pokédex ID to start immediately without showing the branch selector. */
  initialTargetPokemonId?: number | null;
  /** Optional override for the evolve mutation (defaults to `AgentsContext.evolveAgent`). */
  onConfirmEvolve?: (targetPokemonId: number) => Promise<EvolveAgentResult | void>;
  /** Called when the user cancels evolution (via "暂不进化" button or B key) before Stage 3. */
  onCancel?: () => void;
  onClose: () => void;
  onEvolved?: (result: { fromPokemonId: number; toPokemonId: number }) => void;
};

/** Official 4-stage GBA evolution timing milestones (ms). */
export const EVOLUTION_STAGE_TIMINGS_MS = {
  stage1End: 1200,
  stage2End: 4300,
  stage3End: 4900,
} as const;

const MUTE_STORAGE_KEY = 'friday.pokemonEvolutionMuted';

const CONVERGE_PARTICLES = Array.from({ length: 16 }, (_, index) => {
  const angleDeg = (index * 360) / 16;
  const rad = (angleDeg * Math.PI) / 180;
  const radius = index % 2 === 0 ? 112 : 88;
  return {
    id: index,
    dx: `${Math.round(Math.cos(rad) * radius)}px`,
    dy: `${Math.round(Math.sin(rad) * radius)}px`,
    delay: `${(index % 4) * 140}ms`,
    size: index % 3 === 0 ? 8 : 6,
  };
});

const BURST_PARTICLES = Array.from({ length: 16 }, (_, index) => {
  const angleDeg = (index * 360) / 16 + 11;
  const rad = (angleDeg * Math.PI) / 180;
  const radius = index % 2 === 0 ? 132 : 98;
  return {
    id: index,
    dx: `${Math.round(Math.cos(rad) * radius)}px`,
    dy: `${Math.round(Math.sin(rad) * radius)}px`,
    color: index % 2 === 0 ? '#fde047' : '#ffffff',
    size: index % 3 === 0 ? 10 : 6,
  };
});

const CELEBRATION_STARS = [
  { id: 0, x: -78, y: -54, delay: '0ms', size: 10 },
  { id: 1, x: 74, y: -58, delay: '180ms', size: 8 },
  { id: 2, x: -88, y: 12, delay: '360ms', size: 8 },
  { id: 3, x: 86, y: 18, delay: '520ms', size: 10 },
  { id: 4, x: -52, y: 66, delay: '260ms', size: 7 },
  { id: 5, x: 56, y: 64, delay: '420ms', size: 7 },
  { id: 6, x: 0, y: -82, delay: '100ms', size: 11 },
  { id: 7, x: -24, y: -72, delay: '640ms', size: 6 },
];

const BACKGROUND_STARS = [
  { id: 0, left: '8%', top: '14%', size: 3, delay: '0s' },
  { id: 1, left: '19%', top: '76%', size: 2, delay: '0.4s' },
  { id: 2, left: '28%', top: '24%', size: 4, delay: '0.8s' },
  { id: 3, left: '42%', top: '12%', size: 2, delay: '0.2s' },
  { id: 4, left: '58%', top: '18%', size: 3, delay: '0.6s' },
  { id: 5, left: '72%', top: '11%', size: 2, delay: '1.1s' },
  { id: 6, left: '85%', top: '28%', size: 4, delay: '0.3s' },
  { id: 7, left: '91%', top: '68%', size: 3, delay: '0.9s' },
  { id: 8, left: '78%', top: '82%', size: 2, delay: '0.5s' },
  { id: 9, left: '14%', top: '48%', size: 3, delay: '1.3s' },
  { id: 10, left: '88%', top: '46%', size: 2, delay: '0.7s' },
  { id: 11, left: '34%', top: '84%', size: 3, delay: '1.0s' },
];

const GBA_EVOLUTION_STYLES = `
@keyframes gba-evo-hop {
  0%, 100% { transform: translateY(0) scale(1); }
  35% { transform: translateY(-10px) scale(1.03, 0.97); }
  55% { transform: translateY(0) scale(0.98, 1.02); }
  75% { transform: translateY(-6px) scale(1.02, 0.98); }
}

@keyframes gba-evo-converge {
  0% {
    transform: translate(var(--dx), var(--dy)) scale(1);
    opacity: 0;
  }
  20% {
    opacity: 0.95;
  }
  100% {
    transform: translate(0, 0) scale(0.35);
    opacity: 0;
  }
}

@keyframes gba-evo-burst {
  0% {
    transform: translate(0, 0) scale(0.4);
    opacity: 1;
  }
  70% {
    opacity: 0.95;
  }
  100% {
    transform: translate(var(--dx), var(--dy)) scale(1.1);
    opacity: 0;
  }
}

@keyframes gba-evo-flash {
  0% { opacity: 0; }
  22% { opacity: 1; }
  65% { opacity: 0.92; }
  100% { opacity: 0; }
}

@keyframes gba-evo-star-twinkle {
  0%, 100% { opacity: 0.25; transform: scale(0.75); }
  50% { opacity: 1; transform: scale(1.15); }
}

@keyframes gba-evo-reveal {
  0% { transform: scale(0.72); filter: brightness(2.8) saturate(0.2); }
  55% { transform: scale(1.08); filter: brightness(1.25) saturate(1.1); }
  100% { transform: scale(1); filter: brightness(1) saturate(1); }
}

@keyframes gba-evo-orbit {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

@keyframes gba-evo-caret {
  0%, 49% { opacity: 1; transform: translateY(0); }
  50%, 100% { opacity: 0.2; transform: translateY(2px); }
}
`;

function readStoredMutePreference(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(MUTE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeStoredMutePreference(muted: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(MUTE_STORAGE_KEY, muted ? '1' : '0');
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

type GbaSynth = {
  playStage1Cue: () => void;
  playStage2Pulse: (stepIndex: number) => void;
  playStage3Flash: () => void;
  playStage4Fanfare: () => void;
  close: () => void;
};

/** Gentle 8-bit chiptune synthesizer using Web Audio API with zero-throw fallback. */
function createGbaSynth(isMutedRef: { current: boolean }): GbaSynth {
  let ctx: AudioContext | null = null;

  const getContext = (): AudioContext | null => {
    if (isMutedRef.current || typeof window === 'undefined') return null;
    if (ctx) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      return ctx;
    }
    try {
      const AudioCtx =
        window.AudioContext
        || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      ctx = new AudioCtx();
      return ctx;
    } catch {
      return null;
    }
  };

  const playTone = (
    frequency: number,
    startOffsetSec: number,
    durationSec: number,
    type: OscillatorType = 'triangle',
    peakGain = 0.04,
  ) => {
    const audioCtx = getContext();
    if (!audioCtx) return;
    try {
      const now = audioCtx.currentTime + startOffsetSec;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(frequency, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch {
      // Silently degrade when audio playback is blocked or unsupported.
    }
  };

  return {
    playStage1Cue: () => {
      playTone(523.25, 0, 0.14, 'triangle', 0.04); // C5
      playTone(659.25, 0.14, 0.18, 'triangle', 0.04); // E5
      playTone(783.99, 0.30, 0.24, 'triangle', 0.045); // G5
    },
    playStage2Pulse: (stepIndex: number) => {
      const notes = [392.0, 493.88, 587.33, 659.25, 783.99];
      const base = notes[stepIndex % notes.length] ?? 523.25;
      const pitchBoost = Math.min(1.28, 1 + stepIndex * 0.014);
      playTone(base * pitchBoost, 0, 0.06, 'square', 0.022);
    },
    playStage3Flash: () => {
      playTone(783.99, 0, 0.14, 'triangle', 0.045);
      playTone(1046.5, 0.08, 0.26, 'triangle', 0.05);
    },
    playStage4Fanfare: () => {
      // Classic upbeat 8-bit victory arpeggio (C5 -> E5 -> G5 -> C6)
      playTone(523.25, 0.0, 0.13, 'square', 0.032);
      playTone(659.25, 0.12, 0.13, 'square', 0.032);
      playTone(783.99, 0.24, 0.13, 'square', 0.035);
      playTone(1046.5, 0.37, 0.48, 'square', 0.038);
      // Warm triangle harmony underlay
      playTone(523.25, 0.37, 0.48, 'triangle', 0.04);
      playTone(659.25, 0.37, 0.48, 'triangle', 0.035);
    },
    close: () => {
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}

function getPokemonDisplayName(pokemonId: number): string {
  return getPokemonChineseName(pokemonId) || `#${String(pokemonId).padStart(4, '0')}`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

function PokemonEvolutionModalInner({
  agent,
  evolutions,
  previewOnly = false,
  autoTrigger = false,
  initialTargetPokemonId = null,
  onConfirmEvolve,
  onCancel,
  onClose,
  onEvolved,
}: Omit<PokemonEvolutionModalProps, 'open'>) {
  const agentsCtx = useAgentsOptional();

  // Snapshot the starting partner so mid-animation context refreshes do not reset the cutscene.
  const initialSpec = useMemo(() => resolveAgentPokemonSpec(agent), [agent]);
  const initialFromId = agent.avatarPokemonId ?? initialSpec.id;

  const [snapshot] = useState(() => ({
    agentId: agent.id,
    nodeId: normalizePeerId(agent.nodeId),
    agentName: agent.name,
    fromPokemonId: initialFromId,
    fromName: getPokemonDisplayName(initialFromId),
  }));

  const resolvedInitialTarget = useMemo(() => {
    if (typeof initialTargetPokemonId === 'number' && initialTargetPokemonId > 0) {
      return initialTargetPokemonId;
    }
    if (evolutions.length === 1) {
      return evolutions[0]!.to;
    }
    return null;
  }, [evolutions, initialTargetPokemonId]);

  const [stage, setStage] = useState<EvolutionCutsceneStage>(
    resolvedInitialTarget !== null ? 'stage1' : 'select',
  );
  const [activeRunTargetId, setActiveRunTargetId] = useState<number | null>(resolvedInitialTarget);
  const [showingTargetSilhouette, setShowingTargetSilhouette] = useState(false);
  const [typedLength, setTypedLength] = useState(0);
  const [muted, setMuted] = useState<boolean>(() => readStoredMutePreference());
  const [apiPending, setApiPending] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);

  const mutedRef = useRef(muted);
  const synthRef = useRef<GbaSynth | null>(null);
  const evolveRequestedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const dispatchEvolveRef = useRef<(chosenTargetId: number) => Promise<void>>(async () => {});

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  const targetPokemonId = activeRunTargetId;
  const toName = targetPokemonId ? getPokemonDisplayName(targetPokemonId) : '';

  const stage1Message = `什么！？ ${snapshot.agentName} 的 ${snapshot.fromName} 的样子……！`;
  const stage4Message = `恭喜！${snapshot.agentName} 的 ${snapshot.fromName} 进化成了 ${toName}！`;
  const activeDialogText = stage === 'stage4' ? stage4Message : stage1Message;

  const clearScheduledTimers = useCallback(() => {
    for (const timerId of timersRef.current) {
      window.clearTimeout(timerId);
    }
    timersRef.current = [];
  }, []);

  const scheduleTimeout = useCallback((fn: () => void, delayMs: number) => {
    const id = window.setTimeout(fn, delayMs);
    timersRef.current.push(id);
    return id;
  }, []);

  // Lazily create & dispose the Web Audio chiptune synth.
  useEffect(() => {
    synthRef.current = createGbaSynth(mutedRef);
    return () => {
      clearScheduledTimers();
      synthRef.current?.close();
      synthRef.current = null;
    };
  }, [clearScheduledTimers]);

  const dispatchEvolveRequest = useCallback(
    async (chosenTargetId: number) => {
      if (previewOnly || evolveRequestedRef.current) return;
      evolveRequestedRef.current = true;
      setApiPending(true);
      setApiError(null);
      try {
        if (onConfirmEvolve) {
          await onConfirmEvolve(chosenTargetId);
        } else if (agentsCtx?.evolveAgent) {
          await agentsCtx.evolveAgent(snapshot.agentId, chosenTargetId, snapshot.nodeId);
        } else {
          const url = withNodeApiPrefix(
            `/api/agents/${encodeURIComponent(snapshot.agentId)}/evolve`,
            isLocalNode(snapshot.nodeId) ? undefined : snapshot.nodeId,
          );
          const response = await authenticatedFetch(url, {
            method: 'POST',
            body: JSON.stringify({ targetPokemonId: chosenTargetId }),
          });
          await readApiJson<EvolveAgentResult>(response);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('friday:agents-changed', {
                detail: { agentId: snapshot.agentId, nodeId: snapshot.nodeId },
              }),
            );
          }
        }
        onEvolved?.({
          fromPokemonId: snapshot.fromPokemonId,
          toPokemonId: chosenTargetId,
        });
      } catch (err) {
        clearScheduledTimers();
        setApiError(err instanceof Error ? err.message : '进化请求失败，请稍后重试');
        setStage('error');
      } finally {
        setApiPending(false);
      }
    },
    [
      agentsCtx,
      clearScheduledTimers,
      onConfirmEvolve,
      onEvolved,
      previewOnly,
      snapshot.agentId,
      snapshot.fromPokemonId,
      snapshot.nodeId,
    ],
  );

  useEffect(() => {
    dispatchEvolveRef.current = dispatchEvolveRequest;
  }, [dispatchEvolveRequest]);

  // Run the full 4-stage cutscene timeline once per chosen target (never cancelled by stage transitions).
  // Under reduced motion, bypass the ~28Hz silhouette strobe, white flash, and typewriter completely.
  useEffect(() => {
    if (activeRunTargetId === null) return undefined;

    clearScheduledTimers();
    if (readEffectiveReducedMotion()) {
      const staticStage4Message = `恭喜！${snapshot.agentName} 的 ${snapshot.fromName} 进化成了 ${getPokemonDisplayName(activeRunTargetId)}！`;
      if (autoTrigger && !previewOnly) {
        // Auto-triggered evolution under reduced motion preserves the full 4.3s B-cancel window
        // on a calm static Stage 1 frame with full text, then commits once on timeout (no strobe/white flash).
        setShowingTargetSilhouette(false);
        setStage('stage1');
        setTypedLength(stage1Message.length);
        scheduleTimeout(() => {
          setShowingTargetSilhouette(true);
          setStage('stage4');
          setTypedLength(staticStage4Message.length);
          void dispatchEvolveRef.current(activeRunTargetId);
        }, EVOLUTION_STAGE_TIMINGS_MS.stage2End);
        return clearScheduledTimers;
      }

      // Manual evolution / preview under reduced motion jumps straight to a calm static Stage 4 reveal.
      setShowingTargetSilhouette(true);
      setStage('stage4');
      setTypedLength(staticStage4Message.length);
      if (!previewOnly) {
        void dispatchEvolveRef.current(activeRunTargetId);
      }
      return clearScheduledTimers;
    }

    setStage('stage1');
    setShowingTargetSilhouette(false);
    setTypedLength(0);
    synthRef.current?.playStage1Cue();

    // In manual mode, fire the backend evolution mutation immediately;
    // in autoTrigger mode, hold off until Stage 3 flash so the user can cancel with B during Stage 1/2.
    if (!autoTrigger) {
      void dispatchEvolveRef.current(activeRunTargetId);
    }

    // Stage 2 (1.2s ~ 4.3s): accelerating white-silhouette alternation.
    scheduleTimeout(() => {
      setStage('stage2');
      let flipped = false;
      let step = 0;
      let elapsed = 0;
      const stage2Duration = EVOLUTION_STAGE_TIMINGS_MS.stage2End - EVOLUTION_STAGE_TIMINGS_MS.stage1End;

      const tickSilhouette = () => {
        flipped = !flipped;
        setShowingTargetSilhouette(flipped);
        if (step % 2 === 0) {
          synthRef.current?.playStage2Pulse(step);
        }
        const nextInterval = Math.max(36, Math.round(310 * Math.pow(0.84, step)));
        step += 1;
        elapsed += nextInterval;
        if (elapsed < stage2Duration) {
          scheduleTimeout(tickSilhouette, nextInterval);
        }
      };

      tickSilhouette();
    }, EVOLUTION_STAGE_TIMINGS_MS.stage1End);

    // Stage 3 (4.3s ~ 4.9s): full-stage flash white + pixel starburst explosion (autoTrigger commits here).
    scheduleTimeout(() => {
      setShowingTargetSilhouette(true);
      setStage('stage3');
      synthRef.current?.playStage3Flash();
      if (autoTrigger) {
        void dispatchEvolveRef.current(activeRunTargetId);
      }
    }, EVOLUTION_STAGE_TIMINGS_MS.stage2End);

    // Stage 4 (4.9s+): glorious reveal + victory jingle + congratulatory dialog.
    scheduleTimeout(() => {
      setShowingTargetSilhouette(true);
      setTypedLength(0);
      setStage('stage4');
      synthRef.current?.playStage4Fanfare();
    }, EVOLUTION_STAGE_TIMINGS_MS.stage3End);

    return clearScheduledTimers;
  }, [
    activeRunTargetId,
    autoTrigger,
    clearScheduledTimers,
    previewOnly,
    scheduleTimeout,
    snapshot.agentName,
    snapshot.fromName,
    stage1Message.length,
  ]);

  // Typewriter progression for Stage 1 and Stage 4 RPG dialog text (instant full copy in reduced motion).
  useEffect(() => {
    if (stage !== 'stage1' && stage !== 'stage4') return undefined;
    const totalLen = activeDialogText.length;
    if (readEffectiveReducedMotion()) {
      setTypedLength(totalLen);
      return undefined;
    }
    const id = window.setInterval(() => {
      setTypedLength((prev) => {
        if (prev >= totalLen) {
          window.clearInterval(id);
          return totalLen;
        }
        return prev + 1;
      });
    }, 26);
    return () => window.clearInterval(id);
  }, [activeDialogText, stage]);

  const handleSelectBranch = (edge: PokemonEvolutionEdge) => {
    setActiveRunTargetId(edge.to);
  };

  const handleSkipAnimation = () => {
    if (stage !== 'stage1' && stage !== 'stage2' && stage !== 'stage3') return;
    clearScheduledTimers();
    if (autoTrigger && !previewOnly && activeRunTargetId !== null) {
      void dispatchEvolveRef.current(activeRunTargetId);
    }
    setShowingTargetSilhouette(true);
    setStage('stage4');
    setTypedLength(stage4Message.length);
    synthRef.current?.playStage4Fanfare();
  };

  const canCancelAutoEvolution =
    autoTrigger && !previewOnly && (stage === 'select' || stage === 'stage1' || stage === 'stage2');

  const handleCancelEvolution = useCallback(() => {
    if (!canCancelAutoEvolution) return;
    clearScheduledTimers();
    onCancel?.();
    onClose();
  }, [canCancelAutoEvolution, clearScheduledTimers, onCancel, onClose]);

  const handleToggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      writeStoredMutePreference(next);
      return next;
    });
  };

  // Handle Escape (close when safe) and authentic GBA B-button cancel during Stage 1/2 in autoTrigger mode.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (stage === 'select' && canCancelAutoEvolution) {
          event.stopPropagation();
          handleCancelEvolution();
          return;
        }
        if (stage === 'select' || stage === 'stage4' || stage === 'error' || previewOnly) {
          event.stopPropagation();
          onClose();
        }
        return;
      }

      if (
        autoTrigger
        && !previewOnly
        && (stage === 'stage1' || stage === 'stage2')
        && (event.key === 'b' || event.key === 'B')
        && !event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && !isEditableElement(event.target)
      ) {
        event.preventDefault();
        event.stopPropagation();
        handleCancelEvolution();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [autoTrigger, canCancelAutoEvolution, handleCancelEvolution, onClose, previewOnly, stage]);

  const displayedSpriteId =
    stage === 'stage1'
      ? snapshot.fromPokemonId
      : stage === 'stage2'
        ? showingTargetSilhouette && targetPokemonId !== null
          ? targetPokemonId
          : snapshot.fromPokemonId
        : (targetPokemonId ?? snapshot.fromPokemonId);

  const visibleDialogText =
    stage === 'stage1' || stage === 'stage4'
      ? activeDialogText.slice(0, typedLength)
      : stage1Message;
  const dialogDoneTyping =
    (stage === 'stage1' || stage === 'stage4') && typedLength >= activeDialogText.length;

  const isAnimating = stage === 'stage1' || stage === 'stage2' || stage === 'stage3';

  const reducedMotion = readEffectiveReducedMotion();

  const modalContent = (
    <div
      data-escape-layer
      data-friday-scrim="true"
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-testid="pokemon-evolution-modal-backdrop"
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !isAnimating) {
          onClose();
        }
      }}
    >
      <style>{GBA_EVOLUTION_STYLES}</style>

      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          stage === 'select'
            ? `选择「${snapshot.agentName}」的进化路线`
            : `宝可梦进化演出：${snapshot.agentName}`
        }
        data-testid="pokemon-evolution-modal"
        data-evolution-stage={stage}
        data-preview-only={previewOnly ? 'true' : 'false'}
        data-auto-trigger={autoTrigger ? 'true' : 'false'}
        className="friday-gba-modal friday-gba-step-enter w-full max-w-[460px] overflow-hidden bg-[var(--surface-card)] text-foreground"
      >
        {/* GBA Top Cartridge Header (light-adaptive shell + standard foreground title) */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--surface-divider)] bg-[var(--surface-sidebar)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-semibold text-foreground">
              {stage === 'select' ? '进化分支' : '伙伴进化'}
            </span>
            {previewOnly && (
              <span
                data-testid="pokemon-evolution-preview-badge"
                className="rounded-sm bg-[var(--gba-cta)] px-1.5 py-0.5 text-[10px] font-medium text-[#2055AC] dark:text-[#9CCFFF]"
              >
                预览模式
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {stage !== 'select' && (
              <button
                type="button"
                data-testid="pokemon-evolution-mute-btn"
                aria-label={muted ? '开启 8-bit 音效' : '静音 8-bit 音效'}
                title={muted ? '开启 8-bit 音效' : '静音 8-bit 音效'}
                onClick={handleToggleMute}
                className="inline-flex h-6 w-6 items-center justify-center rounded-sm bg-[var(--surface-active)] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
              </button>
            )}

            {isAnimating && (
              <button
                type="button"
                data-testid="pokemon-evolution-skip-btn"
                onClick={handleSkipAnimation}
                className="inline-flex h-6 items-center gap-1 rounded-sm bg-[var(--surface-active)] px-2 text-[10px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
              >
                <FastForward className="h-3 w-3" />
                <span>跳过动画</span>
              </button>
            )}

            {(!isAnimating || previewOnly) && (
              <button
                type="button"
                data-testid="pokemon-evolution-close-btn"
                aria-label="关闭进化窗口"
                onClick={stage === 'select' && canCancelAutoEvolution ? handleCancelEvolution : onClose}
                className="inline-flex h-6 w-6 items-center justify-center rounded-sm bg-[var(--surface-active)] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelCloseIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Branch Selector Screen (multi-branch evolutions like Eevee) */}
        {stage === 'select' ? (
          <div data-testid="pokemon-evolution-branch-selector" className="space-y-3.5 bg-[var(--surface-card)] p-4">
            <div className="flex items-center gap-3 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-3.5 py-2.5">
              <img
                src={`/avatars/pokemon/${snapshot.fromPokemonId}.png`}
                alt={snapshot.fromName}
                className="h-14 w-14 shrink-0 object-contain [image-rendering:pixelated]"
                style={{ imageRendering: 'pixelated' }}
              />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-foreground">
                  <span className="truncate">
                    为 {snapshot.agentName} 的 {snapshot.fromName} 选择进化方向
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {previewOnly
                    ? '点击任意分支立即预览 GBA 进化演出（不会消耗或变更形态）'
                    : '选择后将立即触发进化并永久进入新形态'}
                </p>
              </div>
            </div>

            <div className="grid max-h-[300px] grid-cols-2 gap-2.5 overflow-y-auto pr-0.5">
              {evolutions.map((edge) => {
                const targetName = getPokemonDisplayName(edge.to);
                return (
                  <button
                    key={`${edge.to}-${edge.trigger}`}
                    type="button"
                    data-testid={`pokemon-evolution-branch-${edge.to}`}
                    onClick={() => handleSelectBranch(edge)}
                    className="friday-gba-card group relative flex flex-col items-center gap-1.5 border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-3 text-center transition-all hover:border-[var(--gba-border-focus)] hover:bg-[var(--gba-cta)] focus-visible:border-[var(--gba-border-focus)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--gba-border-focus)]"
                  >
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute left-1 top-1 h-1 w-1 bg-[var(--gba-gold-fill)] opacity-0 transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-1 top-1 h-1 w-1 bg-[var(--gba-gold-fill)] opacity-0 transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-1 left-1 h-1 w-1 bg-[var(--gba-gold-fill)] opacity-0 transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-1 right-1 h-1 w-1 bg-[var(--gba-gold-fill)] opacity-0 transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100"
                    />
                    <img
                      src={`/avatars/pokemon/${edge.to}.png`}
                      alt={targetName}
                      className="h-16 w-16 object-contain transition-transform group-hover:scale-110 [image-rendering:pixelated]"
                      style={{ imageRendering: 'pixelated' }}
                    />
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-foreground group-hover:text-primary">
                        {targetName}
                      </div>
                      <div className="font-pixel text-[10px] text-muted-foreground">
                        NO.{String(edge.to).padStart(4, '0')}
                      </div>
                    </div>
                    <span className="rounded-sm border border-[#E8D5A8] bg-[#FFF4D8] px-2 py-0.5 text-[10px] font-medium text-[var(--gba-gold-text)] dark:border-[var(--surface-hairline)] dark:bg-[var(--gba-warm)]">
                      LV.{edge.minLevel} · {getEvolutionTriggerLabel(edge.trigger)}
                    </span>
                  </button>
                );
              })}
            </div>

            {canCancelAutoEvolution && (
              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  data-testid="pokemon-evolution-cancel-btn"
                  onClick={handleCancelEvolution}
                  className="friday-gba-btn-secondary inline-flex h-7 items-center px-3 text-xs font-medium"
                >
                  暂不进化
                </button>
              </div>
            )}
          </div>
        ) : stage === 'error' ? (
          <div data-testid="pokemon-evolution-error" className="space-y-4 bg-[var(--surface-card)] p-5 text-center">
            <img
              src={`/avatars/pokemon/${snapshot.fromPokemonId}.png`}
              alt={snapshot.fromName}
              className="mx-auto h-20 w-20 object-contain opacity-85 [image-rendering:pixelated]"
              style={{ imageRendering: 'pixelated' }}
            />
            <div className="rounded-sm border border-destructive/25 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
              {apiError || '进化条件暂未满足，请稍后再试'}
            </div>
            <button
              type="button"
              data-testid="pokemon-evolution-error-close-btn"
              onClick={onClose}
              className="friday-gba-btn-secondary inline-flex h-8 items-center justify-center px-4 text-xs font-semibold"
            >
              关闭
            </button>
          </div>
        ) : (
          /* 4-Stage GBA Pixel Cutscene Stage (230px starry canvas intentionally kept deep dark) + Light-Adaptive RPG Dialog Box */
          <div className="bg-[var(--surface-card)] p-3.5">
            {/* Deep-Blue Star-Orbit GBA Pixel Stage */}
            <div
              data-testid="pokemon-evolution-stage-canvas"
              className="relative flex h-[230px] w-full items-center justify-center overflow-hidden border-[3px] border-slate-950 bg-[radial-gradient(circle_at_center,_#1f3173_0%,_#111c48_52%,_#090e26_100%)] shadow-[inset_0_0_24px_rgba(0,0,0,0.65)]"
            >
              {/* Subtle pixel scanlines */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 opacity-20"
                style={{
                  backgroundImage:
                    'repeating-linear-gradient(0deg, rgba(255,255,255,0.12) 0px, rgba(255,255,255,0.12) 1px, transparent 1px, transparent 4px)',
                }}
              />

              {/* Rotating Star-Orbit Pixel Rings */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute h-44 w-44 rounded-full border border-dashed border-sky-300/25"
                style={{ animation: reducedMotion ? undefined : 'gba-evo-orbit 18s linear infinite' }}
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute h-64 w-64 rounded-full border border-dotted border-indigo-300/20"
                style={{ animation: reducedMotion ? undefined : 'gba-evo-orbit 26s linear infinite reverse' }}
              />

              {/* Background Twinkling Pixel Stars */}
              {BACKGROUND_STARS.map((star) => (
                <span
                  key={star.id}
                  aria-hidden="true"
                  className="pointer-events-none absolute bg-sky-100/80"
                  style={{
                    left: star.left,
                    top: star.top,
                    width: `${star.size}px`,
                    height: `${star.size}px`,
                    animation: reducedMotion
                      ? undefined
                      : `gba-evo-star-twinkle 1.8s ease-in-out ${star.delay} infinite`,
                  }}
                />
              ))}

              {/* Stage 2: Converging Pixel Light Orbs */}
              {stage === 'stage2' && (
                <div
                  aria-hidden="true"
                  data-testid="pokemon-evolution-converge-particles"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center"
                >
                  {CONVERGE_PARTICLES.map((particle) => (
                    <span
                      key={particle.id}
                      className="absolute bg-white shadow-[0_0_8px_rgba(255,255,255,0.95)]"
                      style={
                        {
                          width: `${particle.size}px`,
                          height: `${particle.size}px`,
                          '--dx': particle.dx,
                          '--dy': particle.dy,
                          animation: `gba-evo-converge 0.9s ease-in ${particle.delay} infinite`,
                        } as CSSProperties
                      }
                    />
                  ))}
                </div>
              )}

              {/* Stage 3: Pixel Starburst Explosion */}
              {stage === 'stage3' && (
                <div
                  aria-hidden="true"
                  data-testid="pokemon-evolution-burst-particles"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center"
                >
                  {BURST_PARTICLES.map((particle) => (
                    <span
                      key={particle.id}
                      className="absolute shadow-[0_0_10px_rgba(253,224,71,0.9)]"
                      style={
                        {
                          width: `${particle.size}px`,
                          height: `${particle.size}px`,
                          backgroundColor: particle.color,
                          '--dx': particle.dx,
                          '--dy': particle.dy,
                          animation: 'gba-evo-burst 0.58s ease-out forwards',
                        } as CSSProperties
                      }
                    />
                  ))}
                </div>
              )}

              {/* Stage 4: Golden Halo + Orbiting Celebration Pixel Stars */}
              {stage === 'stage4' && (
                <>
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute h-36 w-36 rounded-full bg-amber-300/20 blur-xl"
                  />
                  <div
                    aria-hidden="true"
                    data-testid="pokemon-evolution-celebration-stars"
                    className="pointer-events-none absolute inset-0 flex items-center justify-center"
                  >
                    {CELEBRATION_STARS.map((star) => (
                      <span
                        key={star.id}
                        className="absolute bg-amber-300 shadow-[0_0_8px_#fde047]"
                        style={{
                          width: `${star.size}px`,
                          height: `${star.size}px`,
                          transform: `translate(${star.x}px, ${star.y}px)`,
                          animation: reducedMotion
                            ? undefined
                            : `gba-evo-star-twinkle 1.2s ease-in-out ${star.delay} infinite`,
                        }}
                      />
                    ))}
                  </div>
                </>
              )}

              {/* Center Pixel Pokémon Sprite */}
              <img
                data-testid="pokemon-evolution-sprite"
                data-pokemon-id={displayedSpriteId}
                src={`/avatars/pokemon/${displayedSpriteId}.png`}
                alt={getPokemonDisplayName(displayedSpriteId)}
                className="relative z-10 h-32 w-32 select-none object-contain [image-rendering:pixelated]"
                style={{
                  imageRendering: 'pixelated',
                  animation: reducedMotion
                    ? undefined
                    : stage === 'stage1'
                      ? 'gba-evo-hop 0.75s ease-in-out infinite'
                      : stage === 'stage4'
                        ? 'gba-evo-reveal 0.55s ease-out forwards'
                        : undefined,
                  filter:
                    stage === 'stage2'
                      ? 'brightness(0) invert(1) drop-shadow(0 0 14px rgba(255,255,255,0.95))'
                      : stage === 'stage3'
                        ? 'brightness(0) invert(1) drop-shadow(0 0 22px rgba(255,255,255,1))'
                        : stage === 'stage4'
                          ? 'drop-shadow(0 6px 14px rgba(251,191,36,0.45))'
                          : 'drop-shadow(0 6px 10px rgba(0,0,0,0.5))',
                  transform:
                    stage === 'stage2'
                      ? showingTargetSilhouette
                        ? 'scale(1.12)'
                        : 'scale(0.96)'
                      : undefined,
                  transition: stage === 'stage2' ? 'transform 60ms linear' : undefined,
                }}
              />

              {/* Stage 3: Full-Stage Pure White Flash Overlay */}
              {stage === 'stage3' && (
                <div
                  aria-hidden="true"
                  data-testid="pokemon-evolution-flash-overlay"
                  className="pointer-events-none absolute inset-0 z-20 bg-white"
                  style={{ animation: 'gba-evo-flash 0.6s ease-out forwards' }}
                />
              )}

            </div>

            {/* Classic GBA RPG Dialog Box (Light-Adaptive Crisp Double Border & Pixel Caret) */}
            <div
              data-testid="pokemon-evolution-dialog"
              className="relative mt-3 min-h-[82px] border-2 border-[var(--gba-border-idle)] bg-[var(--surface-chat)] px-4 py-3 text-foreground shadow-[inset_0_0_0_2px_var(--surface-divider)]"
            >
              <p
                data-testid="pokemon-evolution-dialog-text"
                className="pr-4 text-[14px] font-bold leading-relaxed tracking-wide text-foreground"
              >
                {visibleDialogText}
              </p>
              {dialogDoneTyping && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-2.5 right-3 text-xs font-bold text-destructive"
                  style={{
                    animation: reducedMotion ? undefined : 'gba-evo-caret 0.8s steps(2, start) infinite',
                  }}
                >
                  ▼
                </span>
              )}
            </div>

            {/* Authentic Handheld B-Button Cancel Footer during Stage 1 & Stage 2 in autoTrigger mode */}
            {autoTrigger && !previewOnly && (stage === 'stage1' || stage === 'stage2') && (
              <div className="mt-3 flex items-center justify-end">
                <button
                  type="button"
                  data-testid="pokemon-evolution-cancel-btn"
                  onClick={handleCancelEvolution}
                  className="friday-gba-btn-secondary inline-flex h-7 items-center px-2.5 text-[11px] font-medium transition-colors hover:text-destructive"
                >
                  暂不进化 (B)
                </button>
              </div>
            )}

            {/* Stage 4 Action Footer */}
            {stage === 'stage4' && (
              <div className="mt-3 flex items-center justify-end">
                <button
                  type="button"
                  data-testid="pokemon-evolution-confirm-btn"
                  disabled={apiPending}
                  onClick={onClose}
                  className="friday-gba-btn-primary inline-flex h-8 items-center justify-center px-4 text-xs font-semibold disabled:opacity-60"
                >
                  <span>{apiPending ? '记录中…' : '太棒了！'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}

/** Authentic 4-stage Game Boy / GBA pixel Pokémon evolution cutscene modal with optional branch picker & 8-bit chiptune audio. */
export default function PokemonEvolutionModal(props: PokemonEvolutionModalProps) {
  if (!props.open) return null;
  return (
    <PokemonEvolutionModalInner
      key={`${props.agent.nodeId}:${props.agent.id}:${props.initialTargetPokemonId ?? 'auto'}:${props.previewOnly ? 'preview' : props.autoTrigger ? 'auto' : 'real'}`}
      agent={props.agent}
      evolutions={props.evolutions}
      previewOnly={props.previewOnly}
      autoTrigger={props.autoTrigger}
      initialTargetPokemonId={props.initialTargetPokemonId}
      onConfirmEvolve={props.onConfirmEvolve}
      onCancel={props.onCancel}
      onClose={props.onClose}
      onEvolved={props.onEvolved}
    />
  );
}
