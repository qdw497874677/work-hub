import type { AgentMcpServer, McpServerConfig, McpServerVariable } from "@t3tools/contracts";

const MAX_JSON_LENGTH = 256 * 1024;
const MAX_SERVERS = 100;
const MAX_ITEMS = 128;
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}(?![\s\S])/;
const VARIABLE_NAME = /^[^\s=:]+(?![\s\S])/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function variables(
  input: unknown,
  valuesToEnter: string[],
  header: boolean,
): McpServerVariable[] | null {
  if (input === undefined) return [];
  if (!isRecord(input)) return null;
  const entries = Object.entries(input);
  if (entries.length > MAX_ITEMS) return null;
  const seen = new Set<string>();
  const result: McpServerVariable[] = [];
  for (const [name, value] of entries) {
    const key = header ? name.toLowerCase() : name;
    if (!VARIABLE_NAME.test(name) || typeof value !== "string" || seen.has(key)) return null;
    seen.add(key);
    if (REFERENCE.test(value)) {
      result.push({ name, value, sensitive: false });
    } else {
      valuesToEnter.push(header ? `${name} header` : name);
      result.push({ name, value: "", sensitive: true });
    }
  }
  return result;
}

function parseServer(name: string, input: unknown): AgentMcpServer | null {
  if (!name.trim() || !isRecord(input)) return null;
  const valuesToEnter: string[] = [];
  const hasCommand = Object.hasOwn(input, "command");
  const hasUrl = Object.hasOwn(input, "url");
  if (hasCommand === hasUrl) return null;

  if (hasCommand) {
    if (
      typeof input.command !== "string" ||
      !input.command.trim() ||
      /<redacted>/i.test(input.command) ||
      (input.type !== undefined && input.type !== "stdio") ||
      (input.args !== undefined &&
        (!Array.isArray(input.args) ||
          input.args.length > MAX_ITEMS ||
          !input.args.every(
            (arg: unknown) => typeof arg === "string" && !/<redacted>/i.test(arg),
          ))) ||
      input.headers !== undefined
    )
      return null;
    const env = variables(input.env, valuesToEnter, false);
    if (env === null) return null;
    return {
      name,
      transport: {
        type: "stdio",
        command: input.command.trim(),
        args: Array.isArray(input.args) ? input.args : [],
        env,
      },
      valuesToEnter,
      dropped: Object.keys(input).filter(
        (key) => !["type", "command", "args", "env"].includes(key),
      ),
      sources: [],
    };
  }

  if (
    typeof input.url !== "string" ||
    /[\s?#\\]/.test(input.url) ||
    !URL.canParse(input.url) ||
    (input.type !== undefined && input.type !== "http") ||
    input.env !== undefined ||
    input.args !== undefined
  )
    return null;
  const url = new URL(input.url);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    /\/\/[^/]*@/.test(input.url)
  ) {
    return null;
  }
  const headers = variables(input.headers, valuesToEnter, true);
  if (headers === null) return null;
  return {
    name,
    transport: { type: "http", url: input.url, headers },
    valuesToEnter,
    dropped: Object.keys(input).filter((key) => !["type", "url", "headers"].includes(key)),
    sources: [],
  };
}

export function parseMcpImport(json: string): readonly AgentMcpServer[] | null {
  if (json.length > MAX_JSON_LENGTH) return null;
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(input) || !isRecord(input.mcpServers)) return null;
  const entries = Object.entries(input.mcpServers);
  if (entries.length === 0 || entries.length > MAX_SERVERS) return null;
  const servers: AgentMcpServer[] = [];
  for (const [name, entry] of entries) {
    const server = parseServer(name, entry);
    if (server === null) return null;
    servers.push(server);
  }
  return servers;
}

export function mcpTransferTemplate(name: string, config: McpServerConfig): AgentMcpServer {
  const original = config.transport;
  const variables = (original.type === "stdio" ? original.env : original.headers).map(
    ({ name }) => ({ name, value: "", sensitive: true }),
  );
  return {
    name,
    transport:
      original.type === "stdio"
        ? { type: "stdio", command: "", args: [], env: variables }
        : { type: "http", url: "", headers: variables },
    valuesToEnter: variables.map(({ name }) =>
      original.type === "http" ? `${name} header` : name,
    ),
    dropped: [],
    sources: [],
  };
}
