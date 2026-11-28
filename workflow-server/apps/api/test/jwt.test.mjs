import assert from "node:assert/strict";
import { test } from "node:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { readStringArrayClaim, readStringClaim, verifyAuthToken } from "../dist/auth-token.js";

const issuer = "https://id.example.com";
const audience = "workflow-server";

test("verifies an RS256 token from a JWKS", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const jwks = createLocalJWKSet({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
  const token = await new SignJWT({ tid: "tenant-1" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setSubject("user-1")
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

  const payload = await verifyAuthToken(token, jwks, {
    algorithms: ["RS256"],
    issuer,
    audience,
  });
  assert.equal(payload.sub, "user-1");
  assert.equal(payload.tid, "tenant-1");
});

test("rejects issuer and signature mismatches", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const jwks = createLocalJWKSet({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
  const token = await new SignJWT({ tid: "tenant-1" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setSubject("user-1")
    .setIssuer("https://evil.example.com")
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

  await assert.rejects(() =>
    verifyAuthToken(token, jwks, { algorithms: ["RS256"], issuer, audience }),
  );

  const wrongSignature = await new SignJWT({ tid: "tenant-1" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setSubject("user-1")
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(other.privateKey);
  await assert.rejects(() =>
    verifyAuthToken(wrongSignature, jwks, { algorithms: ["RS256"], issuer, audience }),
  );
});

test("keeps HS256 dev verification", async () => {
  const secret = new TextEncoder().encode("dev-only-secret-change-me");
  const token = await new SignJWT({ tid: "tenant-1" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);
  const payload = await verifyAuthToken(token, secret, { algorithms: ["HS256"] });
  assert.equal(payload.sub, "user-1");
});


test("reads configurable tenant and role claims", () => {
  const payload = {
    sub: "u1",
    tenant: { id: "tenant-1" },
    realm_access: { roles: ["manager", { name: "finance" }, "manager"] },
  };
  assert.equal(readStringClaim(payload, "tenant.id"), "tenant-1");
  assert.deepEqual(readStringArrayClaim(payload, "realm_access.roles"), ["manager", "finance"]);
  assert.deepEqual(readStringArrayClaim({ roles: "a,b c" }, "roles"), ["a", "b", "c"]);
  assert.equal(readStringClaim(payload, "missing"), undefined);
});
