import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // GramJS uses dynamic requires and native TCP sockets: keep it a real Node external.
  serverExternalPackages: ["telegram"],
  reactStrictMode: false,
  experimental: {
    proxyClientMaxBodySize: "256mb",
  },
};

export default nextConfig;
