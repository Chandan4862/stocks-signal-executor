import { createHmac } from "crypto";

export interface GeneratedTotp {
  code: string;
  secondsRemaining: number;
  timeStep: number;
}

/** Generate a 6-digit TOTP code along with its 30s window metadata. */
export function generateTotpWithMeta(secret: string, nowMs = Date.now()): GeneratedTotp {
  const keyBytes = base32Decode(secret);

  const epoch = Math.floor(nowMs / 1000);
  const timeStep = Math.floor(epoch / 30);
  const secondsRemaining = 30 - (epoch % 30);

  const timeBuffer = Buffer.alloc(8);
  timeBuffer.writeUInt32BE(Math.floor(timeStep / 0x100000000), 0);
  timeBuffer.writeUInt32BE(timeStep & 0xffffffff, 4);

  const hmac = createHmac("sha1", keyBytes);
  hmac.update(timeBuffer);
  const hash = hmac.digest();

  const offset = hash[hash.length - 1] & 0x0f;
  const code =
    ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);

  return {
    code: String(code % 1_000_000).padStart(6, "0"),
    secondsRemaining,
    timeStep,
  };
}

/** Generate a 6-digit TOTP code from a base32 secret. */
export function generateTotpCode(secret: string): string {
  return generateTotpWithMeta(secret).code;
}

function base32Decode(encoded: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = encoded.replace(/[=\s]/g, "").toUpperCase();
  let bits = "";
  for (const char of cleaned) {
    const val = alphabet.indexOf(char);
    if (val === -1) throw new Error(`Invalid base32 character: ${char}`);
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.substring(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}
