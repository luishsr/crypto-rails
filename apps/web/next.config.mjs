/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The BFF route handlers talk to backend services over the docker network /
  // localhost; they run on the Node.js runtime (kafkajs, viem, net).
  output: "standalone",
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: false },
};

export default nextConfig;
