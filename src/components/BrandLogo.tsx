export function BrandLogo({
  size = 24,
  className = '',
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`.trim()}
    >
      <path
        d="M 28 60.13 C 28 37.73 40.2 30.3 60.1 40.58 L 106.73 64.68 C 132.32 77.9 132.32 94.1 106.73 107.32 L 60.1 131.42 C 40.2 141.7 28 134.27 28 111.87 Z"
        fill="#34D399"
      />
      <path
        d="M 201 34 C 218.28 34 228 43.72 228 61 L 228 111 C 228 128.28 218.28 138 201 138 C 183.72 138 174 128.28 174 111 L 174 61 C 174 43.72 183.72 34 201 34 Z"
        fill="#38BDF8"
      />
      <path
        d="M 41 174 L 215 174 C 223.32 174 228 178.68 228 187 C 228 195.32 223.32 200 215 200 L 41 200 C 32.68 200 28 195.32 28 187 C 28 178.68 32.68 174 41 174 Z"
        fill="#F8FAFC"
      />
      <path
        d="M 40 212 L 152 212 C 159.68 212 164 216.32 164 224 C 164 231.68 159.68 236 152 236 L 40 236 C 32.32 236 28 231.68 28 224 C 28 216.32 32.32 212 40 212 Z"
        fill="#38BDF8"
      />
    </svg>
  );
}
