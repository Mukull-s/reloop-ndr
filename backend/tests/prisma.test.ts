import { describe, expect, it, vi } from "vitest";
import {
  checkDatabaseReadiness,
  connectPrisma,
  disconnectPrisma,
  type DatabaseClient,
} from "../src/repositories/prisma.js";

describe("Prisma connection and readiness helpers", () => {
  it("connects and disconnects cleanly", async () => {
    const mockClient: DatabaseClient = {
      $connect: vi.fn(async () => undefined),
      $disconnect: vi.fn(async () => undefined),
      $queryRawUnsafe: vi.fn(async () => [{ "?column?": 1 }]),
    };

    await connectPrisma(mockClient);
    await disconnectPrisma(mockClient);

    expect(mockClient.$connect).toHaveBeenCalledTimes(1);
    expect(mockClient.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("reports ready=true when SELECT 1 succeeds", async () => {
    const mockClient: DatabaseClient = {
      $connect: vi.fn(async () => undefined),
      $disconnect: vi.fn(async () => undefined),
      $queryRawUnsafe: vi.fn(async () => [{ "?column?": 1 }]),
    };

    const result = await checkDatabaseReadiness(mockClient, 500);
    expect(result).toEqual({ ready: true });
    expect(mockClient.$queryRawUnsafe).toHaveBeenCalledWith("SELECT 1");
  });

  it("reports ready=false on database query error or timeout", async () => {
    const failingClient: DatabaseClient = {
      $connect: vi.fn(async () => undefined),
      $disconnect: vi.fn(async () => undefined),
      $queryRawUnsafe: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    };

    const errResult = await checkDatabaseReadiness(failingClient, 500);
    expect(errResult.ready).toBe(false);
    expect(errResult.error?.message).toBe("ECONNREFUSED");

    const hangingClient: DatabaseClient = {
      $connect: vi.fn(async () => undefined),
      $disconnect: vi.fn(async () => undefined),
      $queryRawUnsafe: vi.fn(
        () => new Promise(() => {
          // Never resolves to simulate DB hang
        })
      ),
    };

    const timeoutResult = await checkDatabaseReadiness(hangingClient, 25);
    expect(timeoutResult.ready).toBe(false);
    expect(timeoutResult.error?.message).toBe("Database readiness check timed out");
  });
});
