import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsConsole } from "./components/OpsConsole";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sampleMetrics = {
  totalNdrShipments: 4,
  contactedConversations: 4,
  contactedShipments: 4,
  resolvedConversations: 1,
  confirmedRescuedShipments: 1,
  rescueRatePct: 25,
  avgResolutionMinutes: 2.5,
  medianResolutionMinutes: 2.5,
  avgTimeFromNdrIngestionMinutes: 3.0,
  medianTimeFromNdrIngestionMinutes: 3.0,
  rtoConfirmedShipments: 0,
  rtoRatePct: 0,
  reattemptScheduledShipments: 1,
  deliveredAfterReattemptShipments: 0,
  reattemptSuccessPct: null,
  pendingCases: 1,
  escalatedCases: 1,
  aiCost: {
    isEstimated: true,
    totalTokensIn: 500,
    totalTokensOut: 150,
    pricedMessageCount: 2,
    unpricedMessageCount: 0,
    totalEstimatedCostInr: 0.05,
    avgEstimatedCostPerConversationInr: 0.03,
    estimatedCostPerRescuedShipmentInr: 0.05,
    note: "Estimated from token usage",
  },
  savings: {
    rtoCostAssumedRangeInr: [150, 200] as [number, number],
    grossAvoidedRtoLowInr: 150,
    grossAvoidedRtoHighInr: 200,
    netSavingsLowInr: 149.95,
    netSavingsHighInr: 199.95,
    note: "Challenge assumed range",
  },
  breakdown: {
    humanTakeover: 0,
    handedToOps: 1,
    optedOut: 1,
    closedPolitely: 0,
    awaitingConfirmation: 1,
    writebacksConfirmed: 2,
    writebacksUnknown: 1,
    writebacksFailed: 0,
    writebacksPending: 0,
  },
  definitions: {
    contacted: "State != NDR_RECEIVED",
    rescued: "Confirmed recovery writeback only",
    rescueRate: "confirmedRescued / contacted * 100",
    resolutionTime: "startedAt -> resolvedAt",
    timeFromNdrIngestion: "shipment.createdAt -> resolvedAt",
    rtoRate: "rtoConfirmed / totalNdrShipments * 100",
    reattemptSuccess: "delivered / completed reattempts * 100",
    aiCost: "Estimated INR from verified model pricing",
    savings: "rescued * INR 150-200 minus estimated AI cost",
    pending: "Active non-terminal states",
    escalated: "HUMAN_TAKEOVER or HANDED_TO_OPS",
  },
};

describe("OpsConsole", () => {
  beforeEach(() => {
    localStorage.setItem("reloop.guide.v1.ops", "done");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("renders DB-derived KPIs, filters queue, distinguishes unknown writebacks, and sends takeover without client operatorId", async () => {
    const requestedUrls: string[] = [];
    const takeoverBodies: unknown[] = [];
    let takenOver = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/ops/auth/me") {
        return jsonResponse({ authenticated: true, operatorId: "ops-lead" });
      }
      if (url === "/api/ops/metrics") {
        return jsonResponse({
          ...sampleMetrics,
          escalatedCases: takenOver ? 2 : 1,
        });
      }
      if (url.startsWith("/api/ops/shipments")) {
        return jsonResponse({
          items: [
            {
              id: "s1",
              awb: "DLVED_OPS_1",
              ndrId: "NDR1",
              brand: "Snitch",
              reasonCode: "CUSTOMER_NOT_REACHABLE",
              courierRemark: null,
              attemptNo: 1,
              attemptedAt: "2026-12-25T10:00:00.000Z",
              paymentMode: "COD",
              codAmount: 499,
              tmsStatus: "NDR",
              city: "Bengaluru",
              pincode: "560038",
              preferredLanguage: "en",
              optedOut: false,
              latestConversation: {
                id: "conv-1",
                state: takenOver ? "HUMAN_TAKEOVER" : "AWAITING_CONFIRMATION",
                language: "en",
                startedAt: "2026-12-25T10:00:00.000Z",
                resolvedAt: null,
                humanTakeoverAt: takenOver ? "2026-12-25T10:10:00.000Z" : null,
                takenOverBy: takenOver ? "ops-lead" : null,
              },
              latestWriteback: {
                id: "wb-1",
                operationType: "reattempt",
                status: "unknown",
                attemptCount: 1,
                lastErrorCode: "TIMEOUT",
              },
              resolutionStatus: takenOver ? "escalated" : "writeback_unknown",
              lastActivityAt: "2026-12-25T10:05:00.000Z",
            },
          ],
          pagination: { page: 1, perPage: 15, total: 1, totalPages: 1 },
        });
      }
      if (url === "/api/ops/conversations/conv-1" && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          conversation: {
            id: "conv-1",
            shipmentId: "s1",
            ndrId: "NDR1",
            attemptNo: 1,
            state: takenOver ? "HUMAN_TAKEOVER" : "AWAITING_CONFIRMATION",
            language: "en",
            pendingAction: { action: "reattempt", date: "2026-12-26", slot: "morning" },
            reminderSentAt: null,
            humanTakeoverAt: takenOver ? "2026-12-25T10:10:00.000Z" : null,
            takenOverBy: takenOver ? "ops-lead" : null,
            startedAt: "2026-12-25T10:00:00.000Z",
            resolvedAt: null,
            updatedAt: "2026-12-25T10:05:00.000Z",
            version: takenOver ? 3 : 2,
          },
          shipment: {
            id: "s1",
            awb: "DLVED_OPS_1",
            ndrId: "NDR1",
            brand: "Snitch",
            reasonCode: "CUSTOMER_NOT_REACHABLE",
            courierRemark: null,
            attemptNo: 1,
            attemptedAt: "2026-12-25T10:00:00.000Z",
            paymentMode: "COD",
            codAmount: 499,
            tmsStatus: "NDR",
            city: "Bengaluru",
            pincode: "560038",
            preferredLanguage: "en",
            optedOut: false,
          },
          messages: [
            {
              id: "m1",
              seq: 1,
              direction: "outbound",
              senderType: "bot",
              text: "Hi! Please confirm your slot.",
              language: "en",
              llmTokensIn: 100,
              llmTokensOut: 20,
              createdAt: "2026-12-25T10:00:00.000Z",
            },
          ],
          outcomes: [],
          writebacks: [
            {
              id: "wb-1",
              outcomeId: "o1",
              operationType: "reattempt",
              status: "unknown",
              attemptCount: 1,
              lastErrorCode: "TIMEOUT",
              externalRef: null,
              createdAt: "2026-12-25T10:02:00.000Z",
              updatedAt: "2026-12-25T10:02:00.000Z",
            },
          ],
          events: [],
        });
      }
      if (url === "/api/ops/conversations/conv-1/takeover" && init?.method === "POST") {
        takenOver = true;
        takeoverBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({
          conversation: {
            id: "conv-1",
            shipmentId: "s1",
            state: "HUMAN_TAKEOVER",
            humanTakeoverAt: "2026-12-25T10:10:00.000Z",
            takenOverBy: "ops-lead",
            resolvedAt: "2026-12-25T10:10:00.000Z",
            version: 3,
            updatedAt: "2026-12-25T10:10:00.000Z",
          },
        });
      }
      return jsonResponse({}, 404);
    });

    const user = userEvent.setup();
    render(<OpsConsole onSwitchToCustomer={vi.fn()} />);

    expect(await screen.findByText("25%")).toBeInTheDocument();
    expect(screen.getByText("1 rescued / 4 contacted")).toBeInTheDocument();
    expect(await screen.findByText("DLVED_OPS_1")).toBeInTheDocument();

    // Open metric definitions panel on Overview
    await user.click(screen.getByRole("button", { name: /Metric definitions/i }));
    expect(screen.getByText("Confirmed recovery writeback only")).toBeInTheDocument();

    // Switch to clean Shipments tab and filter queue
    await user.click(screen.getByRole("button", { name: /Shipments/i }));
    await user.selectOptions(screen.getByLabelText("Filter by status"), "escalated");
    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes("status=escalated"))).toBe(true);
    });

    // Open detail drawer and execute takeover
    await user.click(screen.getByText("DLVED_OPS_1"));
    expect(await screen.findByText(/Unknown — needs review/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Take over$/i }));
    await user.click(screen.getByRole("button", { name: /Confirm takeover/i }));

    expect(
      await screen.findByText(/Takeover active — automation stopped/i)
    ).toBeInTheDocument();
    expect(takeoverBodies[0]).toEqual({});
    expect(takeoverBodies[0]).not.toHaveProperty("operatorId");
    expect(takeoverBodies[0]).not.toHaveProperty("tenantId");
  });

  it("shows one-time guide overlay on first visit and lets the user skip it permanently", async () => {
    localStorage.clear();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ops/auth/me") {
        return jsonResponse({ authenticated: true, operatorId: "ops-lead" });
      }
      if (url === "/api/ops/metrics") return jsonResponse(sampleMetrics);
      return jsonResponse({ items: [], pagination: { page: 1, perPage: 15, total: 0, totalPages: 1 } });
    });

    const user = userEvent.setup();
    render(<OpsConsole onSwitchToCustomer={vi.fn()} />);

    expect(
      await screen.findByText("Welcome to Reloop Dispatch")
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Next/i }));
    expect(screen.getByText("Read the Overview in 3 seconds")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Skip guide/i }));
    expect(
      screen.queryByText("Read the Overview in 3 seconds")
    ).not.toBeInTheDocument();
    expect(localStorage.getItem("reloop.guide.v1.ops")).toBe("done");
  });

  it("renders error state cleanly with Retry buttons, foldable sidebar, and navigable logo", async () => {
    const onSwitchToCustomer = vi.fn();
    let shouldFail = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ops/auth/me") {
        return jsonResponse({ authenticated: true, operatorId: "ops-lead" });
      }
      if (shouldFail) {
        return jsonResponse({ error: { code: "SERVER_ERROR", message: "Ops metrics unavailable." } }, 500);
      }
      if (url === "/api/ops/metrics") return jsonResponse(sampleMetrics);
      return jsonResponse({ items: [], pagination: { page: 1, perPage: 15, total: 0, totalPages: 1 } });
    });

    const user = userEvent.setup();
    const { container } = render(<OpsConsole onSwitchToCustomer={onSwitchToCustomer} />);
    expect((await screen.findAllByText("Ops metrics unavailable.")).length).toBeGreaterThanOrEqual(1);

    // Retry recovers cleanly
    shouldFail = false;
    const retries = screen.getAllByRole("button", { name: /^Retry$/i });
    await user.click(retries[0]!);
    expect(await screen.findByText("25%")).toBeInTheDocument();

    // Fold and unfold left navigation rail
    const layout = container.querySelector(".ops-layout");
    expect(layout?.getAttribute("data-rail-open")).toBe("true");
    await user.click(screen.getByRole("button", { name: /Hide navigation sidebar/i }));
    expect(layout?.getAttribute("data-rail-open")).toBe("false");
    await user.click(screen.getByRole("button", { name: /Open navigation sidebar/i }));
    expect(layout?.getAttribute("data-rail-open")).toBe("true");

    // Logo button navigates back to customer chat
    await user.click(screen.getByRole("button", { name: /Reloop/i }));
    expect(onSwitchToCustomer).toHaveBeenCalledTimes(1);
  });

  it("shows operator sign-in screen when unauthenticated and signs in with passcode", async () => {
    let loggedIn = false;
    const loginBodies: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ops/auth/me") {
        return jsonResponse(
          loggedIn ? { authenticated: true, operatorId: "ops-lead" } : { authenticated: false }
        );
      }
      if (url === "/api/ops/auth/login" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { passcode?: string };
        loginBodies.push(body);
        if (body.passcode !== "correct-pass") {
          return jsonResponse(
            { error: { code: "INVALID_CREDENTIALS", message: "Invalid operator passcode" } },
            401
          );
        }
        loggedIn = true;
        return jsonResponse({ authenticated: true, operatorId: "ops-lead" });
      }
      if (url === "/api/ops/metrics") return jsonResponse(sampleMetrics);
      return jsonResponse({ items: [], pagination: { page: 1, perPage: 15, total: 0, totalPages: 1 } });
    });

    const user = userEvent.setup();
    render(<OpsConsole onSwitchToCustomer={vi.fn()} />);

    expect(await screen.findByText("Operator authentication")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Operator passcode"), "wrong");
    await user.click(screen.getByRole("button", { name: /Sign in to Ops Desk/i }));
    expect(await screen.findByText("Invalid operator passcode")).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Operator passcode"));
    await user.type(screen.getByLabelText("Operator passcode"), "correct-pass");
    await user.click(screen.getByRole("button", { name: /Sign in to Ops Desk/i }));
    expect(await screen.findByText("25%")).toBeInTheDocument();
    expect(loginBodies).toEqual([{ passcode: "wrong" }, { passcode: "correct-pass" }]);
  });
});
