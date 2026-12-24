import type { ConversationState } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  assertLegalTransition,
  canAutomateConversation,
  isLegalTransition,
  isTerminalState,
  LEGAL_TRANSITIONS,
  TERMINAL_STATES,
} from "../src/domain/stateMachine.js";
import { ConflictError } from "../src/utils/errors.js";

const ALL_STATES = Object.keys(LEGAL_TRANSITIONS) as ConversationState[];

describe("Conversation state machine", () => {
  it("allows every declared legal transition and rejects every undeclared transition", () => {
    for (const from of ALL_STATES) {
      const allowed = new Set(LEGAL_TRANSITIONS[from]);
      for (const to of ALL_STATES) {
        if (allowed.has(to)) {
          expect(isLegalTransition(from, to)).toBe(true);
          expect(() => assertLegalTransition(from, to)).not.toThrow();
        } else {
          expect(isLegalTransition(from, to)).toBe(false);
          expect(() => assertLegalTransition(from, to)).toThrow(ConflictError);
        }
      }
    }
  });

  it("blocks all automated transitions and replies out of terminal states", () => {
    expect(TERMINAL_STATES).toEqual([
      "RESOLVED",
      "OPTED_OUT",
      "CLOSED_POLITELY",
      "HUMAN_TAKEOVER",
      "HANDED_TO_OPS",
    ]);

    for (const term of TERMINAL_STATES) {
      expect(isTerminalState(term)).toBe(true);
      expect(canAutomateConversation(term)).toBe(false);
      expect(LEGAL_TRANSITIONS[term]).toEqual([]);
      for (const target of ALL_STATES) {
        expect(isLegalTransition(term, target)).toBe(false);
      }
    }
  });

  it("permits automation only in non-terminal states", () => {
    const nonTerminal = ALL_STATES.filter((s) => !TERMINAL_STATES.includes(s));
    for (const state of nonTerminal) {
      expect(isTerminalState(state)).toBe(false);
      expect(canAutomateConversation(state)).toBe(true);
    }
  });
});
