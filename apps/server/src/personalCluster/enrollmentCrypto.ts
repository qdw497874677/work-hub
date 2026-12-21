// oxlint-disable effecttsgo/node-builtin-import -- Enrollment signing and certificate generation use Node cryptography and subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

type BundleKind = "invite" | "request" | "approval" | "environment-open";

const MAX_TOKEN = 24 * 1024;
const MAX_CERT = 8 * 1024;
const MAX_JSON_NODES = 2048;
const DOMAIN = "work-hub personal network enrollment bundle v1\0";
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

function lowSignature(signature: Buffer): boolean {
  return (
    signature.length === 64 &&
    BigInt(`0x${signature.subarray(32).toString("hex")}`) <= P256_ORDER / 2n
  );
}

function canonical(value: unknown): string {
  let nodes = 0;
  function encode(input: unknown, depth: number): string {
    if (++nodes > MAX_JSON_NODES || depth > 32) throw new Error("Bundle payload too complex");
    if (input === null || typeof input === "boolean" || typeof input === "string") {
      const result = JSON.stringify(input);
      if (Buffer.byteLength(result) > MAX_TOKEN) throw new Error("Bundle payload too large");
      return result;
    }
    if (typeof input === "number" && Number.isFinite(input)) return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map((item) => encode(item, depth + 1)).join(",")}]`;
    if (
      typeof input !== "object" ||
      input === null ||
      Object.getPrototypeOf(input) !== Object.prototype
    ) {
      throw new Error("Invalid bundle payload");
    }
    const entries = Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${encode(item, depth + 1)}`).join(",")}}`;
  }
  const result = encode(value, 0);
  if (Buffer.byteLength(result) > MAX_TOKEN) throw new Error("Bundle payload too large");
  return result;
}

function readCertificate(cert: string, checkTime = true): NodeCrypto.X509Certificate {
  if (typeof cert !== "string" || Buffer.byteLength(cert) > MAX_CERT)
    throw new Error("Invalid certificate");
  const parsed = new NodeCrypto.X509Certificate(cert);
  const key = parsed.publicKey;
  const validFrom = Date.parse(parsed.validFrom);
  const validTo = Date.parse(parsed.validTo);
  // oxlint-disable-next-line effecttsgo/global-date -- Synchronous X.509 validation runs outside the Effect runtime.
  const now = checkTime ? Date.now() : undefined;
  if (
    parsed.toString() !== cert ||
    parsed.ca ||
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
    parsed.subject !== parsed.issuer ||
    !parsed.verify(key) ||
    !Number.isFinite(validFrom) ||
    !Number.isFinite(validTo) ||
    validFrom > validTo ||
    (now !== undefined && (now < validFrom || now > validTo))
  )
    throw new Error("Invalid enrollment certificate");
  return parsed;
}

function decode(token: string): Buffer {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TOKEN ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new Error("Invalid enrollment bundle encoding");
  }
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token) throw new Error("Invalid enrollment bundle encoding");
  return bytes;
}

function signedBytes(kind: BundleKind, cert: string, payload: unknown): Buffer {
  return Buffer.from(DOMAIN + canonical({ v: 1, kind, cert, payload }), "utf8");
}

function assertKind(kind: string): asserts kind is BundleKind {
  if (kind !== "invite" && kind !== "request" && kind !== "approval" && kind !== "environment-open")
    throw new Error("Invalid bundle kind");
}

export async function generateEnrollmentIdentity(
  id: string,
): Promise<{ cert: string; key: string }> {
  if (typeof id !== "string" || id.length === 0 || Buffer.byteLength(id) > 1024)
    throw new Error("Invalid enrollment identity");
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "work-hub-enrollment-"));
  try {
    const keyPath = NodePath.join(dir, "key.pem");
    const certPath = NodePath.join(dir, "cert.pem");
    await NodeFSP.writeFile(keyPath, privateKey, { mode: 0o600, flag: "wx" });
    const cn = `work-hub-${NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 16)}-${NodeCrypto.randomBytes(8).toString("hex")}`;
    try {
      await execFile(
        "openssl",
        [
          "req",
          "-new",
          "-x509",
          "-key",
          keyPath,
          "-out",
          certPath,
          "-subj",
          `/CN=${cn}`,
          "-days",
          "365",
          "-sha256",
          "-addext",
          "basicConstraints=critical,CA:FALSE",
          "-addext",
          "keyUsage=critical,digitalSignature",
          "-addext",
          "extendedKeyUsage=serverAuth,clientAuth",
        ],
        { maxBuffer: 16 * 1024, timeout: 10_000, killSignal: "SIGKILL" },
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        throw new Error("OpenSSL is required to create an enrollment certificate", {
          cause: error,
        });
      }
      throw new Error("Failed to create an enrollment certificate", { cause: error });
    }
    const cert = await NodeFSP.readFile(certPath, "utf8");
    readCertificate(cert);
    return { cert, key: privateKey };
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

function pinForCertificate(cert: NodeCrypto.X509Certificate): string {
  const key = cert.publicKey.export({ type: "spki", format: "der" });
  return NodeCrypto.createHash("sha256").update(key).digest("base64url");
}

export function certificatePin(cert: string): string {
  return pinForCertificate(readCertificate(cert));
}

export function structuralCertificatePin(cert: string): string {
  return pinForCertificate(readCertificate(cert, false));
}

export function signBundle(kind: BundleKind, payload: object, cert: string, key: string): string {
  assertKind(kind);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    throw new Error("Invalid bundle payload");
  const publicKey = readCertificate(cert).publicKey;
  const bytes = signedBytes(kind, cert, payload);
  const signature = NodeCrypto.sign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" });
  if (signature.length === 64 && !lowSignature(signature)) {
    const s = BigInt(`0x${signature.subarray(32).toString("hex")}`);
    Buffer.from((P256_ORDER - s).toString(16).padStart(64, "0"), "hex").copy(signature, 32);
  }
  if (
    !lowSignature(signature) ||
    !NodeCrypto.verify("sha256", bytes, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)
  ) {
    throw new Error("Enrollment certificate and key do not match");
  }
  const token = Buffer.from(
    canonical({ v: 1, kind, cert, payload, sig: signature.toString("base64url") }),
  ).toString("base64url");
  if (token.length > MAX_TOKEN) throw new Error("Enrollment bundle too large");
  return token;
}

export function bundleDigest(token: string): string {
  decode(token);
  return NodeCrypto.createHash("sha256").update(token, "ascii").digest("base64url");
}

export function verifyBundle(
  kind: BundleKind,
  token: string,
): { payload: unknown; cert: string; pin: string; digest: string } {
  assertKind(kind);
  const bytes = decode(token);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const envelope: unknown = JSON.parse(text);
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope))
    throw new Error("Invalid enrollment bundle");
  const fields = Object.fromEntries(Object.entries(envelope));
  if (
    Object.keys(fields).length !== 5 ||
    fields.v !== 1 ||
    fields.kind !== kind ||
    typeof fields.cert !== "string" ||
    typeof fields.sig !== "string" ||
    typeof fields.payload !== "object" ||
    fields.payload === null ||
    Array.isArray(fields.payload) ||
    canonical(envelope) !== text
  ) {
    throw new Error("Invalid enrollment bundle");
  }
  const signature = decode(fields.sig);
  const cert = readCertificate(fields.cert);
  if (
    !lowSignature(signature) ||
    !NodeCrypto.verify(
      "sha256",
      signedBytes(kind, fields.cert, fields.payload),
      { key: cert.publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    )
  )
    throw new Error("Invalid enrollment bundle signature");
  return {
    payload: fields.payload,
    cert: fields.cert,
    pin: pinForCertificate(cert),
    digest: bundleDigest(token),
  };
}
