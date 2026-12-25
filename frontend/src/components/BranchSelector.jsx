import { BRANCHES } from '../config';
import RequiredStar from './RequiredStar';
import { sanitizeCustomBranchInput } from '../utils/formValidation';

/**
 * Shared Branch dropdown selector with conditional "Other" custom text box.
 * Keeps branch options, validation styling, cleaning and dark/light layout
 * identical across Home Registration and Join Live Quiz Room.
 */
export default function BranchSelector({
  selectId = 'branch',
  selectName = 'branch',
  customId = 'custom-branch',
  customName = 'customBranch',
  label = 'Branch',
  customLabel = 'Enter your branch',
  customPlaceholder = 'e.g. Civil Engineering',
  branch = '',
  customBranch = '',
  onBranchSelect,
  onCustomBranchChange,
  onCustomBranchBlur,
  branchError = '',
  customError = '',
  disabled = false,
}) {
  const isOther = branch === 'Other';

  return (
    <div className="form-group branch-selector-group">
      <label className="form-label" htmlFor={selectId}>
        {label} <RequiredStar />
      </label>
      <select
        id={selectId}
        name={selectName}
        className={`form-select${branchError ? ' form-input-error' : ''}`}
        value={branch}
        onChange={(e) => onBranchSelect?.(e.target.value)}
        disabled={disabled}
        aria-invalid={Boolean(branchError)}
      >
        <option value="" disabled>
          Select your branch
        </option>
        {BRANCHES.map((b) => (
          <option key={b} value={b}>
            {b}
          </option>
        ))}
      </select>
      {branchError && <p className="form-error">{branchError}</p>}

      {isOther && (
        <div className="branch-custom-group">
          <label className="form-label" htmlFor={customId}>
            {customLabel} <RequiredStar />
          </label>
          <input
            id={customId}
            name={customName}
            type="text"
            className={`form-input${customError ? ' form-input-error' : ''}`}
            placeholder={customPlaceholder}
            value={customBranch}
            onChange={(e) => onCustomBranchChange?.(sanitizeCustomBranchInput(e.target.value))}
            onBlur={() => onCustomBranchBlur?.()}
            maxLength={45}
            disabled={disabled}
            aria-invalid={Boolean(customError)}
          />
          {customError ? (
            <p className="form-error">{customError}</p>
          ) : (
            <p className="form-hint">Max 30 characters · Letters, spaces, hyphens (-), dots (.) &amp; &amp;</p>
          )}
        </div>
      )}
    </div>
  );
}
