import fetch from 'node-fetch';

import { normalizeState } from './utils.js';

/**
 * Parse address string to extract street, city, and zip components.
 * Handles various formats like "1501 Lafayette Boulevard, Toledo, OH 43402" or "1501 Lafayette Boulevard, Toledo".
 *
 * @param {string} address - Full address string
 * @param {string} zip - Optional separate ZIP code
 * @returns {object} { street: string, city: string, zip: string }
 */
export function parseAddress(address, zip = '') {
  if (!address) return { street: '', city: '', zip: '' };

  const addressStr = String(address).trim();
  const zipStr = String(zip || '').trim();

  // Try to extract ZIP (supports ZIP+4) from address if not provided separately
  // Pattern: 5 digits with optional -4 digits
  const zipMatch = addressStr.match(/\b(\d{5})(?:-\d{4})?\b/);
  const extractedZip = zipMatch ? zipMatch[1] : zipStr;

  // Remove ZIP/ZIP+4 from address string for parsing
  let addressWithoutZip = addressStr.replace(/\b\d{5}(?:-\d{4})?\b/, '').trim();

  // Split by commas to get parts
  const parts = addressWithoutZip.split(',').map(s => s.trim()).filter(Boolean);

  if (parts.length === 0) {
    return { street: addressStr, city: '', zip: extractedZip };
  }

  // Last part is likely city (or city + state)
  const lastPart = parts[parts.length - 1];
  const streetParts = parts.slice(0, -1);
  const street = streetParts.join(', ') || addressStr;

  // Check if last part contains state abbreviation (2 uppercase letters)
  const stateMatch = lastPart.match(/\b([A-Z]{2})\b/);
  const city = stateMatch ? lastPart.replace(/\b[A-Z]{2}\b/, '').trim() : lastPart;

  return {
    street: street.trim(),
    city: city.trim(),
    zip: extractedZip
  };
}

/**
 * Format display address string without duplicate city names.
 *
 * @param {string} streetAddress - Full address from caller (may already include city)
 * @param {string} city - City name (if captured separately)
 * @param {string} zip - ZIP code
 * @param {string} state - State abbreviation (e.g., "OH") or empty string
 * @returns {string} Formatted address string (e.g., "1501 Lafayette Boulevard, Toledo, OH 43402")
 */
export function formatDisplayAddress(streetAddress, city, zip, state = '') {
  if (!streetAddress) return '';

  // Parse address to extract components
  const parsed = parseAddress(streetAddress, zip);

  // Use provided city if available, otherwise use parsed city
  const cityName = String(city || parsed.city || '').trim();
  const zipCode = parsed.zip || String(zip || '').trim();
  const normalizedState = normalizeState(state);

  // Check if streetAddress already contains the city (case-insensitive)
  const streetLower = parsed.street.toLowerCase();
  const cityLower = cityName.toLowerCase();
  const cityAlreadyInStreet = cityName && streetLower.includes(cityLower);

  // Build address parts
  const parts = [parsed.street];

  // Only add city if it's not already in the street address
  if (cityName && !cityAlreadyInStreet) {
    parts.push(cityName);
  }

  // Add state if provided
  if (state) {
    parts.push(state);
  }

  // Add ZIP if provided
  if (zipCode) {
    parts.push(zipCode);
  }

  return parts.join(', ');
}

export function buildFullAddress(address, city, state, zip) {
  if (!address) return '';
  const parts = [String(address).trim()].filter(Boolean);
  const cityPart = city ? String(city).trim() : '';
  if (cityPart) parts.push(cityPart);
  const statePart = normalizeState(state || '');
  const zipPart = zip ? String(zip).trim() : '';
  const stateZip = [statePart, zipPart].filter(Boolean).join(' ');
  if (stateZip) parts.push(stateZip);
  return parts.join(', ');
}

export function getSingleAllowedState(allowedStates) {
  const normalizedAllowed = Array.isArray(allowedStates)
    ? allowedStates.map(s => normalizeState(s)).filter(Boolean)
    : [];
  return normalizedAllowed.length === 1 ? normalizedAllowed[0] : '';
}

export function buildValidationAddressLine({ address, city, zip, allowedStates }) {
  const street = String(address || '').replace(/\s+/g, ' ').trim();
  const cityPart = String(city || '').replace(/\s+/g, ' ').trim();
  const zipDigits = String(zip || '').replace(/\D/g, '');
  const includeState = getSingleAllowedState(allowedStates);
  return [street, cityPart, includeState, zipDigits].filter(Boolean).join(', ');
}

export async function validateAddressWithGoogle({ addressLine, traceId }) {
  if (!process.env.GOOGLE_ADDRESS_API_KEY) {
    return { ok: false, error: 'missing_api_key' };
  }
  if (!addressLine) {
    return { ok: false, error: 'missing_address_line' };
  }

  console.log(JSON.stringify({
    type: 'address_validation_request',
    traceId: traceId || null,
    addressLine
  }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(
      `https://addressvalidation.googleapis.com/v1:validateAddress?key=${process.env.GOOGLE_ADDRESS_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          address: {
            regionCode: 'US',
            addressLines: [addressLine]
          },
          enableUspsCass: true
        })
      }
    );

    if (!resp.ok) {
      const text = await resp.text();
      return { ok: false, error: `http_${resp.status}`, detail: text.slice(0, 500) };
    }

    const data = await resp.json();
    const result = data?.result || {};
    const verdict = result?.verdict || {};
    const postal = result?.address?.postalAddress || {};

    const addressLines = Array.isArray(postal.addressLines) ? postal.addressLines : [];
    const line1 = addressLines[0] || '';
    const lineRest = addressLines.slice(1).filter(Boolean).join(', ');
    const city = postal.locality || '';
    const state = postal.administrativeArea || '';
    const zip = postal.postalCode || '';
    const validatedAddress = [
      [line1, lineRest].filter(Boolean).join(', '),
      [city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
    ].filter(Boolean).join(', ');

    const granularity = verdict.validationGranularity || null;
    const highConfidence =
      (granularity === 'PREMISE' || granularity === 'SUB_PREMISE' || granularity === 'ROOFTOP') &&
      !verdict.hasUnconfirmedComponents;

    const resultPayload = {
      ok: true,
      validatedAddress: validatedAddress || null,
      highConfidence,
      meta: {
        granularity,
        hasUnconfirmedComponents: !!verdict.hasUnconfirmedComponents,
        hasInferredComponents: !!verdict.hasInferredComponents,
        hasReplacedComponents: !!verdict.hasReplacedComponents
      }
    };
    console.log(JSON.stringify({
      type: 'address_validation_response',
      traceId: traceId || null,
      ok: resultPayload.ok,
      highConfidence: resultPayload.highConfidence,
      validatedAddress: resultPayload.validatedAddress,
      meta: resultPayload.meta
    }));
    return resultPayload;
  } catch (e) {
    console.log(JSON.stringify({
      type: 'address_validation_response',
      traceId: traceId || null,
      ok: false,
      error: 'exception',
      detail: e?.message || String(e)
    }));
    return { ok: false, error: 'exception', detail: e?.message || String(e) };
  } finally {
    clearTimeout(timeout);
  }
}

