export interface FactCheckResult {
  passed: boolean;
  detectedClaims: string[];
  validSourceUrls: string[];
  invalidSourceUrls: string[];
  reason?: string;
}

const FACT_PATTERNS: RegExp[] = [
  // Power / compute / capacity claims (e.g. 50MW, 128 H200, 2.5 GW, 400 racks)
  /\b\d+(?:[.,]\d+)?\s*(?:MW|GW|kW|kVA|MVA|GPUs?|H100s?|H200s?|B200s?|GB200s?|racks?|turbines?|units?)\b/gi,
  // Quarter / year delivery or project dates (e.g. Q2 2027, 2028)
  /\b(?:Q[1-4]\s*20[2-4]\d|20[2-4]\d\s*Q[1-4]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20[2-4]\d)\b/gi,
  // Funding / pricing / capex numbers (e.g. $50M, $1.2B, USD 20M)
  /(?:\$|USD\s*)\d+(?:[.,]\d+)?\s*(?:k|m|b|million|billion)?\b/gi,
];

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return false;
    return u.hostname.includes('.');
  } catch {
    return false;
  }
}

/**
 * Deterministic acceptance check from the 2026-12-05 switchable-skills spec:
 * Every cold-outreach draft stating concrete prospect numbers, capacities, or dates
 * must carry verifiable official source URL(s) so the human reviewer can click-verify
 * before sending.
 */
export function runFactWithSourceCheck(input: {
  text: string;
  sourceUrls?: string[];
  requireSourceUrls: boolean;
}): FactCheckResult {
  const detectedSet = new Set<string>();
  for (const rx of FACT_PATTERNS) {
    const matches = input.text.match(rx) ?? [];
    for (const m of matches) {
      detectedSet.add(m.trim());
    }
  }
  const detectedClaims = Array.from(detectedSet);

  const rawUrls = (input.sourceUrls ?? []).map((u) => u.trim()).filter(Boolean);
  const validSourceUrls = rawUrls.filter(isValidHttpUrl);
  const invalidSourceUrls = rawUrls.filter((u) => !isValidHttpUrl(u));

  if (invalidSourceUrls.length > 0) {
    return {
      passed: false,
      detectedClaims,
      validSourceUrls,
      invalidSourceUrls,
      reason: `Invalid source URL(s): ${invalidSourceUrls.join(', ')}. Provide public https:// links.`,
    };
  }

  if (input.requireSourceUrls && detectedClaims.length > 0 && validSourceUrls.length === 0) {
    return {
      passed: false,
      detectedClaims,
      validSourceUrls,
      invalidSourceUrls,
      reason: `Draft states factual claims (${detectedClaims.slice(0, 4).join(', ')}) without a verifiable official source URL. Pass --source-url <https://...> so the reviewer can confirm facts before sending.`,
    };
  }

  return {
    passed: true,
    detectedClaims,
    validSourceUrls,
    invalidSourceUrls,
  };
}
