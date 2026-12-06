import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';

/**
 * The web app runs behind the LightGit API process (server.web_upstream).
 * Server Components call the API directly through LIGHTGIT_API_INTERNAL_URL;
 * the browser always talks to the same origin, so no CORS is involved.
 */
const nextConfig: NextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@lightgit/markdown', '@lightgit/shared'],
  experimental: {
    optimizePackageImports: ['@heroui/react', '@gravity-ui/icons'],
  },
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
};

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');
export default withNextIntl(nextConfig);
