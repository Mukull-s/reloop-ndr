import { z } from "zod";
import { ReattemptSlotSchema } from "../domain/intents.js";

export const LlmLanguageSchema = z.enum(["en", "hi", "hinglish", "ta", "unknown"]);

export const LlmRawExtractionSchema = z.object({
  language: LlmLanguageSchema,
  confidence: z.number().min(0).max(1),
  intent: z.string().trim().min(1),
  date: z.string().trim().nullable().optional(),
  dayOffset: z.number().int().nullable().optional(),
  slot: ReattemptSlotSchema.nullable().optional(),
  line1: z.string().trim().nullable().optional(),
  landmark: z.string().trim().nullable().optional(),
  city: z.string().trim().nullable().optional(),
  pincode: z.string().trim().nullable().optional(),
  confirmation: z.enum(["confirmed", "rejected", "none"]).nullable().optional(),
  rtoReason: z.string().trim().nullable().optional(),
  needsClarification: z.boolean(),
  clarificationReason: z.string().trim().nullable().optional(),
});

export type LlmRawExtraction = z.infer<typeof LlmRawExtractionSchema>;

export const LlmReplyGenerationSchema = z.object({
  reply: z.string().trim().min(1).max(800),
});

export function parseJsonFromLlm(rawContent: string): unknown | null {
  const trimmed = rawContent.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenceMatch?.[1] ? fenceMatch[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return null;
  }
}
