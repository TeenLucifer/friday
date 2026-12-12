type PiLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Pi Coding Agent. */
const PiLogo = ({ className = 'w-5 h-5' }: PiLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="Pi"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect x="2" y="2" width="20" height="20" rx="5" fill="#0F766E" />
    <path
      d="M6.5 8.5H17.5M9.5 8.5V16.2C9.5 16.9 9.1 17.5 8.4 17.7M14.5 8.5V15.4C14.5 16.6 15.2 17.4 16.4 17.4C16.9 17.4 17.3 17.2 17.6 17"
      stroke="#ECFDF5"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export default PiLogo;
