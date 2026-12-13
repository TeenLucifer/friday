import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import { useAuth } from '@/modules/auth/context/AuthContext';
import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { PixelPokeBallBrandMark } from '@/shared/ui';

/** Minimalist LAN authentication screen shown when /api/auth/status requires a node token. */
export default function LanTokenLoginScreen() {
  const { loginWithNodeToken, retry } = useAuth();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [nodeToken, setNodeToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Focus automatically on desktop only; avoid popping the soft keyboard on mobile before the user reads instructions.
  useEffect(() => {
    if (!isMobile) {
      inputRef.current?.focus();
    }
  }, [isMobile]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    const trimmed = nodeToken.trim();
    if (!trimmed) {
      setSubmitError('请输入节点令牌');
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    const result = await loginWithNodeToken(trimmed);
    if (!result.ok) {
      setSubmitError(result.error);
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="relative flex min-h-[100dvh] items-center justify-center overflow-hidden bg-[var(--surface-chat)] px-4 text-foreground"
      style={{
        paddingTop: 'max(16px, env(safe-area-inset-top))',
        paddingBottom: 'max(16px, env(safe-area-inset-bottom))',
      }}
    >
      <div className="friday-gba-modal friday-gba-step-enter relative w-full max-w-md border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-card)] p-7 dark:bg-[var(--surface-sidebar)] dark:shadow-2xl">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="friday-gba-card mb-3.5 flex h-12 w-12 items-center justify-center bg-[var(--surface-rail)] dark:bg-[var(--surface-bubble)]">
            <PixelPokeBallBrandMark variant="color" className="h-7 w-7" />
          </div>
          <h1
            className="text-xl font-bold tracking-tight text-foreground"
            style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
          >
            FRIDAY
          </h1>
          <h2 className="mt-2 text-sm font-semibold text-foreground">局域网节点令牌登录</h2>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            请粘贴服务端{' '}
            <code className="bg-[var(--surface-rail)] px-1.5 py-0.5 font-mono text-[11px] text-foreground dark:bg-[var(--surface-bubble)]">
              ~/.friday/node-token
            </code>{' '}
            完成登录
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="friday-lan-node-token"
              className="block text-xs font-medium text-foreground"
            >
              节点令牌
            </label>
            <div className="relative">
              <input
                ref={inputRef}
                id="friday-lan-node-token"
                data-testid="lan-token-input"
                type={showToken ? 'text' : 'password'}
                value={nodeToken}
                onChange={(event) => {
                  setNodeToken(event.target.value);
                  if (submitError) setSubmitError(null);
                }}
                placeholder="输入节点令牌…"
                autoComplete="off"
                spellCheck={false}
                disabled={isSubmitting}
                className="friday-gba-input w-full px-3 py-2.5 pr-10 font-mono text-base text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none disabled:opacity-60 dark:bg-[var(--surface-chat)] sm:text-sm"
              />
              <button
                type="button"
                onClick={() => setShowToken((prev) => !prev)}
                aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-muted-foreground transition-colors hover:text-foreground"
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {submitError && (
            <div
              role="alert"
              className="friday-gba-card border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </div>
          )}

          <button
            type="submit"
            data-testid="lan-token-submit"
            disabled={isSubmitting || !nodeToken.trim()}
            className="friday-gba-btn-primary w-full bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? '验证中…' : '登录工作台'}
          </button>
        </form>

        <div className="mt-4 flex items-center justify-between border-t border-[var(--surface-hairline)] pt-3 text-[11px] text-muted-foreground">
          <span className="font-mono">cat ~/.friday/node-token</span>
          <button
            type="button"
            onClick={() => void retry()}
            disabled={isSubmitting}
            className="font-medium text-foreground/80 underline-offset-4 hover:text-foreground hover:underline disabled:opacity-50"
          >
            重新检测
          </button>
        </div>
      </div>
    </div>
  );
}
