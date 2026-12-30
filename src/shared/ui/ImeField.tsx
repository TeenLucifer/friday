import * as React from 'react';

import {
  DEFAULT_SAFARI_COMPOSITION_END_GRACE_MS,
  installGlobalImeGuard,
  isImeComposingEvent,
} from '@/shared/ui/imeGuard';

type SharedImeFieldProps<E extends HTMLInputElement | HTMLTextAreaElement> = {
  /** Clean string callback; skipped while composing unless `emitDuringComposition` is true. */
  onValueChange?: (value: string) => void;
  /** When true, forwards intermediate composition values to `onChange` / `onValueChange` (default `false`). */
  emitDuringComposition?: boolean;
  /** Invoked on `Enter` only when not composing (guards WebKit/Safari post-`compositionend` Enter). */
  onEnter?: (event: React.KeyboardEvent<E>) => void;
  /** Invoked on `Escape` only when not composing. */
  onEscape?: (event: React.KeyboardEvent<E>) => void;
  /** Optional override for the Safari post-`compositionend` `Enter` grace window (default 50ms). */
  safariEnterGraceMs?: number;
};

export type ImeInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue'> & {
  as?: 'input';
  value?: string;
  defaultValue?: string;
} & SharedImeFieldProps<HTMLInputElement>;

export type ImeTextareaProps = Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'defaultValue'> & {
  as: 'textarea';
  value?: string;
  defaultValue?: string;
} & SharedImeFieldProps<HTMLTextAreaElement>;

export type ImeFieldProps = ImeInputProps | ImeTextareaProps;

/**
 * Unified IME-safe controlled/uncontrolled input & textarea primitive.
 *
 * Isolates the live CJK composition buffer from parent controlled re-renders so React never
 * clobbers in-progress pinyin/kana text, commits cleanly once on `compositionend` across
 * Chrome / Firefox / Safari event orderings, and protects `onEnter` / `onEscape` against
 * composition commits.
 */
export const ImeField = React.forwardRef<HTMLInputElement | HTMLTextAreaElement, ImeFieldProps>(
  function ImeField(props, forwardedRef) {
    const {
      as = 'input',
      value,
      defaultValue,
      onChange,
      onValueChange,
      emitDuringComposition = false,
      onCompositionStart,
      onCompositionUpdate,
      onCompositionEnd,
      onBlur,
      onKeyDown,
      onEnter,
      onEscape,
      safariEnterGraceMs = DEFAULT_SAFARI_COMPOSITION_END_GRACE_MS,
      ...restProps
    } = props as ImeFieldProps & {
      onChange?: React.ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onCompositionStart?: React.CompositionEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onCompositionUpdate?: React.CompositionEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onCompositionEnd?: React.CompositionEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onBlur?: React.FocusEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onKeyDown?: React.KeyboardEventHandler<HTMLInputElement | HTMLTextAreaElement>;
      onEnter?: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
      onEscape?: (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
    };

    const isControlled = value !== undefined;
    const isComposingRef = React.useRef(false);
    const localCompositionEndAtRef = React.useRef(0);
    const justEndedCompositionRef = React.useRef(false);
    const lastCommittedValueRef = React.useRef<string | undefined>(value);
    const [compositionDraft, setCompositionDraft] = React.useState<string | null>(null);

    React.useEffect(() => {
      installGlobalImeGuard();
    }, []);

    React.useEffect(() => {
      if (!isComposingRef.current) {
        lastCommittedValueRef.current = value;
      }
    }, [value]);

    const handleCompositionStart: React.CompositionEventHandler<
      HTMLInputElement | HTMLTextAreaElement
    > = (event) => {
      isComposingRef.current = true;
      justEndedCompositionRef.current = false;
      setCompositionDraft(event.currentTarget.value);
      onCompositionStart?.(event);
    };

    const handleCompositionUpdate: React.CompositionEventHandler<
      HTMLInputElement | HTMLTextAreaElement
    > = (event) => {
      isComposingRef.current = true;
      setCompositionDraft(event.currentTarget.value);
      onCompositionUpdate?.(event);
    };

    const handleChange: React.ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement> = (
      event,
    ) => {
      const nextValue = event.currentTarget.value;
      if (isComposingRef.current) {
        setCompositionDraft(nextValue);
        if (emitDuringComposition) {
          lastCommittedValueRef.current = nextValue;
          onChange?.(event);
          onValueChange?.(nextValue);
        }
        return;
      }

      setCompositionDraft(null);
      if (justEndedCompositionRef.current && nextValue === lastCommittedValueRef.current) {
        justEndedCompositionRef.current = false;
        return;
      }
      justEndedCompositionRef.current = false;
      lastCommittedValueRef.current = nextValue;
      onChange?.(event);
      onValueChange?.(nextValue);
    };

    const handleCompositionEnd: React.CompositionEventHandler<
      HTMLInputElement | HTMLTextAreaElement
    > = (event) => {
      isComposingRef.current = false;
      localCompositionEndAtRef.current = Date.now();
      const finalValue = event.currentTarget.value;
      setCompositionDraft(null);
      onCompositionEnd?.(event);

      if (!emitDuringComposition || lastCommittedValueRef.current !== finalValue) {
        lastCommittedValueRef.current = finalValue;
        justEndedCompositionRef.current = true;
        onValueChange?.(finalValue);
        if (onChange) {
          const syntheticChange = event as unknown as React.ChangeEvent<
            HTMLInputElement | HTMLTextAreaElement
          >;
          onChange(syntheticChange);
        }
      }
    };

    const handleBlur: React.FocusEventHandler<HTMLInputElement | HTMLTextAreaElement> = (event) => {
      if (isComposingRef.current) {
        isComposingRef.current = false;
        justEndedCompositionRef.current = false;
        setCompositionDraft(null);
        const finalValue = event.currentTarget.value;
        if (finalValue !== lastCommittedValueRef.current) {
          lastCommittedValueRef.current = finalValue;
          onValueChange?.(finalValue);
          if (onChange) {
            const syntheticChange = event as unknown as React.ChangeEvent<
              HTMLInputElement | HTMLTextAreaElement
            >;
            onChange(syntheticChange);
          }
        }
      }
      onBlur?.(event);
    };

    const handleKeyDown: React.KeyboardEventHandler<HTMLInputElement | HTMLTextAreaElement> = (
      event,
    ) => {
      onKeyDown?.(event);
      if (event.defaultPrevented) return;

      const withinLocalGrace =
        event.key === 'Enter'
        && safariEnterGraceMs > 0
        && localCompositionEndAtRef.current > 0
        && Date.now() - localCompositionEndAtRef.current <= safariEnterGraceMs;

      const composingNow =
        isComposingRef.current
        || withinLocalGrace
        || isImeComposingEvent(event, { graceMs: safariEnterGraceMs });

      if (composingNow) {
        return;
      }

      if (event.key === 'Enter') {
        onEnter?.(event);
      } else if (event.key === 'Escape') {
        onEscape?.(event);
      }
    };

    const displayedValue = isControlled ? (compositionDraft ?? value) : undefined;

    if (as === 'textarea') {
      return (
        <textarea
          {...(restProps as React.TextareaHTMLAttributes<HTMLTextAreaElement>)}
          ref={forwardedRef as React.ForwardedRef<HTMLTextAreaElement>}
          value={displayedValue}
          defaultValue={isControlled ? undefined : defaultValue}
          onChange={handleChange}
          onCompositionStart={handleCompositionStart}
          onCompositionUpdate={handleCompositionUpdate}
          onCompositionEnd={handleCompositionEnd}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
        />
      );
    }

    return (
      <input
        {...(restProps as React.InputHTMLAttributes<HTMLInputElement>)}
        ref={forwardedRef as React.ForwardedRef<HTMLInputElement>}
        value={displayedValue}
        defaultValue={isControlled ? undefined : defaultValue}
        onChange={handleChange}
        onCompositionStart={handleCompositionStart}
        onCompositionUpdate={handleCompositionUpdate}
        onCompositionEnd={handleCompositionEnd}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
      />
    );
  },
);
ImeField.displayName = 'ImeField';

export const ImeInput = React.forwardRef<HTMLInputElement, Omit<ImeInputProps, 'as'>>(
  function ImeInput(props, ref) {
    return <ImeField {...props} as="input" ref={ref} />;
  },
);
ImeInput.displayName = 'ImeInput';

export const ImeTextarea = React.forwardRef<HTMLTextAreaElement, Omit<ImeTextareaProps, 'as'>>(
  function ImeTextarea(props, ref) {
    return <ImeField {...props} as="textarea" ref={ref} />;
  },
);
ImeTextarea.displayName = 'ImeTextarea';
