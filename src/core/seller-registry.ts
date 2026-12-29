import crypto from 'node:crypto';
import path from 'node:path';
import type { AlicePaths, AlicePolicy } from '../config.js';
import { runDisclosureGate } from './disclosure-gate.js';
import { JsonlLedger, materializeById } from './ledger.js';
import { buildPublicContextBundle } from './workspace.js';

export type SellerRole =
  | 'asset_holder'
  | 'liquidator'
  | 'refurbisher'
  | 'authorized_reseller'
  | 'oem'
  | 'broker';

export type DeliverableScope =
  | 'complete_server'
  | 'gpu_tray_sled'
  | 'bare_card'
  | 'component'
  | 'turbine_package'
  | 'other';

export type ListingCondition = 'new' | 'new_surplus' | 'used_refurbished';
export type StockStatus = 'in_stock' | 'out_of_stock' | 'quote_only' | 'unknown';
export type PriceBasis = 'firm' | 'indicative' | 'starting_price';
export type LotCustody = 'owned' | 'consigned' | 'source_to_order' | 'unknown';
export type LotOutcomeStatus =
  | 'active'
  | 'can_source_only'
  | 'duplicate_forward'
  | 'no_reply'
  | 'rejected'
  | 'contradiction';

/**
 * Layer 1: Company / Seller record (deduplicated by domain or normalized name).
 */
export interface SellerRecord {
  id: string;
  name: string;
  legalEntity?: string;
  website?: string;
  domain?: string;
  email?: string;
  phone?: string;
  location?: string;
  role: SellerRole;
  scaleClaim?: string;
  scaleVerified: boolean;
  acceptsDisclosedRep: 'yes' | 'no' | 'unknown';
  sourceUrl?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Layer 2: Product Listing / Page observation tied to a SellerRecord.
 */
export interface SellerListingRecord {
  id: string;
  sellerId: string;
  sellerName: string;
  model: string;
  deliverableScope: DeliverableScope;
  condition: ListingCondition;
  stockStatus: StockStatus;
  priceUsd?: number;
  priceBasis: PriceBasis;
  specsSummary?: string;
  missingSpecs: string[];
  warrantyNote?: string;
  listingUrl: string;
  capturedDate: string;
  exclusionReasons: string[];
  sameMerchantVariantWarning?: string;
  comparableForUsedCompleteAvg: boolean;
  createdAt: string;
}

/**
 * Layer 3: Verifiable Physical Lot record (separated from marketing pages & generic shipping terms).
 */
export interface PhysicalLotRecord {
  id: string;
  sellerId: string;
  sellerName: string;
  listingId?: string;
  model: string;
  qty?: number;
  warehouseLocation?: string;
  custody: LotCustody;
  poweredForTest: 'yes' | 'no' | 'unknown';
  earliestInspectionDate: string;
  earliestReleaseDate: string;
  quoteExpiresAt?: string;
  redactedAssetSchedule: boolean;
  complianceReviewStatus: 'pending' | 'cleared' | 'blocked';
  outcomeStatus: LotOutcomeStatus;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AddSellerInput {
  name: string;
  legalEntity?: string;
  website?: string;
  email?: string;
  phone?: string;
  location?: string;
  role?: SellerRole;
  scaleClaim?: string;
  scaleVerified?: boolean;
  acceptsDisclosedRep?: 'yes' | 'no' | 'unknown';
  sourceUrl?: string;
  notes?: string;
}

export interface AddSellerListingInput {
  sellerId: string;
  model: string;
  deliverableScope?: DeliverableScope;
  condition?: ListingCondition;
  stockStatus?: StockStatus;
  priceUsd?: number;
  priceBasis?: PriceBasis;
  specsSummary?: string;
  missingSpecs?: string[];
  warrantyNote?: string;
  listingUrl: string;
  capturedDate?: string;
}

export interface AddPhysicalLotInput {
  sellerId: string;
  listingId?: string;
  model: string;
  qty?: number;
  warehouseLocation?: string;
  custody?: LotCustody;
  poweredForTest?: 'yes' | 'no' | 'unknown';
  earliestInspectionDate?: string;
  earliestReleaseDate?: string;
  quoteExpiresAt?: string;
  redactedAssetSchedule?: boolean;
  complianceReviewStatus?: 'pending' | 'cleared' | 'blocked';
  outcomeStatus?: LotOutcomeStatus;
  notes?: string;
}

export interface SellerVerificationReport {
  modelFilter?: string;
  totals: {
    distinctSellers: number;
    totalListings: number;
    comparableListings: number;
    distinctComparableSellers: number;
    excludedListings: number;
    activePhysicalLots: number;
    ownedPhysicalLots: number;
  };
  comparableAverageUsd: number | null;
  comparableAverageNote: string;
  comparableBySeller: Array<{
    sellerId: string;
    sellerName: string;
    role: SellerRole;
    lowestComparableUsd: number;
    listingCount: number;
    hasPhysicalLot: boolean;
    lotCustody?: LotCustody;
  }>;
  excludedListings: Array<{
    listingId: string;
    sellerName: string;
    model: string;
    priceUsd?: number;
    reasons: string[];
  }>;
  sameMerchantVariantWarnings: string[];
  failureBreakdown: Record<LotOutcomeStatus, number>;
}

export interface DraftSellerEnquiryInput {
  sellerId: string;
  model: string;
  mode: 'direct_buyer' | 'disclosed_rep';
  referenceQuantities?: string;
  locationNote?: string;
}

export interface SellerEnquiryDraft {
  sellerId: string;
  sellerName: string;
  toEmail?: string;
  mode: 'direct_buyer' | 'disclosed_rep';
  subject: string;
  body: string;
  disclosurePassed: true;
  humanReviewRequired: true;
  nonBindingNoticeIncluded: true;
}

export function openSellerLedgers(paths: AlicePaths): {
  sellers: JsonlLedger<SellerRecord>;
  listings: JsonlLedger<SellerListingRecord>;
  lots: JsonlLedger<PhysicalLotRecord>;
} {
  return {
    sellers: new JsonlLedger<SellerRecord>(path.join(paths.ledgerDir, 'sellers.jsonl')),
    listings: new JsonlLedger<SellerListingRecord>(path.join(paths.ledgerDir, 'seller-listings.jsonl')),
    lots: new JsonlLedger<PhysicalLotRecord>(path.join(paths.ledgerDir, 'physical-lots.jsonl')),
  };
}

function extractDomainFromUrlOrEmail(website?: string, email?: string): string | undefined {
  if (website?.trim()) {
    try {
      const u = new URL(website.includes('://') ? website.trim() : `https://${website.trim()}`);
      return u.hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      // ignore invalid URL
    }
  }
  if (email?.includes('@')) {
    const d = email.split('@').pop()?.trim().toLowerCase();
    if (d && d.includes('.')) return d;
  }
  return undefined;
}

function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Layer 1: Adds or deduplicates a Seller / Company record by normalized domain or name.
 */
export function addSeller(
  paths: AlicePaths,
  input: AddSellerInput,
): { seller: SellerRecord; deduplicated: boolean } {
  const name = input.name.trim();
  if (!name) throw new Error('Required: --name "<Company Name>"');
  const domain = extractDomainFromUrlOrEmail(input.website, input.email);
  const { sellers } = openSellerLedgers(paths);
  const existingAll = materializeById(sellers.readAll());

  const matched = existingAll.find(
    (s) =>
      (domain && s.domain && s.domain === domain) ||
      normalizeKey(s.name) === normalizeKey(name),
  );

  const now = new Date().toISOString();
  if (matched) {
    const updated: SellerRecord = {
      ...matched,
      name,
      legalEntity: input.legalEntity?.trim() || matched.legalEntity,
      website: input.website?.trim() || matched.website,
      domain: domain || matched.domain,
      email: input.email?.trim().toLowerCase() || matched.email,
      phone: input.phone?.trim() || matched.phone,
      location: input.location?.trim() || matched.location,
      role: input.role ?? matched.role,
      scaleClaim: input.scaleClaim?.trim() || matched.scaleClaim,
      scaleVerified: input.scaleVerified ?? matched.scaleVerified,
      acceptsDisclosedRep: input.acceptsDisclosedRep ?? matched.acceptsDisclosedRep,
      sourceUrl: input.sourceUrl?.trim() || matched.sourceUrl,
      notes: input.notes?.trim() || matched.notes,
      updatedAt: now,
    };
    sellers.append(updated);
    return { seller: updated, deduplicated: true };
  }

  const created: SellerRecord = {
    id: `slr_${crypto.randomBytes(4).toString('hex')}`,
    name,
    legalEntity: input.legalEntity?.trim() || undefined,
    website: input.website?.trim() || undefined,
    domain,
    email: input.email?.trim().toLowerCase() || undefined,
    phone: input.phone?.trim() || undefined,
    location: input.location?.trim() || undefined,
    role: input.role ?? 'refurbisher',
    scaleClaim: input.scaleClaim?.trim() || undefined,
    scaleVerified: Boolean(input.scaleVerified),
    acceptsDisclosedRep: input.acceptsDisclosedRep ?? 'unknown',
    sourceUrl: input.sourceUrl?.trim() || undefined,
    notes: input.notes?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
  sellers.append(created);
  return { seller: created, deduplicated: false };
}

export function listSellers(paths: AlicePaths): SellerRecord[] {
  return materializeById(openSellerLedgers(paths).sellers.readAll());
}

/**
 * Layer 2: Records a product listing page tied to a seller and deterministically flags
 * out-of-stock ghost pages, GPU trays/sleds vs complete servers, OEM starting prices,
 * and same-merchant duplicate config variants.
 */
export function addSellerListing(
  paths: AlicePaths,
  input: AddSellerListingInput,
): SellerListingRecord {
  const { sellers, listings } = openSellerLedgers(paths);
  const seller = materializeById(sellers.readAll()).find((s) => s.id === input.sellerId);
  if (!seller) {
    throw new Error(`Seller "${input.sellerId}" not found. Add the company first with \`alice seller add\`.`);
  }
  const model = input.model.trim();
  const listingUrl = input.listingUrl.trim();
  if (!model) throw new Error('Required: --model "H100 8-GPU XE9680"');
  if (!listingUrl) throw new Error('Required: --url "https://..."');

  const deliverableScope: DeliverableScope = input.deliverableScope ?? 'complete_server';
  const condition: ListingCondition = input.condition ?? 'used_refurbished';
  const stockStatus: StockStatus = input.stockStatus ?? 'unknown';
  const priceBasis: PriceBasis = input.priceBasis ?? 'indicative';

  const exclusionReasons: string[] = [];
  if (stockStatus === 'out_of_stock') {
    exclusionReasons.push('out_of_stock_excluded: Page indicates zero inventory / sold out — do not include in live supply or price averages.');
  }
  if (deliverableScope === 'gpu_tray_sled' || deliverableScope === 'bare_card' || deliverableScope === 'component') {
    exclusionReasons.push(`non_complete_system_excluded: Listing is ${deliverableScope} (missing full server host/CPUs/RAM/chassis) — do not compare against complete 8-GPU servers.`);
  }
  if (priceBasis === 'starting_price') {
    exclusionReasons.push('starting_price_not_used_quote: Base OEM starting price without bound configuration BOM — cannot be averaged as a comparable used quote.');
  }
  if (condition === 'new') {
    exclusionReasons.push('new_oem_price_not_used_quote: New-condition OEM pricing — keep separate from used/refurbished market averages.');
  }
  if (input.priceUsd === undefined) {
    exclusionReasons.push('quote_only_no_price: Listing requires enquiry for pricing.');
  }

  const priorSameSellerListings = materializeById(listings.readAll()).filter(
    (l) => l.sellerId === seller.id && normalizeKey(l.model).includes(normalizeKey(model).slice(0, 6)),
  );
  const sameMerchantVariantWarning =
    priorSameSellerListings.length > 0
      ? `Same merchant (${seller.name}) already has ${priorSameSellerListings.length} listing(s) for ${model}. Confirm whether these config pages share ONE physical lot before counting units or averaging prices.`
      : undefined;

  const comparableForUsedCompleteAvg =
    deliverableScope === 'complete_server' &&
    condition === 'used_refurbished' &&
    stockStatus === 'in_stock' &&
    priceBasis !== 'starting_price' &&
    typeof input.priceUsd === 'number' &&
    input.priceUsd > 0;

  const now = new Date().toISOString();
  const record: SellerListingRecord = {
    id: `lst_${crypto.randomBytes(4).toString('hex')}`,
    sellerId: seller.id,
    sellerName: seller.name,
    model,
    deliverableScope,
    condition,
    stockStatus,
    priceUsd: input.priceUsd,
    priceBasis,
    specsSummary: input.specsSummary?.trim() || undefined,
    missingSpecs: (input.missingSpecs ?? []).map((m) => m.trim()).filter(Boolean),
    warrantyNote: input.warrantyNote?.trim() || undefined,
    listingUrl,
    capturedDate: input.capturedDate?.trim() || now.slice(0, 10),
    exclusionReasons,
    sameMerchantVariantWarning,
    comparableForUsedCompleteAvg,
    createdAt: now,
  };
  listings.append(record);
  return record;
}

/**
 * Layer 3: Records a physical lot separately from website pages, keeping unverified
 * inspection/release dates explicitly marked "unconfirmed" and tracking failure outcomes.
 */
export function addPhysicalLot(
  paths: AlicePaths,
  input: AddPhysicalLotInput,
): PhysicalLotRecord {
  const { sellers, lots } = openSellerLedgers(paths);
  const seller = materializeById(sellers.readAll()).find((s) => s.id === input.sellerId);
  if (!seller) {
    throw new Error(`Seller "${input.sellerId}" not found.`);
  }
  const model = input.model.trim();
  if (!model) throw new Error('Required: --model "..."');

  const now = new Date().toISOString();
  const record: PhysicalLotRecord = {
    id: `lot_${crypto.randomBytes(4).toString('hex')}`,
    sellerId: seller.id,
    sellerName: seller.name,
    listingId: input.listingId?.trim() || undefined,
    model,
    qty: input.qty,
    warehouseLocation: input.warehouseLocation?.trim() || undefined,
    custody: input.custody ?? 'unknown',
    poweredForTest: input.poweredForTest ?? 'unknown',
    earliestInspectionDate: input.earliestInspectionDate?.trim() || 'unconfirmed',
    earliestReleaseDate: input.earliestReleaseDate?.trim() || 'unconfirmed',
    quoteExpiresAt: input.quoteExpiresAt?.trim() || undefined,
    redactedAssetSchedule: Boolean(input.redactedAssetSchedule),
    complianceReviewStatus: input.complianceReviewStatus ?? 'pending',
    outcomeStatus: input.outcomeStatus ?? 'active',
    notes: input.notes?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
  lots.append(record);
  return record;
}

export function listSellerListings(paths: AlicePaths, sellerId?: string): SellerListingRecord[] {
  const all = materializeById(openSellerLedgers(paths).listings.readAll());
  return sellerId ? all.filter((l) => l.sellerId === sellerId) : all;
}

export function listPhysicalLots(paths: AlicePaths, sellerId?: string): PhysicalLotRecord[] {
  const all = materializeById(openSellerLedgers(paths).lots.readAll());
  return sellerId ? all.filter((l) => l.sellerId === sellerId) : all;
}

/**
 * Produces an honest, site-deduplicated market verification report (Dec 29 Ch. 2-3 & Ch. 7):
 * - Excludes out-of-stock pages, GPU trays/sleds, OEM starting prices & new-machine quotes
 * - Deduplicates multiple config pages from the same merchant so no single seller gets 2x weight
 * - Refuses to fabricate a cross-merchant average unless >= 2 distinct sellers have comparable quotes
 */
export function buildSellerVerificationReport(
  paths: AlicePaths,
  filter?: { model?: string },
): SellerVerificationReport {
  const sellers = listSellers(paths);
  const sellerMap = new Map(sellers.map((s) => [s.id, s]));
  const modelNeedle = filter?.model?.trim().toLowerCase();

  const listings = listSellerListings(paths).filter(
    (l) => !modelNeedle || l.model.toLowerCase().includes(modelNeedle),
  );
  const lots = listPhysicalLots(paths).filter(
    (l) => !modelNeedle || l.model.toLowerCase().includes(modelNeedle),
  );

  const comparableListings = listings.filter((l) => l.comparableForUsedCompleteAvg);
  const excluded = listings.filter((l) => !l.comparableForUsedCompleteAvg);

  const bySeller = new Map<string, SellerListingRecord[]>();
  for (const l of comparableListings) {
    const arr = bySeller.get(l.sellerId) ?? [];
    arr.push(l);
    bySeller.set(l.sellerId, arr);
  }

  const comparableBySeller = [...bySeller.entries()]
    .map(([sellerId, rows]) => {
      const seller = sellerMap.get(sellerId);
      const lowestComparableUsd = Math.min(...rows.map((r) => r.priceUsd ?? Infinity));
      const sellerLots = lots.filter((lt) => lt.sellerId === sellerId && lt.outcomeStatus === 'active');
      const ownedLot = sellerLots.find((lt) => lt.custody === 'owned');
      return {
        sellerId,
        sellerName: seller?.name ?? rows[0].sellerName,
        role: seller?.role ?? 'refurbisher',
        lowestComparableUsd,
        listingCount: rows.length,
        hasPhysicalLot: sellerLots.length > 0,
        lotCustody: (ownedLot ?? sellerLots[0])?.custody,
      };
    })
    .sort((a, b) => a.lowestComparableUsd - b.lowestComparableUsd);

  let comparableAverageUsd: number | null = null;
  let comparableAverageNote: string;
  if (comparableBySeller.length >= 2) {
    const sum = comparableBySeller.reduce((acc, s) => acc + s.lowestComparableUsd, 0);
    comparableAverageUsd = Math.round(sum / comparableBySeller.length);
    comparableAverageNote = `Cross-merchant average across ${comparableBySeller.length} distinct sellers with in-stock used complete systems (deduplicated per merchant so variant configs do not double-weight).`;
  } else if (comparableBySeller.length === 1) {
    comparableAverageNote = `Insufficient cross-merchant sample: only 1 distinct seller (${comparableBySeller[0].sellerName}) has in-stock comparable complete-system listing(s) after excluding out-of-stock/component/starting-price pages.`;
  } else {
    comparableAverageNote =
      'Zero comparable in-stock used complete-system quotes verified so far. Collect verifiable physical-lot quotes before estimating market price.';
  }

  const failureBreakdown: Record<LotOutcomeStatus, number> = {
    active: 0,
    can_source_only: 0,
    duplicate_forward: 0,
    no_reply: 0,
    rejected: 0,
    contradiction: 0,
  };
  for (const lt of lots) {
    failureBreakdown[lt.outcomeStatus] = (failureBreakdown[lt.outcomeStatus] ?? 0) + 1;
  }

  const distinctSellerIdsInScope = new Set<string>([
    ...listings.map((l) => l.sellerId),
    ...lots.map((l) => l.sellerId),
    ...(modelNeedle ? [] : sellers.map((s) => s.id)),
  ]);

  return {
    modelFilter: filter?.model,
    totals: {
      distinctSellers: distinctSellerIdsInScope.size,
      totalListings: listings.length,
      comparableListings: comparableListings.length,
      distinctComparableSellers: comparableBySeller.length,
      excludedListings: excluded.length,
      activePhysicalLots: lots.filter((l) => l.outcomeStatus === 'active').length,
      ownedPhysicalLots: lots.filter((l) => l.outcomeStatus === 'active' && l.custody === 'owned').length,
    },
    comparableAverageUsd,
    comparableAverageNote,
    comparableBySeller,
    excludedListings: excluded.map((e) => ({
      listingId: e.id,
      sellerName: e.sellerName,
      model: e.model,
      priceUsd: e.priceUsd,
      reasons: e.exclusionReasons.length > 0 ? e.exclusionReasons : ['not_comparable_complete_used_system'],
    })),
    sameMerchantVariantWarnings: listings
      .map((l) => l.sameMerchantVariantWarning)
      .filter((w): w is string => Boolean(w)),
    failureBreakdown,
  };
}

function extractPublicSenderIdentity(paths: AlicePaths, policy: AlicePolicy): {
  name: string;
  company: string;
  role: string;
} {
  const bundle = buildPublicContextBundle(paths);
  const pick = (label: string): string | undefined => {
    const m = bundle.text.match(new RegExp(`^\\s*-\\s*${label}:\\s*(.+)$`, 'im'));
    return m?.[1]?.trim() || undefined;
  };
  return {
    name: pick('Name') ?? (policy.profile.displayName || '[Your Name]'),
    company: pick('Company') ?? (policy.profile.company || '[Your Company]'),
    role: pick('Role') ?? (policy.profile.role || 'Sourcing & Partnerships'),
  };
}

/**
 * Generates a Disclosure-Gated, non-binding first-contact enquiry draft tailored to a seller,
 * strictly enforcing the "no binding authority / end-user compliance clearance first" discipline.
 */
export function draftSellerEnquiry(
  paths: AlicePaths,
  policy: AlicePolicy,
  input: DraftSellerEnquiryInput,
): SellerEnquiryDraft {
  const seller = listSellers(paths).find((s) => s.id === input.sellerId);
  if (!seller) {
    throw new Error(`Seller "${input.sellerId}" not found.`);
  }
  const model = input.model.trim();
  if (!model) throw new Error('Required: --model "8-GPU H100 / H200"');

  const sender = extractPublicSenderIdentity(paths, policy);
  const refQty = input.referenceQuantities?.trim() || '1 test system, 8 systems, and 32 matching systems';
  const locNote = input.locationNote?.trim() || 'US warehouse';

  let subject: string;
  let body: string;

  if (input.mode === 'disclosed_rep') {
    subject = `Disclosed buyer representative eligibility — ${model} lots`;
    body = [
      `Hi ${seller.name} team,`,
      ``,
      `I'm ${sender.name} at ${sender.company}. We are evaluating whether we could assist a prospective buyer with sourcing and independent inspection of complete ${model} systems (${locNote}). We do not currently have authority to bind a buyer, place an order, or receive funds.`,
      ``,
      `Do you work with a disclosed sourcing representative when the qualified end user contracts and pays you directly? If so, could you share your registration and compliance requirements and confirm when end-user identity must be disclosed?`,
      ``,
      `For any currently controlled lots, please distinguish owned inventory from consignment or source-to-order supply, and let us know whether powered pre-shipment inspection (DCGM / NCCL) and a redacted asset schedule are available. All required parties, deployment locations, and end-use reviews will be completed before any offer.`,
      ``,
      `Best,`,
      `${sender.name}`,
      `${sender.company} · ${sender.role}`,
    ].join('\n');
  } else {
    subject = `Inspection and pricing enquiry — used ${model} lots`;
    body = [
      `Hi ${seller.name} team,`,
      ``,
      `I'm reviewing options for a potential purchase of complete ${model} systems (${locNote}). Could you confirm whether you physically own units on site today, hold a signed consignment mandate, or source after an order?`,
      ``,
      `For each physical lot, could you share the exact OEM model, condition (separating new surplus from used/refurbished), unallocated quantity, warehouse city/state, earliest powered inspection and release dates, and indicative USD pickup price? A redacted asset list would also help us avoid duplicate listings.`,
      ``,
      `Planning reference sizes are ${refQty}. This is a non-binding planning enquiry; final buyer entity, site, and end-use compliance review must be settled before any offer.`,
      ``,
      `Best,`,
      `${sender.name}`,
      `${sender.company} · ${sender.role}`,
    ].join('\n');
  }

  const gate = runDisclosureGate({
    text: `${subject}\n${body}`,
    destination: 'cold_email',
    paths,
    policy,
  });
  if (!gate.passed) {
    throw new Error(
      `Disclosure Gate blocked seller enquiry draft: ${gate.findings.map((f) => f.message).join(' | ')}`,
    );
  }

  return {
    sellerId: seller.id,
    sellerName: seller.name,
    toEmail: seller.email,
    mode: input.mode,
    subject,
    body,
    disclosurePassed: true,
    humanReviewRequired: true,
    nonBindingNoticeIncluded: true,
  };
}
