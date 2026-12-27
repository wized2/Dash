/**
 * Cloudflare Pages Function — MCP Streamable HTTP server for Endroid Base64
 * Endpoint: https://endroid.pages.dev/Base64/mcp
 * Auth: none (public, stateless, CORS-enabled)
 */

const SERVER_INFO = {
  name: "endroid-base64-mcp",
  version: "1.0.0",
};

const PROTOCOL_VERSION = "2025-03-26";
const MAX_INPUT_BYTES = 5 * 1024 * 1024; // 5 MB safety limit for edge runtime

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
  "cache-control": "no-store",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const TOOLS = [
  {
    name: "encode_text",
    description: "Encode UTF-8 text into standard Base64.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "UTF-8 text to encode" },
        urlSafe: { type: "boolean", description: "Optional: return URL-safe Base64 (no padding)", default: false },
      },
      required: ["text"],
    },
  },
  {
    name: "decode_text",
    description: "Decode standard or URL-safe Base64 (or a data: URI) into UTF-8 text.",
    inputSchema: {
      type: "object",
      properties: {
        base64: { type: "string", description: "Base64 string or data:...;base64,... URI" },
      },
      required: ["base64"],
    },
  },
  {
    name: "encode_media",
    description: "Wrap raw Base64 media bytes into a valid data:<mime>;base64,... URI with detected MIME type, byte size, and suggested extension.",
    inputSchema: {
      type: "object",
      properties: {
        base64: { type: "string", description: "Raw Base64 payload or existing data: URI" },
        mimeType: { type: "string", description: "Optional MIME type override (e.g. image/png, audio/mpeg, video/mp4)" },
      },
      required: ["base64"],
    },
  },
  {
    name: "decode_media",
    description: "Inspect and decode a Base64 media string or data: URI. Returns MIME type, byte size, extension, normalized Base64, and an image content block for PNG/JPEG/GIF/WebP.",
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "string", description: "data:...;base64,... URI or raw Base64 media string" },
      },
      required: ["input"],
    },
  },
];

const MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "text/plain": "txt",
  "application/json": "json",
  "application/octet-stream": "bin",
};

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function normalizeBase64(input) {
  let raw = String(input || "").trim();
  let headerMime = null;
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    if (comma === -1) throw new Error("Invalid data URI: missing comma");
    const meta = raw.slice(5, comma);
    if (!/;base64$/i.test(meta)) throw new Error("Only base64 data URIs are supported");
    const mimePart = meta.replace(/;base64$/i, "").trim();
    if (mimePart) headerMime = mimePart.toLowerCase();
    raw = raw.slice(comma + 1);
  }
  // Strip whitespace and convert URL-safe alphabet to standard Base64
  raw = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!raw) throw new Error("Empty Base64 input");
  const mod = raw.length % 4;
  if (mod === 1) throw new Error("Invalid Base64 length");
  if (mod) raw += "=".repeat(4 - mod);
  return { raw, headerMime };
}

function base64ToBytes(raw) {
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function detectMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return "application/pdf";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return "audio/wav";
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "audio/ogg";
  if (bytes.length >= 3 && ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) return "audio/mpeg";
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "video/mp4";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  try {
    const head = new TextDecoder().decode(bytes.subarray(0, 128)).trimStart();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  } catch {}
  return "application/octet-stream";
}

function runTool(name, args = {}) {
  switch (name) {
    case "encode_text": {
      if (typeof args.text !== "string") throw new Error("Parameter 'text' must be a string");
      const bytes = encoder.encode(args.text);
      if (bytes.length > MAX_INPUT_BYTES) throw new Error("Input exceeds 5 MB limit");
      let base64 = bytesToBase64(bytes);
      if (args.urlSafe) base64 = base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ base64, bytes: bytes.length, chars: args.text.length, urlSafe: Boolean(args.urlSafe) }),
          },
        ],
      };
    }

    case "decode_text": {
      if (typeof args.base64 !== "string") throw new Error("Parameter 'base64' must be a string");
      const { raw } = normalizeBase64(args.base64);
      const bytes = base64ToBytes(raw);
      if (bytes.length > MAX_INPUT_BYTES) throw new Error("Payload exceeds 5 MB limit");
      const text = decoder.decode(bytes);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ text, bytes: bytes.length, chars: text.length }),
          },
        ],
      };
    }

    case "encode_media": {
      if (typeof args.base64 !== "string") throw new Error("Parameter 'base64' must be a string");
      const { raw, headerMime } = normalizeBase64(args.base64);
      const bytes = base64ToBytes(raw);
      if (bytes.length > MAX_INPUT_BYTES) throw new Error("Payload exceeds 5 MB limit");
      const mimeType = (args.mimeType && String(args.mimeType).trim().toLowerCase()) || headerMime || detectMime(bytes);
      const ext = MIME_TO_EXT[mimeType] || mimeType.split("/")[1]?.split("+")[0] || "bin";
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              dataUri: `data:${mimeType};base64,${raw}`,
              mimeType,
              extension: ext,
              bytes: bytes.length,
            }),
          },
        ],
      };
    }

    case "decode_media": {
      if (typeof args.input !== "string") throw new Error("Parameter 'input' must be a string");
      const { raw, headerMime } = normalizeBase64(args.input);
      const bytes = base64ToBytes(raw);
      if (bytes.length > MAX_INPUT_BYTES) throw new Error("Payload exceeds 5 MB limit");
      const mimeType = headerMime || detectMime(bytes);
      const ext = MIME_TO_EXT[mimeType] || mimeType.split("/")[1]?.split("+")[0] || "bin";
      const content = [
        {
          type: "text",
          text: JSON.stringify({
            mimeType,
            extension: ext,
            bytes: bytes.length,
            base64: raw,
            dataUri: `data:${mimeType};base64,${raw}`,
          }),
        },
      ];
      if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType)) {
        content.push({ type: "image", data: raw, mimeType });
      }
      return { content };
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
  }
}

function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }

  // Notifications have no id and expect no response
  const isNotification = msg.id === undefined || msg.id === null && msg.method.startsWith("notifications/");

  switch (msg.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };

    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return { jsonrpc: "2.0", id: msg.id, result: {} };

    case "tools/list":
      return { jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } };

    case "tools/call": {
      const { name, arguments: args } = msg.params || {};
      if (!name) {
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Missing tool name" } };
      }
      try {
        return { jsonrpc: "2.0", id: msg.id, result: runTool(name, args) };
      } catch (err) {
        if (err && err.code === -32601) {
          return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: err.message } };
        }
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { isError: true, content: [{ type: "text", text: err?.message || "Tool error" }] },
        };
      }
    }

    default:
      if (isNotification) return null;
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet() {
  return Response.json(
    {
      ok: true,
      protocol: "mcp-streamable-http",
      protocolVersion: PROTOCOL_VERSION,
      server: SERVER_INFO,
      endpoint: "/Base64/mcp",
      auth: "none",
      maxPayloadBytes: MAX_INPUT_BYTES,
      tools: TOOLS.map(({ name, description }) => ({ name, description })),
    },
    { headers: CORS_HEADERS },
  );
}

export async function onRequestPost({ request }) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_INPUT_BYTES * 2) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } },
      { status: 413, headers: CORS_HEADERS },
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  if (Array.isArray(body)) {
    const responses = body.map(handleRpc).filter(Boolean);
    if (!responses.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return Response.json(responses, { headers: CORS_HEADERS });
  }

  const res = handleRpc(body);
  if (!res) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return Response.json(res, { headers: CORS_HEADERS });
}
