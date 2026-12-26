import { z } from "zod";

export const SupportedLanguageSchema = z.enum(["en", "hi", "hinglish", "ta"]);
export type SupportedLanguage = z.infer<typeof SupportedLanguageSchema>;

export const ReattemptSlotSchema = z.enum(["morning", "afternoon", "evening"]);
export type ReattemptSlot = z.infer<typeof ReattemptSlotSchema>;

export const IntentCategorySchema = z.enum([
  "reattempt",
  "address_update",
  "prepaid",
  "rto",
  "opt_out",
  "no_reply",
  "close_politely",
  "no_promise",
  "clarification",
  "redirect",
]);
export type IntentCategory = z.infer<typeof IntentCategorySchema>;

export const ExtractedReattemptSchema = z.object({
  intent: z.literal("reattempt"),
  language: SupportedLanguageSchema,
  date: z.string().trim().optional(),
  dayOffset: z.number().int().optional(),
  slot: ReattemptSlotSchema.optional(),
  note: z.string().trim().max(240).optional(),
});

export const ExtractedAddressUpdateSchema = z.object({
  intent: z.literal("address_update"),
  language: SupportedLanguageSchema,
  line1: z.string().trim().optional(),
  landmark: z.string().trim().optional(),
  city: z.string().trim().optional(),
  pincode: z.string().trim().optional(),
});

export const ExtractedPrepaidSchema = z.object({
  intent: z.literal("prepaid"),
  language: SupportedLanguageSchema,
});

export const ExtractedRtoSchema = z.object({
  intent: z.literal("rto"),
  language: SupportedLanguageSchema,
  reason: z.string().trim().max(240).optional(),
});

export const ExtractedOptOutSchema = z.object({
  intent: z.literal("opt_out"),
  language: SupportedLanguageSchema,
});

export const ExtractedNoReplySchema = z.object({
  intent: z.literal("no_reply"),
  language: SupportedLanguageSchema,
});

export const ExtractedClosePolitelySchema = z.object({
  intent: z.literal("close_politely"),
  language: SupportedLanguageSchema,
});

export const ExtractedNoPromiseSchema = z.object({
  intent: z.literal("no_promise"),
  language: SupportedLanguageSchema,
});

export const ExtractedClarificationSchema = z.object({
  intent: z.literal("clarification"),
  language: SupportedLanguageSchema,
  reason: z.string().trim().optional(),
});

export const ExtractedRedirectSchema = z.object({
  intent: z.literal("redirect"),
  language: SupportedLanguageSchema,
});

export const ExtractedIntentSchema = z.discriminatedUnion("intent", [
  ExtractedReattemptSchema,
  ExtractedAddressUpdateSchema,
  ExtractedPrepaidSchema,
  ExtractedRtoSchema,
  ExtractedOptOutSchema,
  ExtractedNoReplySchema,
  ExtractedClosePolitelySchema,
  ExtractedNoPromiseSchema,
  ExtractedClarificationSchema,
  ExtractedRedirectSchema,
]);
export type ExtractedIntent = z.infer<typeof ExtractedIntentSchema>;

export const PendingReattemptActionSchema = z.object({
  action: z.literal("reattempt"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slot: ReattemptSlotSchema,
  note: z.string(),
});

export const PendingAddressUpdateActionSchema = z.object({
  action: z.literal("address_update"),
  line1: z.string().min(1),
  landmark: z.string().min(1),
  city: z.string().min(1),
  pincode: z.string().regex(/^\d{6}$/),
});

export const PendingPrepaidActionSchema = z.object({
  action: z.literal("prepaid"),
  mode: z.literal("prepaid"),
});

export const PendingRtoActionSchema = z.object({
  action: z.literal("rto"),
  reason: z.string().min(1),
});

export const PendingAddressDraftSchema = z.object({
  action: z.literal("address_update_draft"),
  line1: z.string().min(1).optional(),
  landmark: z.string().min(1).optional(),
  city: z.string().min(1).optional(),
  pincode: z.string().regex(/^\d{6}$/).optional(),
});
export type PendingAddressDraft = z.infer<typeof PendingAddressDraftSchema>;

export const PendingActionSchema = z.discriminatedUnion("action", [
  PendingReattemptActionSchema,
  PendingAddressUpdateActionSchema,
  PendingPrepaidActionSchema,
  PendingRtoActionSchema,
]);
export type PendingAction = z.infer<typeof PendingActionSchema>;
