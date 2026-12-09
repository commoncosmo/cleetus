import { execProgram } from "../../sandbox/program";
import type { ExecOptions, Sandbox } from "../../sandbox/types";

export function localReadyUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password
    ) {
      url.hash = "";
      return url.href;
    }
  } catch {
    // Invalid URL.
  }
  return null;
}

// Run both checks in the command's sandbox. Its loopback can differ from the agent's.
const HTTP_PROBE = `
import { connect } from 'node:net';
import { get } from 'node:http';
const [mode, address] = process.argv.slice(1);
const url = new URL(address);
if (mode === 'check-port') {
  const hosts = url.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [url.hostname.replace(/^\\[|\\]$/g, '')];
  const results = await Promise.all(hosts.map(host => new Promise(resolve => {
    const socket = connect({ host, port: Number(url.port || 80) });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.once('connect', () => finish('occupied'));
    socket.once('error', error => finish(['ECONNREFUSED', 'EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH'].includes(error.code) ? 'closed' : 'unknown'));
    socket.setTimeout(500, () => finish('unknown'));
  })));
  process.exit(results.includes('occupied') ? 2 : results.includes('unknown') ? 3 : 0);
}
for (;;) {
  const status = await new Promise(resolve => {
    const request = get(url, { signal: AbortSignal.timeout(500) }, response => {
      resolve(response.statusCode);
      response.destroy();
    });
    request.once('error', () => resolve(0));
  });
  if (status >= 200 && status < 300) {
    console.log(status);
    break;
  }
  await Bun.sleep(100);
}
`;

export function probeHttp(
  sandbox: Sandbox,
  mode: "check-port" | "wait-for-ready",
  url: string,
  options: ExecOptions,
) {
  return execProgram(sandbox, ["bun", "-e", HTTP_PROBE, mode, url], options);
}
