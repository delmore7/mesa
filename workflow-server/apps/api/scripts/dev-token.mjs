import { SignJWT } from "jose";

const demoUsers = {
  u1: "10000000-0000-7000-8000-000000000001",
  u2: "10000000-0000-7000-8000-000000000002",
  u3: "10000000-0000-7000-8000-000000000003",
  u4: "10000000-0000-7000-8000-000000000004",
  u5: "10000000-0000-7000-8000-000000000005",
};

const tenantId =
  process.env.DEMO_TENANT_ID ?? "11111111-1111-7111-8111-111111111111";
const alias = process.argv[2] ?? "u1";
const subject = demoUsers[alias] ?? alias;
const secret = new TextEncoder().encode(
  process.env.AUTH_DEV_SECRET ?? "dev-only-secret-change-me",
);

const token = await new SignJWT({ tid: tenantId })
  .setProtectedHeader({ alg: "HS256", typ: "JWT" })
  .setSubject(subject)
  .setIssuedAt()
  .setExpirationTime("12h")
  .sign(secret);

console.log(token);
