import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import { useAuth } from '@/modules/auth/context/AuthContext';
import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';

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
      className="relative flex min-h-[100dvh] items-center justify-center overflow-hidden bg-background px-4 text-foreground"
      style={{
        paddingTop: 'max(16px, env(safe-area-inset-top))',
        paddingBottom: 'max(16px, env(safe-area-inset-bottom))',
      }}
    >
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div className="absolute -top-40 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-primary/10 blur-3xl" />
      </div>

      <div className="relative w-full max-w-md rounded-2xl border border-border/70 bg-card/95 p-7 shadow-xl backdrop-blur">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-primary to-primary/80 shadow-lg shadow-primary/25 ring-1 ring-inset ring-white/20">
            <img src="/logo.svg" alt="FRIDAY" className="h-8 w-8" />
          </div>
          <h1
            className="text-xl font-bold tracking-tight text-foreground"
            style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
          >
            FRIDAY
          </h1>
          <h2 className="mt-2 text-base font-semibold text-foreground">局域网节点令牌登录</h2>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            当前为非本机回环访问，请从服务器{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              ~/.friday/node-token
            </code>{' '}
            复制节点令牌粘贴到下方完成登录。
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="friday-lan-node-token"
              className="flex items-center gap-1.5 text-xs font-medium text-foreground"
            >
              <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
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
                placeholder="粘贴 ~/.friday/node-token 内容"
                autoComplete="off"
                spellCheck={false}
                disabled={isSubmitting}
                className="w-full rounded-lg border border-input bg-background px-3 py-2.5 pr-10 font-mono text-base sm:text-sm text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => setShowToken((prev) => !prev)}
                aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:text-foreground"
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {submitError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </div>
          )}

          <button
            type="submit"
            data-testid="lan-token-submit"
            disabled={isSubmitting || !nodeToken.trim()}
            className="w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? '验证中...' : '登录工作台'}
          </button>
        </form>

        <div className="mt-4 flex items-center justify-between border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
          <span>服务端查看：cat ~/.friday/node-token</span>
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
