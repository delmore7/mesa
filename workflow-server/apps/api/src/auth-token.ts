import { jwtVerify, type JWTVerifyGetKey, type JWTPayload } from "jose";

export interface AuthTokenOptions {
  algorithms: string[];
  issuer?: string;
  audience?: string;
}

export async function verifyAuthToken(
  token: string,
  key: Uint8Array | JWTVerifyGetKey,
  options: AuthTokenOptions,
): Promise<JWTPayload> {
  const verifyOptions: Parameters<typeof jwtVerify>[2] = {
    algorithms: options.algorithms,
  };
  if (options.issuer) verifyOptions.issuer = options.issuer;
  if (options.audience) verifyOptions.audience = options.audience;
  const verified = await jwtVerify(token, key, verifyOptions);
  return verified.payload;
}

export function readClaim(payload: JWTPayload, path: string): unknown {
  if (!path) return undefined;
  let current: unknown = payload;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function readStringClaim(payload: JWTPayload, path: string): string | undefined {
  const value = readClaim(payload, path);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readStringArrayClaim(payload: JWTPayload, path: string): string[] {
  const value = readClaim(payload, path);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) items.push(item.trim());
      else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        const code = record.code ?? record.value ?? record.name;
        if (typeof code === "string" && code.trim()) items.push(code.trim());
      }
    }
    return [...new Set(items)].slice(0, 50);
  }
  if (typeof value === "string") {
    return [...new Set(value.split(/[\s,]+/).filter(Boolean))].slice(0, 50);
  }
  return [];
}
