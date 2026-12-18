import type { NextConfig } from "next";

// idn-area-data reads its CSV files from a path computed at runtime, which
// the bundler can't follow: keep it a plain Node require and ship the files
// with every route that loads the region index.
const REGION_DATA_FILES = [
  "./node_modules/idn-area-data/data/{provinces,regencies,districts}.csv",
  "./node_modules/papaparse/**/*",
];

// The booking tool moved to its own app (spacehub-booking) with the same
// paths. Old /bookings bookmarks on this domain are sent there when
// BOOKING_APP_URL is set (e.g. https://spacehub-booking.vercel.app).
const BOOKING_APP_URL = process.env.BOOKING_APP_URL?.replace(/\/+$/, "");

const nextConfig: NextConfig = {
  async redirects() {
    if (!BOOKING_APP_URL) return [];
    return [
      { source: "/bookings", destination: `${BOOKING_APP_URL}/bookings`, permanent: false },
      { source: "/bookings/:path*", destination: `${BOOKING_APP_URL}/bookings/:path*`, permanent: false },
    ];
  },
  serverExternalPackages: ["idn-area-data"],
  outputFileTracingIncludes: {
    "/api/address-profile": REGION_DATA_FILES,
    "/api/address-mapping": REGION_DATA_FILES,
    "/api/address-mapping/*": REGION_DATA_FILES,
  },
};

export default nextConfig;
