type AgyLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Antigravity CLI (AGY). */
const AgyLogo = ({ className = 'w-5 h-5' }: AgyLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="AGY"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M12 2.5C13.3 7.6 16.4 10.7 21.5 12C16.4 13.3 13.3 16.4 12 21.5C10.7 16.4 7.6 13.3 2.5 12C7.6 10.7 10.7 7.6 12 2.5Z"
      fill="currentColor"
    />
  </svg>
);

export default AgyLogo;
