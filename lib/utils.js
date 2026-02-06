// Shared small helpers (string/phone/job parsing)

// Safe string helper so we don't explode on undefined/null
export const asStr = (value) => {
  if (value === undefined || value === null) return '';
  return String(value);
};

// Turn arrays / values into a clean comma-separated string
export const joinCsv = (value) => {
  if (value === undefined || value === null) return '';

  if (Array.isArray(value)) {
    return value
      .map(v => v === undefined || v === null ? '' : String(v).trim())
      .filter(v => v.length > 0)
      .join(', ');
  }

  // If it's not an array, just stringify it
  return String(value);
};

export function parseMulti(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(String);
  return String(val).split(',').map(s => s.trim()).filter(Boolean);
}

export function normalizeJob(jobText = '', tags = []) {
  const t = `${jobText} ${tags.join(' ')}`.toLowerCase();
  if (/tarp|emergency|collapse|ceiling/.test(t)) return 'Emergency Tarp';
  if (/gutter/.test(t)) return 'Gutters/Downspouts';
  if (/replace|tear.?off|new roof/.test(t)) return 'Full Replacement';
  if (/leak|drip|chimney|flashing|repair/.test(t)) return 'Leak Repair';
  return 'Estimate/Inspection';
}

/**
 * Strict E.164 normalization for phone numbers
 * Rules:
 * - If already starts with "+", keep it
 * - If 10 digits, prefix +1
 * - If 11 digits starting with 1, prefix "+" only (do not add another 1)
 * - Otherwise return empty string (invalid)
 */
export function normalizePhone(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();

  // If already starts with "+", validate and return
  if (trimmed.startsWith('+')) {
    const digits = trimmed.replace(/\D/g, '');
    // Should be 11 digits (1 + 10) or 10 digits (assume US)
    if (digits.length === 11 && digits.startsWith('1')) return trimmed;
    if (digits.length === 10) return `+1${digits}`;
    return ''; // Invalid format
  }

  // Extract digits only
  const digits = trimmed.replace(/\D/g, '');

  // If 10 digits, prepend +1
  if (digits.length === 10) {
    return `+1${digits}`;
  }

  // If 11 digits and starts with 1, just prepend +
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`; // Prefix "+" only, don't add another 1
  }

  // Invalid format
  return '';
}

// Format E.164 phone number to pretty format (e.g., +14196019792 -> 419-601-9792)
export function formatPhonePretty(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    // Remove leading 1
    const tenDigits = digits.slice(1);
    return `${tenDigits.slice(0, 3)}-${tenDigits.slice(3, 6)}-${tenDigits.slice(6)}`;
  }
  if (digits.length === 10) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  // Fallback: return as-is if not standard US format
  return phone;
}

// Extract first name only (first token before space)
export function extractFirstName(fullName) {
  if (!fullName) return '';
  const trimmed = String(fullName).trim();
  const firstToken = trimmed.split(/\s+/)[0];
  return firstToken || trimmed;
}

/**
 * Normalize state abbreviation (e.g., "Ohio" -> "OH", "OH" -> "OH")
 *
 * @param {string} state - State name or abbreviation
 * @returns {string} Normalized state abbreviation or empty string
 */
export function normalizeState(state) {
  if (!state) return '';

  const stateStr = String(state).trim();
  const stateLower = stateStr.toLowerCase();

  // Common state mappings
  const stateMap = {
    'ohio': 'OH',
    'oh': 'OH',
    'michigan': 'MI',
    'mi': 'MI',
    'indiana': 'IN',
    'in': 'IN',
    'pennsylvania': 'PA',
    'pa': 'PA',
    'kentucky': 'KY',
    'ky': 'KY',
    'west virginia': 'WV',
    'wv': 'WV'
  };

  if (stateMap[stateLower]) {
    return stateMap[stateLower];
  }

  // If already 2 uppercase letters, return as-is
  if (stateStr.length === 2 && stateStr === stateStr.toUpperCase()) {
    return stateStr;
  }

  // Otherwise return empty (unknown state)
  return '';
}

