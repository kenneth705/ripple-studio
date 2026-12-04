import path from "node:path";
import type { NextConfig } from "next";

const repoRoot = path.resolve(__dirname, "../..");

const nextConfig: NextConfig = {
  transpilePackages: ["@ripple/core", "@ripple/localized-broll", "@ripple/pipeline-ugc", "@ripple/static-to-motion"],
  // Native / process-spawning deps of the pipelines stay outside the server bundle.
  serverExternalPackages: ["sharp", "yauzl", "yazl"],
  // npm workspace: node_modules (and @ripple/core) live at the repo root.
  turbopack: { root: repoRoot },
  outputFileTracingRoot: repoRoot,
  devIndicators: false,
};

export default nextConfig;
