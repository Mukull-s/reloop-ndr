import { PrismaClient } from "@prisma/client";

export interface DatabaseClient {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $queryRawUnsafe(query: string): Promise<unknown>;
}

export interface DatabaseReadinessResult {
  ready: boolean;
  error?: Error;
}

let prismaInstance: PrismaClient | null = null;

export function getPrismaClient(): PrismaClient {
  if (!prismaInstance) {
    prismaInstance = new PrismaClient();
  }
  return prismaInstance;
}

export async function connectPrisma(client: DatabaseClient = getPrismaClient()): Promise<void> {
  await client.$connect();
}

export async function disconnectPrisma(client?: DatabaseClient): Promise<void> {
  if (client) {
    await client.$disconnect();
    return;
  }
  if (prismaInstance) {
    await prismaInstance.$disconnect();
    prismaInstance = null;
  }
}

export async function checkDatabaseReadiness(
  client: DatabaseClient = getPrismaClient(),
  timeoutMs = 3000
): Promise<DatabaseReadinessResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Database readiness check timed out"));
      }, timeoutMs);
    });

    await Promise.race([client.$queryRawUnsafe("SELECT 1"), timeoutPromise]);
    return { ready: true };
  } catch (err) {
    return {
      ready: false,
      error: err instanceof Error ? err : new Error("Unknown database error"),
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
