import { createServer } from "http";
import type { Graph } from "./types.js";
import { buildHtml } from "./html.js";

function tryPort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(port, () => {
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

async function findPort(preferred: number): Promise<number> {
  try {
    return await tryPort(preferred);
  } catch {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.listen(0, () => {
        const addr = probe.address();
        if (!addr || typeof addr === "string") {
          probe.close(() => reject(new Error("Could not bind random port")));
          return;
        }
        const p = addr.port;
        probe.close(() => resolve(p));
      });
      probe.on("error", reject);
    });
  }
}

export async function serve(
  graph: Graph,
  srcLabel: string,
  preferredPort: number,
): Promise<void> {
  const port = await findPort(preferredPort);
  const html = buildHtml(graph, srcLabel);

  const server = createServer((req, res) => {
    if (req.url === "/graph.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(graph, null, 2));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(port, () => resolve());
    server.on("error", reject);
  });

  const url = `http://localhost:${port}`;
  console.log(`\nServing Typescript Modularity at ${url}`);
  if (port !== preferredPort) {
    console.log(`  (port ${preferredPort} was unavailable — using ${port})`);
  }
  console.log("  Press Ctrl+C to stop\n");

  // Open browser if possible
  const { exec } = await import("child_process");
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "start"
        : "xdg-open";
  exec(`${opener} ${url}`);
}
