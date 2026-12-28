import type Redis from "ioredis";
import type { CredentialVault } from "../auth/credentialVault";
import type { UserRow } from "../user/userRepository";
import { BrokerRegistry } from "./brokerRegistry";

const TOKEN_TTL = 86400;

function ttlSeconds(expiresAt?: Date): number {
  if (!expiresAt) return TOKEN_TTL;
  const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  return seconds > 60 ? seconds : TOKEN_TTL;
}

export async function mintAndStoreSessionToken(
  user: UserRow,
  vault: CredentialVault,
  redis: Redis,
): Promise<boolean> {
  const session = BrokerRegistry.sessionFor(user, vault);
  const result = await session.ensureSession(user);
  if (result.status !== "ready") return false;
  await redis.set(`token:${user.id}`, result.token, "EX", ttlSeconds(result.expiresAt));
  return true;
}
