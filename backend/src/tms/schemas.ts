import { z } from "zod";

export const TmsCustomerSchema = z.object({
  name: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  preferred_language: z.string().nullable().optional(),
});

export const TmsAddressSchema = z.object({
  line1: z.string().optional(),
  landmark: z.string().optional(),
  city: z.string().optional(),
  pincode: z.string().optional(),
});

export const TmsItemSchema = z.object({
  sku: z.string(),
  name: z.string(),
  qty: z.number().int(),
});

export const TmsNdrItemSchema = z.object({
  ndr_id: z.string().min(1),
  awb: z.string().min(1),
  brand: z.string().nullable().optional(),
  reason_code: z.string().min(1),
  courier_remark: z.string().nullable().optional(),
  attempt_no: z.number().int(),
  attempted_at: z.string(),
  payment_mode: z.string().nullable().optional(),
  cod_amount: z.number().nullable().optional(),
  customer: TmsCustomerSchema.nullable().optional(),
  address: TmsAddressSchema.nullable().optional(),
  items: z.array(TmsItemSchema).optional(),
  // Paginated GET /v1/ndr?status=open omits `status`; ?awb= includes it.
  status: z.string().optional(),
  opted_out: z.boolean().optional(),
});

export const TmsNdrListResponseSchema = z.object({
  data: z.array(TmsNdrItemSchema),
  page: z.number().int(),
  per_page: z.number().int(),
  total: z.number().int(),
  next_page: z.number().int().nullable(),
});

export const TmsTimelineEntrySchema = z.object({
  at: z.string(),
  event: z.string(),
  detail: z.string(),
});

export const TmsShipmentResponseSchema = z.object({
  awb: z.string(),
  brand: z.string(),
  status: z.string(),
  payment_mode: z.string(),
  cod_amount: z.number(),
  address: TmsAddressSchema,
  next_attempt: z.union([z.record(z.string(), z.unknown()), z.string(), z.null()]),
  payment_link: z.string().nullable().optional(),
  opted_out: z.boolean(),
  timeline: z.array(TmsTimelineEntrySchema),
});

export const TmsPincodeResponseSchema = z.object({
  pincode: z.string(),
  valid: z.boolean(),
  serviceable: z.boolean(),
});

export const TmsErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export const ReattemptRequestSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  slot: z.enum(["morning", "afternoon", "evening"]),
  note: z.string(),
});

export const AddressUpdateRequestSchema = z.object({
  line1: z.string().trim().min(1),
  landmark: z.string().trim().min(1),
  city: z.string().trim().min(1),
  pincode: z.string().regex(/^\d{6}$/, "pincode must be 6 digits"),
});

export const PaymentModeRequestSchema = z.object({
  mode: z.literal("prepaid"),
});

export const RtoRequestSchema = z.object({
  reason: z.string().trim().min(1),
});

export const OptOutRequestSchema = z.object({}).strict();

export const TmsWriteBodyWrapperSchema = z.record(z.string(), z.unknown());

export type TmsNdrItem = z.infer<typeof TmsNdrItemSchema>;
export type TmsNdrListResponse = z.infer<typeof TmsNdrListResponseSchema>;
export type TmsShipmentResponse = z.infer<typeof TmsShipmentResponseSchema>;
export type TmsPincodeResponse = z.infer<typeof TmsPincodeResponseSchema>;
export type ReattemptRequest = z.infer<typeof ReattemptRequestSchema>;
export type AddressUpdateRequest = z.infer<typeof AddressUpdateRequestSchema>;
export type PaymentModeRequest = z.infer<typeof PaymentModeRequestSchema>;
export type RtoRequest = z.infer<typeof RtoRequestSchema>;
export type OptOutRequest = z.infer<typeof OptOutRequestSchema>;

export interface TmsPincodeResult extends TmsPincodeResponse {
  isDeliverable: boolean;
}

export interface TmsWriteResult {
  statusCode: number;
  rawBody: Record<string, unknown> | null;
  externalRef: Record<string, unknown> | null;
}
