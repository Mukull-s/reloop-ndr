import type { ConversationState } from "@prisma/client";
import { ConflictError } from "../utils/errors.js";

export const TERMINAL_STATES: readonly ConversationState[] = [
  "RESOLVED",
  "OPTED_OUT",
  "CLOSED_POLITELY",
  "HUMAN_TAKEOVER",
  "HANDED_TO_OPS",
] as const;

export const AUTOMATION_BLOCKED_STATES: readonly ConversationState[] = [
  ...TERMINAL_STATES,
] as const;

const TERMINAL_SET = new Set<ConversationState>(TERMINAL_STATES);

export const LEGAL_TRANSITIONS: Record<ConversationState, readonly ConversationState[]> = {
  NDR_RECEIVED: ["CONTACTED", "OPTED_OUT", "HUMAN_TAKEOVER", "HANDED_TO_OPS"],
  CONTACTED: [
    "WAITING_CUSTOMER",
    "REMINDER_SENT",
    "COLLECTING_DETAILS",
    "AWAITING_CONFIRMATION",
    "OPTED_OUT",
    "CLOSED_POLITELY",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  WAITING_CUSTOMER: [
    "REMINDER_SENT",
    "COLLECTING_DETAILS",
    "AWAITING_CONFIRMATION",
    "OPTED_OUT",
    "CLOSED_POLITELY",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  REMINDER_SENT: [
    "WAITING_CUSTOMER",
    "COLLECTING_DETAILS",
    "AWAITING_CONFIRMATION",
    "OPTED_OUT",
    "CLOSED_POLITELY",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  COLLECTING_DETAILS: [
    "COLLECTING_DETAILS",
    "AWAITING_CONFIRMATION",
    "OPTED_OUT",
    "CLOSED_POLITELY",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  AWAITING_CONFIRMATION: [
    "WRITEBACK_PENDING",
    "COLLECTING_DETAILS",
    "AWAITING_CONFIRMATION",
    "OPTED_OUT",
    "CLOSED_POLITELY",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  WRITEBACK_PENDING: [
    "RESOLVED",
    "OPTED_OUT",
    "COLLECTING_DETAILS",
    "HUMAN_TAKEOVER",
    "HANDED_TO_OPS",
  ],
  RESOLVED: [],
  OPTED_OUT: [],
  CLOSED_POLITELY: [],
  HUMAN_TAKEOVER: [],
  HANDED_TO_OPS: [],
};

export function isTerminalState(state: ConversationState): boolean {
  return TERMINAL_SET.has(state);
}

export function canAutomateConversation(state: ConversationState): boolean {
  return !TERMINAL_SET.has(state);
}

export function isLegalTransition(
  from: ConversationState,
  to: ConversationState
): boolean {
  const allowed = LEGAL_TRANSITIONS[from];
  return allowed.includes(to);
}

export function assertLegalTransition(
  from: ConversationState,
  to: ConversationState
): void {
  if (!isLegalTransition(from, to)) {
    throw new ConflictError(
      `Illegal conversation state transition from ${from} to ${to}`
    );
  }
}
