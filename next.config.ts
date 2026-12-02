import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pin the workspace root explicitly: a stray lockfile one level up
  // (outside this repo) otherwise makes Turbopack infer the wrong root and
  // collide with any sibling checkout's dev server (e.g. a git worktree).
  turbopack: {
    root: import.meta.dirname,
  },
  // The board-minutes drafting contract is read from disk at runtime so the
  // skill files stay the single source of truth (skills/csc-board-minutes/).
  // Without this, they are not traced into the serverless bundle and the read
  // fails in production while working perfectly in dev.
  outputFileTracingIncludes: {
    "/**": [
      "./skills/csc-board-minutes/references/**",
      "./skills/csc-board-minutes/scripts/build_html.js",
    ],
  },
  experimental: {
    serverActions: {
      // uploadCommsImage (lib/actions/upload-comms-image.ts) enforces its own
      // 5 MB cap and returns a clean error — but Next's default Server Action
      // body limit is 1 MB, so anything over that never reached our check at
      // all; it was rejected by the framework first with an opaque 413.
      bodySizeLimit: "6mb",
    },
  },
  // The footer linked to /join for months while the page lived at /signup, so
  // every "Join CSC" click was a 404 (a prospect reported it, 2026-12-01).
  // Kept as a redirect so any copy of the old link still lands.
  async redirects() {
    return [{ source: "/join", destination: "/signup", permanent: true }];
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "kalosjtiwtnwsseitfys.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
    ],
  },
};

export default nextConfig;
