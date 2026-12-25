interface BrandMarkProps {
  subtitle?: string;
  onClick?: () => void;
  title?: string;
}

export function BrandMark({ subtitle, onClick, title }: BrandMarkProps) {
  const inner = (
    <>
      <span className="brand-mark-badge" aria-hidden="true">
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 12a9 9 0 1 1-3.1-6.8" />
          <path d="M21 4v5h-5" />
          <path d="m9.5 12.2 1.8 1.8 3.6-3.8" />
        </svg>
      </span>
      <span>
        <span className="brand-mark-word">Reloop</span>
        {subtitle ? <span className="brand-mark-sub">{subtitle}</span> : null}
      </span>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className="brand-mark brand-mark-btn"
        onClick={onClick}
        title={title ?? "Go to Reloop home"}
      >
        {inner}
      </button>
    );
  }

  return <div className="brand-mark">{inner}</div>;
}
