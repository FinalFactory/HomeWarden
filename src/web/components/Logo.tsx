export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden className="logo">
      <defs>
        <linearGradient id="hw-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--teal)" />
          <stop offset="1" stopColor="var(--indigo)" />
        </linearGradient>
      </defs>
      <path
        d="M32 4 L56 13 V31 C56 45 46 55 32 60 C18 55 8 45 8 31 V13 Z"
        fill="var(--surface-2)"
        stroke="url(#hw-logo)"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <path d="M21 33 L29 41 L44 24" fill="none" stroke="url(#hw-logo)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
