import { useId } from 'react';

type GeminiLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Gemini CLI. */
const GeminiLogo = ({ className = 'w-5 h-5' }: GeminiLogoProps) => {
  const gradientId = useId();
  return (
    <svg
      viewBox="0 0 24 24"
      role="img"
      aria-label="Gemini CLI"
      className={className}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={gradientId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="55%" stopColor="#8B5CF6" />
          <stop offset="100%" stopColor="#EC4899" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.7 7.4 16.6 11.3 22 12C16.6 12.7 12.7 16.6 12 22C11.3 16.6 7.4 12.7 2 12C7.4 11.3 11.3 7.4 12 2Z"
        fill={`url(#${gradientId})`}
      />
    </svg>
  );
};

export default GeminiLogo;
