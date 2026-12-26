const INDIC_DIGIT_ZERO_CODE_POINTS = [
  0x0660, // Arabic-Indic
  0x06f0, // Extended Arabic-Indic
  0x0966, // Devanagari
  0x09e6, // Bengali
  0x0a66, // Gurmukhi
  0x0ae6, // Gujarati
  0x0b66, // Odia
  0x0be6, // Tamil
  0x0c66, // Telugu
  0x0ce6, // Kannada
  0x0d66, // Malayalam
];

/**
 * Normalizes common Indian-script decimal digits to ASCII digits.
 */
export function normalizeIndianDigits(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    let replacement: string | null = null;
    if (cp !== undefined) {
      for (const zero of INDIC_DIGIT_ZERO_CODE_POINTS) {
        if (cp >= zero && cp <= zero + 9) {
          replacement = String(cp - zero);
          break;
        }
      }
    }
    out += replacement ?? ch;
  }
  return out;
}

export const GENERIC_ADDRESS_WORDS = new Set([
  "address",
  "addr",
  "flat",
  "flt",
  "house",
  "hno",
  "no",
  "num",
  "number",
  "plot",
  "block",
  "blk",
  "floor",
  "flr",
  "wing",
  "tower",
  "apt",
  "apartment",
  "building",
  "bldg",
  "road",
  "rd",
  "street",
  "st",
  "lane",
  "ln",
  "gali",
  "marg",
  "sector",
  "sec",
  "phase",
  "ph",
  "area",
  "colony",
  "nagar",
  "vihar",
  "enclave",
  "layout",
  "cross",
  "main",
  "near",
  "nr",
  "opp",
  "opposite",
  "behind",
  "beside",
  "next",
  "front",
  "back",
  "mandir",
  "temple",
  "masjid",
  "church",
  "school",
  "hospital",
  "park",
  "gate",
  "circle",
  "chowk",
  "chowki",
  "stop",
  "station",
  "mall",
  "shop",
  "market",
  "store",
  "office",
  "city",
  "town",
  "village",
  "pin",
  "pincode",
  "zip",
  "code",
  "issue",
  "wrong",
  "change",
  "update",
  "new",
  "my",
  "the",
  "and",
  "for",
  "with",
  "from",
  "to",
  "at",
  "in",
  "on",
  "of",
  "hai",
  "mein",
  "me",
  "pe",
  "ko",
  "ke",
  "ka",
  "ki",
  "paas",
  "saamne",
  "samne",
]);

const ADDRESS_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  apartment: "apt",
  apartments: "apt",
  apt: "apt",
  appt: "apt",
  opposite: "opp",
  opp: "opp",
  near: "near",
  nr: "near",
  road: "rd",
  rd: "rd",
  street: "st",
  st: "st",
  block: "blk",
  blk: "blk",
  floor: "flr",
  flr: "flr",
  building: "bldg",
  bldg: "bldg",
  lane: "ln",
  ln: "ln",
  house: "hno",
  hno: "hno",
  number: "no",
  num: "no",
  sector: "sec",
  sec: "sec",
  phase: "ph",
  ph: "ph",
  bengaluru: "blr",
  bangalore: "blr",
  blr: "blr",
  hyderabad: "hyd",
  mumbai: "mum",
  bombay: "mum",
  chennai: "che",
  madras: "che",
  kolkata: "kol",
  calcutta: "kol",
};

const UNSAFE_MODEL_TEXT_REGEX = /[*+?^$|\\[\]{}()\u0000-\u001f]/;

export function tokenizeAddressText(text: string): string[] {
  let normalized = normalizeIndianDigits(text)
    .normalize("NFKC")
    .toLowerCase();
  // Join compound alphanumeric identifiers such as 12-A/12A and B-12/B12,
  // while keeping digit/digit boundaries such as 12/3 separate ("12", "3").
  let previous: string;
  do {
    previous = normalized;
    normalized = normalized
      .replace(/(\p{N})[-/]+(\p{L})/gu, "$1$2")
      .replace(/(\p{L})[-/]+(\p{N})/gu, "$1$2");
  } while (normalized !== previous);

  return normalized
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .map((token) => {
      const withoutOrdinal = /^\d+(?:st|nd|rd|th)$/.test(token)
        ? token.replace(/(?:st|nd|rd|th)$/, "")
        : token;
      return ADDRESS_TOKEN_ALIASES[withoutOrdinal] ?? withoutOrdinal;
    })
    .filter(Boolean);
}

function isMeaningfulAddressToken(token: string): boolean {
  if (GENERIC_ADDRESS_WORDS.has(token)) {
    return false;
  }
  // Six-digit pincodes must never satisfy landmark/city/house grounding.
  if (/^\d{6}$/.test(token)) {
    return false;
  }
  return /[\p{L}\p{N}]/u.test(token);
}

/**
 * Strictly authorizes every meaningful model-supplied address token against the
 * customer's own words. No substring or percentage-overlap acceptance is allowed.
 */
export function groundAddressText(
  customerText: string,
  modelValue: string | null | undefined
): string | undefined {
  const raw = modelValue?.trim();
  if (!raw || UNSAFE_MODEL_TEXT_REGEX.test(raw)) {
    return undefined;
  }
  const modelTokens = tokenizeAddressText(raw);
  const meaningful = modelTokens.filter(isMeaningfulAddressToken);
  if (meaningful.length === 0) {
    return undefined;
  }
  const customerTokens = new Set(tokenizeAddressText(customerText));
  return meaningful.every((token) => customerTokens.has(token)) ? raw : undefined;
}

/**
 * Normalizes a model-supplied pincode without ever constructing a RegExp from
 * model output. Only 6-digit groupings separated by whitespace/hyphens pass.
 */
export function normalizePincode(value: string | null | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const digits = normalizeIndianDigits(raw);
  if (!/^[0-9\s-]+$/.test(digits)) {
    return undefined;
  }
  const compact = digits.replace(/[\s-]+/g, "");
  return /^\d{6}$/.test(compact) ? compact : undefined;
}

/**
 * Boundary-safe pincode grounding that tolerates spaced pincodes and Indian
 * numerals while rejecting substring matches such as 56003812 matching 560038.
 */
export function textContainsGroundedPincode(
  customerText: string,
  pincode: string
): boolean {
  const text = normalizeIndianDigits(customerText);
  const isDigit = (ch: string | undefined): boolean =>
    ch !== undefined && ch >= "0" && ch <= "9";
  const isSeparator = (ch: string | undefined): boolean =>
    ch === " " ||
    ch === "-" ||
    ch === "_" ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r";

  for (let i = 0; i < text.length; i += 1) {
    if (!isDigit(text[i])) {
      continue;
    }
    if (i > 0 && isDigit(text[i - 1])) {
      continue;
    }

    let digits = "";
    let j = i;
    while (j < text.length && digits.length < pincode.length) {
      const ch = text[j];
      if (isDigit(ch)) {
        digits += ch;
        j += 1;
        continue;
      }
      if (isSeparator(ch)) {
        let k = j;
        while (k < text.length && isSeparator(text[k])) {
          k += 1;
        }
        if (k < text.length && isDigit(text[k])) {
          j = k;
          continue;
        }
      }
      break;
    }

    if (digits === pincode && !isDigit(text[j])) {
      return true;
    }
  }
  return false;
}

/**
 * Requires the address line to contain a genuine house/flat/plot identifier
 * (a token containing a digit) rather than just a street or landmark.
 */
export function hasMeaningfulHouseOrPlotInfo(line1: string): boolean {
  const tokens = tokenizeAddressText(line1);
  return tokens.some((token) => {
    if (GENERIC_ADDRESS_WORDS.has(token)) {
      return false;
    }
    if (/^\d{6}$/.test(token)) {
      return false;
    }
    return /\d/.test(token);
  });
}

export interface LocalAddressFields {
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
}

export interface AddressRedactionResult {
  maskedText: string;
  addressDetected: boolean;
  extracted: LocalAddressFields;
  pincodesMasked: string[];
}

const PHONE_SPAN_REGEX =
  /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9](?:\d{4}[-\s]?\d{5}|\d{2}[-\s]?\d{3}[-\s]?\d{4})(?!\d)/g;

const NON_PINCODE_LABEL_REGEX =
  /(?:order\s*(?:id|no|number|#)?|awb|otp|ticket|ref(?:erence)?|txn|transaction|invoice|tracking)\s*[:#-]?\s*$/iu;

const PINCODE_LABEL_REGEX =
  /(?:pin\s*code|pincode|pin|zip\s*code|zip|पिन\s*कोड|पिनकोड|पिन|பின்கோடு|பின்)\s*[:#-]?\s*$/iu;

const ADDRESS_INTRO_REGEX =
  /(?:(?:my\s+|mera\s+|humara\s+|apna\s+)?(?:new|naya|updated?|corrected|change|shift|shifted|moved)\s+(?:delivery\s+)?address(?:\s+(?:is|to|hai|as|ko))?\s*[:\-]?|(?:address|deliver|re-?deliver)\s+(?:is|to|at|hai)\s*[:\-]?|address\s*:\s*|address\s+change\s+kar\s+do\s*[:\-]?|(?:कृपया\s*)?(?:नया\s*|अपना\s*)?पता(?:\s*(?:अपडेट\s*करें|बदलें|है))?\s*[:\-]\s*|(?:என்\s*|புதிய\s*)?முகவரி(?:யை\s*மாற்றவும்)?\s*[:\-]\s*)/giu;

const LANDMARK_SPAN_REGEX =
  /(?:^(?:near|opp|opposite|behind|beside|next\s+to|in\s+front\s+of|landmark)\b|\bke\s+(?:paas|samne|saamne|peeche|bagal\s+mein)\b|(?:के\s*पास|के\s*सामने|के\s*पीछे|नजदीक)|(?:அருகில்|எதிரில்|பின்புறம்)|\b(?:hospital|temple|mandir|masjid|church|school|college|atm|bank|metro|station|mall|park|chowk|gate|bus\s*stand)\b|(?:கோவில்|மருத்துவமனை|பஸ்\s*ஸ்டாண்ட்|मंदिर|अस्पताल|स्टेशन))/iu;

const ADDRESS_BODY_CUE_REGEX =
  /(?:\b(?:flat|flt|h\.?\s*no|house\s*no|house\s*number|plot|door\s*no|apt|apartment|residency|enclave|villa|tower|wing|sector|phase|stage|road|rd|street|st|lane|ln|nagar|colony|vihar|layout|gali|marg|chowk|pincode|pin\s*code|near|opp|opposite|behind|beside|landmark)\b|(?:मकान(?:\s*नंबर)?|फ्लैट|गली|मार्ग|नगर|कॉलोनी|विहार|पिनकोड|पिन\s*कोड|के\s*पास|के\s*सामने)|(?:எண்|பிளாட்|தெரு|நகர்|சாலை|அருகில்|பின்கோடு))/iu;

const UNIT_WITH_NUMBER_REGEX =
  /(?:\b(?:flat|flt|h\.?\s*no|house(?:\s*no)?|plot(?:\s*no)?|door(?:\s*no)?|block|blk|sector|sec|phase|stage)\s*[#:\-]?\s*\d+[a-z]?|(?<!(?:order\s*(?:id|no|number|#)|awb|otp|pin(?:code)?|rs\.?|inr)\s*)\b\d{1,4}[a-z]?(?:[-/][a-z0-9]+)?\s*,?\s+(?!(?:deliver|reattempt|reschedule|tomorrow|today|day|days|hours|mins|pm|am|pin|pincode|off|percent)\b)[a-z]{3,}|(?:मकान(?:\s*नंबर)?|फ्लैट|मकान|प्लॉट|सेक्टर)\s*\d+|(?:எண்|பிளாட்)\s*\d+)/iu;

const NON_ADDRESS_COMPLAINT_ONLY_REGEX =
  /\b(?:flat|address)\s+(?:number\s+)?(?:issue|problem|wrong|galat)\b/i;

const HINGLISH_MISSING_UNIT_INTRO_REGEX =
  /^\s*(?:ghar|makaan|makan)\s+(?:ka\s+)?(?:number|no\.?|num)\s+missing(?:\s+(?:tha|thi|the|hai|ho\s+gaya(?:\s+tha)?))?\s*[.,:\-]?\s+/iu;

const TRAILING_NON_ADDRESS_CONJ_REGEX =
  /\s+(?:and|aur|और|மற்றும்)\s+(?:deliver|reattempt|reschedule|send|bhej|kar|cancel|return|please\s+deliver)\b/iu;

const SENTENCE_TERMINATOR_REGEX =
  /(?<!\b(?:H|No|St|Rd|Dr|Mr|Mrs|Ms|Opp|Nr))\.(?=\s|$)|[!?\n।]/u;

function findSentenceBreaks(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const isEndPunct =
      ch === "!" ||
      ch === "?" ||
      ch === "\n" ||
      ch === "।" ||
      (ch === "." &&
        (i + 1 === text.length || /\s/.test(text[i + 1] ?? "")) &&
        !/\b(?:H|No|St|Rd|Dr|Mr|Mrs|Ms|Opp|Nr)$/i.test(text.slice(0, i)));
    if (isEndPunct) {
      if (i > start) {
        spans.push({ start, end: i });
      }
      start = i + 1;
    }
  }
  if (start < text.length) {
    spans.push({ start, end: text.length });
  }
  return spans;
}
function overLaps(
  start: number,
  end: number,
  spans: ReadonlyArray<{ start: number; end: number }>
): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function buildNormalizedDigitMapping(rawText: string): {
  norm: string;
  canSliceDirectly: boolean;
} {
  const norm = normalizeIndianDigits(rawText);
  return { norm, canSliceDirectly: norm.length === rawText.length };
}

function stripTrailingClausePincode(
  segment: string,
  allowUnlabeledShortPin: boolean
): { cleaned: string; pincode?: string; maskedPin?: string } {
  const { norm } = buildNormalizedDigitMapping(segment);
  const labeledMatch = norm.match(
    /(?:,|\s)*(?:pin\s*code|pincode|pin|zip\s*code|zip|पिन\s*कोड|पिनकोड|पिन|பின்கோடு|பின்)\s*[:#\-]?\s*(\d(?:[\s-]?\d){3,7})\s*$/iu
  );
  if (labeledMatch && labeledMatch.index !== undefined) {
    const rawPinDigits = (labeledMatch[1] ?? "").replace(/[\s-]+/g, "");
    const cleaned = segment.slice(0, labeledMatch.index).trim();
    return {
      cleaned,
      pincode: rawPinDigits,
      maskedPin: rawPinDigits,
    };
  }

  const validSixMatch = norm.match(/(?:,|\s)*(?<!\d)([1-9]\d{2}[\s-]?\d{3})\s*$/u);
  if (validSixMatch && validSixMatch.index !== undefined) {
    const rawPinDigits = (validSixMatch[1] ?? "").replace(/[\s-]+/g, "");
    return {
      cleaned: segment.slice(0, validSixMatch.index).trim(),
      pincode: rawPinDigits,
      maskedPin: rawPinDigits,
    };
  }

  if (allowUnlabeledShortPin) {
    const shortPinMatch = norm.match(/(?:,|\s)+(?<!\d)(\d{4,5})\s*$/u);
    if (shortPinMatch && shortPinMatch.index !== undefined) {
      const rawPinDigits = shortPinMatch[1] ?? "";
      return {
        cleaned: segment.slice(0, shortPinMatch.index).trim(),
        pincode: rawPinDigits,
        maskedPin: rawPinDigits,
      };
    }
  }

  return { cleaned: segment.trim() };
}

function parseAddressSpanFields(
  originalText: string,
  spanRaw: string
): LocalAddressFields {
  const strippedPin = stripTrailingClausePincode(spanRaw, true);
  let body = strippedPin.cleaned.replace(/^[\s,:-]+|[\s,:-]+$/g, "");
  let pincode = strippedPin.pincode;

  if (!body && !pincode) {
    return {};
  }

  // Split remaining comma segments cleanly
  const parts = body
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  let landmark: string | undefined;
  let city: string | undefined;
  const lineParts: string[] = [];

  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx] ?? "";
    if (!part) {
      continue;
    }

    // If a trailing segment combines "Pune" or "landmark", split pincode if still present
    const partPin = stripTrailingClausePincode(part, idx === parts.length - 1);
    const cleanedPart = partPin.cleaned;
    if (!pincode && partPin.pincode) {
      pincode = partPin.pincode;
    }
    if (!cleanedPart) {
      continue;
    }

    if (LANDMARK_SPAN_REGEX.test(cleanedPart) && !landmark) {
      landmark = cleanedPart;
      continue;
    }

    const isLastPart = idx === parts.length - 1;
    const isShortAlphaCity =
      isLastPart &&
      !/\d/.test(normalizeIndianDigits(cleanedPart)) &&
      cleanedPart.split(/\s+/).length <= 2 &&
      !GENERIC_ADDRESS_WORDS.has(cleanedPart.toLowerCase()) &&
      (lineParts.length > 0 || Boolean(landmark));

    if (isShortAlphaCity && !city) {
      city = cleanedPart;
      continue;
    }

    lineParts.push(cleanedPart);
  }

  const lineCandidate = lineParts.join(", ").trim();
  const groundedLine1 = lineCandidate
    ? groundAddressText(originalText, lineCandidate)
    : undefined;
  const groundedLandmark = landmark
    ? groundAddressText(originalText, landmark)
    : undefined;
  const groundedCity = city ? groundAddressText(originalText, city) : undefined;

  let finalPincode: string | undefined;
  if (pincode) {
    const validSix = normalizePincode(pincode);
    if (validSix && textContainsGroundedPincode(originalText, validSix)) {
      finalPincode = validSix;
    } else if (/^\d{4,8}$/.test(pincode)) {
      // Preserve explicit malformed pincode only if digits appear verbatim at a boundary
      // in the normalized input so deterministic validation returns INVALID_PINCODE_FORMAT.
      const { norm } = buildNormalizedDigitMapping(originalText);
      const idx = norm.indexOf(pincode);
      if (idx !== -1) {
        const before = idx > 0 ? norm[idx - 1] : undefined;
        const after = idx + pincode.length < norm.length ? norm[idx + pincode.length] : undefined;
        const boundaryOk =
          (before === undefined || before < "0" || before > "9") &&
          (after === undefined || after < "0" || after > "9");
        if (boundaryOk) {
          finalPincode = pincode;
        }
      }
    }
  }

  return {
    line1: groundedLine1,
    landmark: groundedLandmark,
    city: groundedCity,
    pincode: finalPincode,
  };
}

/**
 * Extracts address/pincode data locally and replaces all detected address spans,
 * house/street/landmark phrases, and pincodes with safe placeholders before any
 * text is serialized into a third-party LLM request.
 */
export function extractAndRedactAddress(rawText: string): AddressRedactionResult {
  if (!rawText.trim()) {
    return {
      maskedText: rawText,
      addressDetected: false,
      extracted: {},
      pincodesMasked: [],
    };
  }

  const { norm, canSliceDirectly } = buildNormalizedDigitMapping(rawText);
  if (!canSliceDirectly) {
    // Fallback safe path if Indic conversion changes UTF-16 length unexpectedly
    return {
      maskedText: "[ADDRESS]",
      addressDetected: true,
      extracted: {},
      pincodesMasked: [],
    };
  }

  const phoneSpans: Array<{ start: number; end: number }> = [];
  PHONE_SPAN_REGEX.lastIndex = 0;
  let phoneMatch: RegExpExecArray | null;
  while ((phoneMatch = PHONE_SPAN_REGEX.exec(norm)) !== null) {
    phoneSpans.push({
      start: phoneMatch.index,
      end: phoneMatch.index + phoneMatch[0].length,
    });
  }

  const replacements: Array<{
    start: number;
    end: number;
    token: string;
    spanText: string;
    isAddressSpan: boolean;
  }> = [];

  // 1. Capture explicit address-intro spans (e.g., "Update address to ... and deliver...")
  ADDRESS_INTRO_REGEX.lastIndex = 0;
  let introMatch: RegExpExecArray | null;
  while ((introMatch = ADDRESS_INTRO_REGEX.exec(norm)) !== null) {
    const bodyStart = introMatch.index + introMatch[0].length;
    if (bodyStart >= norm.length) {
      continue;
    }
    const restNorm = norm.slice(bodyStart);
    const relTermMatch = restNorm.match(SENTENCE_TERMINATOR_REGEX);
    let bodyRelEnd = relTermMatch?.index ?? restNorm.length;
    const conjIdx = restNorm.slice(0, bodyRelEnd).search(TRAILING_NON_ADDRESS_CONJ_REGEX);
    if (conjIdx !== -1) {
      bodyRelEnd = conjIdx;
    }
    const bodyEnd = bodyStart + bodyRelEnd;
    const rawSlice = rawText.slice(bodyStart, bodyEnd).trim();
    if (!rawSlice || NON_ADDRESS_COMPLAINT_ONLY_REGEX.test(norm.slice(bodyStart, bodyEnd))) {
      continue;
    }
    // Only redact as an address span if it has address structure or >=2 comma parts
    const bodyNorm = norm.slice(bodyStart, bodyEnd);
    const hasStruct =
      UNIT_WITH_NUMBER_REGEX.test(bodyNorm) ||
      LANDMARK_SPAN_REGEX.test(bodyNorm) ||
      ADDRESS_BODY_CUE_REGEX.test(bodyNorm) ||
      bodyNorm.includes(",");
    if (!hasStruct) {
      continue;
    }
    const leadingSpaces = rawText.slice(bodyStart, bodyEnd).search(/\S/);
    const trimmedStart = leadingSpaces === -1 ? bodyStart : bodyStart + leadingSpaces;
    const trimmedEnd =
      trimmedStart + rawText.slice(trimmedStart, bodyEnd).trimEnd().length;
    const pinSuffix = stripTrailingClausePincode(
      rawText.slice(trimmedStart, trimmedEnd),
      true
    );
    const token = pinSuffix.pincode ? "[ADDRESS], [PINCODE]" : "[ADDRESS]";
    replacements.push({
      start: trimmedStart,
      end: trimmedEnd,
      token,
      spanText: rawText.slice(trimmedStart, trimmedEnd),
      isAddressSpan: true,
    });
  }

  // 2. Scan un-introduced clauses containing house/street/landmark cues
  for (const sentSpan of findSentenceBreaks(norm)) {
    let segStart = sentSpan.start;
    let segEnd = sentSpan.end;
    const sentText = norm.slice(segStart, segEnd);
    const conjRel = sentText.search(TRAILING_NON_ADDRESS_CONJ_REGEX);
    if (conjRel !== -1) {
      segEnd = segStart + conjRel;
    }
    if (overLaps(segStart, segEnd, replacements)) {
      continue;
    }
    const segNorm = norm.slice(segStart, segEnd);
    if (NON_ADDRESS_COMPLAINT_ONLY_REGEX.test(segNorm)) {
      continue;
    }

    const hasUnit = UNIT_WITH_NUMBER_REGEX.test(segNorm);
    const hasLandmark = LANDMARK_SPAN_REGEX.test(segNorm);
    const hasAddrBody = ADDRESS_BODY_CUE_REGEX.test(segNorm);
    const hasSixPin = /(?<!\d)[1-9]\d{2}[\s-]?\d{3}(?!\d)/.test(segNorm);

    const isAddressClause =
      hasUnit ||
      (hasLandmark && (hasAddrBody || segNorm.includes(",") || hasSixPin)) ||
      (hasAddrBody && hasSixPin && segNorm.includes(","));

    if (!isAddressClause) {
      continue;
    }

    // Preserve non-address lead-in words like "Wrong address: " in courierRemark if present
    const colonIdx = segNorm.indexOf(":");
    if (colonIdx !== -1 && colonIdx < 28 && !/\d/.test(segNorm.slice(0, colonIdx))) {
      const afterColon = segStart + colonIdx + 1;
      const ws = rawText.slice(afterColon, segEnd).search(/\S/);
      if (ws !== -1) {
        segStart = afterColon + ws;
      }
    } else {
      const hinglishIntroMatch = segNorm.match(HINGLISH_MISSING_UNIT_INTRO_REGEX);
      if (hinglishIntroMatch && hinglishIntroMatch[0]) {
        const afterIntro = segStart + hinglishIntroMatch[0].length;
        if (afterIntro < segEnd) {
          segStart = afterIntro;
        }
      }
    }

    const leadingWs = rawText.slice(segStart, segEnd).search(/\S/);
    if (leadingWs === -1) {
      continue;
    }
    const trimmedStart = segStart + leadingWs;
    const trimmedEnd =
      trimmedStart + rawText.slice(trimmedStart, segEnd).trimEnd().length;
    if (overLaps(trimmedStart, trimmedEnd, replacements)) {
      continue;
    }
    const spanRaw = rawText.slice(trimmedStart, trimmedEnd);
    const pinSuffix = stripTrailingClausePincode(spanRaw, true);
    const token = pinSuffix.pincode ? "[ADDRESS], [PINCODE]" : "[ADDRESS]";
    replacements.push({
      start: trimmedStart,
      end: trimmedEnd,
      token,
      spanText: spanRaw,
      isAddressSpan: true,
    });
  }

  // 3. Redact any remaining standalone pincodes outside order/OTP/phone spans
  const pincodesMasked: string[] = [];
  const pinScanRegex = /(?<!\d)(?:\d[\s-]?){4,8}(?!\d)/g;
  let pinMatch: RegExpExecArray | null;
  while ((pinMatch = pinScanRegex.exec(norm)) !== null) {
    const start = pinMatch.index;
    const end = start + pinMatch[0].length;
    if (overLaps(start, end, phoneSpans) || overLaps(start, end, replacements)) {
      continue;
    }
    const compact = pinMatch[0].replace(/[\s-]+/g, "");
    const prefix = norm.slice(Math.max(0, start - 32), start);
    if (NON_PINCODE_LABEL_REGEX.test(prefix)) {
      continue;
    }
    const explicitPinLabel = PINCODE_LABEL_REGEX.test(prefix);
    const isValidIndianSixPin = /^[1-9]\d{5}$/.test(compact);
    if (explicitPinLabel && compact.length >= 4 && compact.length <= 7) {
      pincodesMasked.push(compact);
      replacements.push({
        start,
        end,
        token: "[PINCODE]",
        spanText: rawText.slice(start, end),
        isAddressSpan: false,
      });
    } else if (
      isValidIndianSixPin &&
      (ADDRESS_BODY_CUE_REGEX.test(norm) || /,\s*$/.test(prefix))
    ) {
      pincodesMasked.push(compact);
      replacements.push({
        start,
        end,
        token: "[PINCODE]",
        spanText: rawText.slice(start, end),
        isAddressSpan: false,
      });
    }
  }

  if (replacements.length === 0) {
    return {
      maskedText: rawText,
      addressDetected: false,
      extracted: {},
      pincodesMasked: [],
    };
  }

  replacements.sort((a, b) => a.start - b.start);

  let maskedText = "";
  let cursor = 0;
  let mergedFields: LocalAddressFields = {};
  let addressDetected = false;

  for (const rep of replacements) {
    if (rep.start < cursor) {
      continue;
    }
    maskedText += rawText.slice(cursor, rep.start) + rep.token;
    cursor = rep.end;

    if (rep.isAddressSpan) {
      addressDetected = true;
      const parsed = parseAddressSpanFields(rawText, rep.spanText);
      mergedFields = {
        line1: mergedFields.line1 ?? parsed.line1,
        landmark: mergedFields.landmark ?? parsed.landmark,
        city: mergedFields.city ?? parsed.city,
        pincode: mergedFields.pincode ?? parsed.pincode,
      };
    } else if (!mergedFields.pincode) {
      addressDetected = true;
      const compact = normalizeIndianDigits(rep.spanText).replace(/[\s-]+/g, "");
      const validSix = normalizePincode(compact);
      if (validSix && textContainsGroundedPincode(rawText, validSix)) {
        mergedFields.pincode = validSix;
      } else if (/^\d{4,7}$/.test(compact)) {
        mergedFields.pincode = compact;
      }
    }
  }
  maskedText += rawText.slice(cursor);

  // Normalize a leading Hinglish missing-unit intro (e.g. "Ghar ka number missing tha. ")
  // only when a real address span was detected after it, so the phrase does not mislead
  // third-party LLM extraction into emitting complaint words as line1.
  if (addressDetected && HINGLISH_MISSING_UNIT_INTRO_REGEX.test(maskedText)) {
    maskedText = maskedText.replace(HINGLISH_MISSING_UNIT_INTRO_REGEX, "Address update: ");
  }

  return {
    maskedText,
    addressDetected,
    extracted: mergedFields,
    pincodesMasked,
  };
}
