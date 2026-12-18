/**
 * RequiredStar — shared pink/red asterisk indicator for mandatory form labels.
 * Matches the existing Security Verification label asterisk style (`var(--danger)`).
 */
export default function RequiredStar() {
  return (
    <span className="required-star" aria-hidden="true">
      *
    </span>
  );
}
